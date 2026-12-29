/**
 * The session-scoped runtime registry (ADR 0001).
 *
 * One long-lived agent per `(sessionId, distro, workspaceRoot, policy)`, shared by the
 * providers that need it and refcounted: the first `acquire` spawns the agent
 * inside a systemd user scope, the last `release` closes the agent and stops
 * the scope (the cgroup then reaps any background dev server a command left
 * behind). The agent runs with no idle close — its lifetime is the session's —
 * but an explicit client lease still catches a wedged host.
 *
 * The session's end is the harness's `agent/disposed`: a provider in the
 * preset's realm hears it (rows there inherit the preset scope's tag, and
 * agent events flow up the scope chain), and calls {@link
 * SessionRuntimes.releaseSession}, which tears the session's runtimes down
 * however many references they carry. Each holder drops its own book for the
 * session on the same event, before it calls — and a holder that finds the
 * registry no longer keeps an entry it cached ({@link SessionRuntimes.holds})
 * acquires afresh rather than reusing a closed agent. The preset's own scope
 * is NOT the session's: upstream disposes it only when the preset definition
 * is unregistered, so a disposer registered by a provider there runs once per
 * process, never once per session.
 *
 * The confinement here is the agent's own bwrap mount profile, WITHOUT a PID
 * namespace: commands are the agent's children, so a background process
 * survives the command, `/tmp` is the distro's real `/tmp` under
 * `workspace-write`, and `ps` sees the session. `danger-full-access` gets the
 * scope but no mounts.
 *
 * Nothing in this module touches `wsl.exe` by default except through the
 * injectable factories; `test/session-runtime.test.mjs` drives the refcount,
 * the prefix composition and the stop ordering without systemd.
 *
 * This is a TypeScript source built to `lib/session-runtime.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/session-runtime
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import { WslAgent, agentLeaseEnv, pinnedWindowsEnv } from "./agent.js";
import { agentScriptDigest, agentScriptPath } from "./agent-shared.js";
import { freshNativeVerdict, nativeEntryAllowed, recordStart } from "./native-verdict.js";
import { AGENT_PRIVATE_RUN_DIR, AGENT_READONLY_PRIVATE_RUN_DIR, bwrapArgvPrefix } from "./bwrap.js";
import { toLinuxPath } from "./paths.js";
import { sessionScopePrefix, sessionScopeProblem, sessionScopeProbeArgv, sessionScopeStopArgv, sessionScopeUnit } from "./session-scope.js";
/**
 * Run the session runtime's preflight through an injected host runner and map
 * the answer to a refusal. Shared by the shell executor and the filesystem
 * provider, so both gate the runtime on the same four requirements.
 *
 * @param options - the transport, distro and runner.
 * @returns the remedy-bearing refusal, or null when the platform is usable.
 */
export async function probeSessionRuntime({ wslPath, distro, run }) {
    let output;
    try {
        output = { stdout: await run(sessionScopeProbeArgv({ wslPath, distro })) };
    }
    catch (error) {
        output = { stdout: "", error: String(error) };
    }
    return sessionScopeProblem({ output, distro });
}
/** The native binary path and HELLO digest per `(wslPath, distro)`, when opted in. */
const NATIVE_AGENTS = new Map();
/**
 * The native-entry identity: a binary copied through one transport cannot be
 * assumed reachable through another, exactly as {@link sharedAgent} keys it.
 *
 * @param distro - the distro.
 * @param wslPath - the transport the entry was prepared through.
 * @returns the cache key.
 */
const nativeAgentKey = (distro, wslPath) => `${wslPath}\u0000${distro}`;
/**
 * Set (or clear) the native binary the session runtime should spawn for one
 * distro and transport. The host calls this after the copy/verify step; an
 * empty path clears it and restores the shell agent.
 *
 * All four arguments are required: the transport is part of the entry's
 * identity, and a default here once let a caller register under `wsl.exe`
 * while acquiring through a custom path, which silently hid the native entry
 * and turned the verification scripts into shell-agent tests.
 *
 * @param distro - the distro.
 * @param path - the Linux binary path, or empty to clear.
 * @param digest - the binary's sha256, which the HELLO must present.
 * @param wslPath - the transport the entry was prepared through.
 */
export function setSessionNativeAgent(distro, path, digest, wslPath) {
    const key = nativeAgentKey(distro, wslPath);
    if (path.length === 0)
        NATIVE_AGENTS.delete(key);
    else
        NATIVE_AGENTS.set(key, { path, digest });
}
/**
 * Each `(transport, distro)`'s verdict on its native entry — one map for the
 * process, the same rule `agent-shared` applies. Sibling runtimes on the same
 * pair share the suspicion and its demotion instead of each paying a failed
 * native handshake again, and a released-then-reacquired runtime does not
 * retry a broken binary immediately; the docs promise exactly this keying.
 */
const SESSION_NATIVE_VERDICTS = new Map();
/**
 * The `(transport, distro)` verdict, created on first use.
 *
 * @param distro - the distro the runtime serves.
 * @param wslPath - the transport the runtime runs through.
 * @returns the verdict.
 */
function sessionVerdictOf(distro, wslPath) {
    const key = `${wslPath}\u0000${distro}`;
    let verdict = SESSION_NATIVE_VERDICTS.get(key);
    if (verdict === undefined)
        SESSION_NATIVE_VERDICTS.set(key, (verdict = freshNativeVerdict()));
    return verdict;
}
/** Forget every session runtime's native verdict (tests and hot reloads). */
export function resetSessionNativeVerdicts() {
    SESSION_NATIVE_VERDICTS.clear();
}
/** The default agent factory: the same script/digest the shared resident pins. */
const spawnSessionAgent = (options) => {
    const native = NATIVE_AGENTS.get(nativeAgentKey(options.distro, options.wslPath));
    // The same evidence rule the shared reader applies, over the same
    // process-wide keying: a native failure is a suspicion until the shell
    // entry starts on this transport and distro.
    const verdict = sessionVerdictOf(options.distro, options.wslPath);
    return new WslAgent({
        distro: options.distro,
        wslPath: options.wslPath,
        scriptPath: options.scriptPath,
        expectedDigest: agentScriptDigest,
        argvPrefix: options.argvPrefix,
        idleMs: options.idleMs,
        leaseMs: options.leaseMs,
        signalable: options.signalable,
        ...(native === undefined ? {} : {
            // The native agent reads its own KILL frame while a command runs, so USR1
            // is both unnecessary and fatal (it has no handler); cancellation is the
            // frame path. The HELLO digest binds the process to the copied binary.
            prepare: async () => nativeEntryAllowed(verdict, options.now())
                ? {
                    scriptPath: native.path,
                    expectedDigest: native.digest,
                    signalable: false,
                    serialRequests: false,
                    spawnTransport: ({ wslPath, distro, argvPrefix, leaseMs }) => spawn(wslPath, ["-d", distro, "--exec", ...argvPrefix, native.path], {
                        stdio: ["pipe", "pipe", "pipe"],
                        windowsHide: true,
                        env: agentLeaseEnv(pinnedWindowsEnv(process.env), leaseMs),
                    }),
                }
                : undefined,
            onStart: (outcome) => recordStart(verdict, outcome, options.now()),
        }),
    });
};
/**
 * How long the default stop waits for `systemctl --user stop` before
 * killing the relay and settling. The scope may already be gone (the agent's
 * exit, a restart); the stop is best effort and must never wedge a release.
 */
export const STOP_SCOPE_DEADLINE_MS = 15_000;
/**
 * The default stop: a second `wsl.exe` asks the user manager to stop the unit,
 * awaited with a bounded deadline. Every outcome — a spawn failure, a non-zero
 * exit, a relay that never closes — settles the promise once and never throws:
 * teardown tolerance is part of this row's contract.
 */
const stopSessionScope = ({ wslPath, distro, unit }) => new Promise((resolve) => {
    const argv = sessionScopeStopArgv({ wslPath, distro, unit });
    let settled = false;
    let timer;
    const settle = () => {
        if (settled)
            return;
        settled = true;
        if (timer !== undefined)
            clearTimeout(timer);
        resolve();
    };
    let child;
    try {
        child = spawn(argv[0] ?? wslPath, argv.slice(1), {
            stdio: "ignore",
            windowsHide: true,
            env: pinnedWindowsEnv(process.env),
        });
    }
    catch {
        settle();
        return;
    }
    child.on("error", settle);
    child.on("close", settle);
    timer = setTimeout(() => {
        try {
            child.kill();
        }
        catch { /* already gone */ }
        settle();
    }, STOP_SCOPE_DEADLINE_MS);
    timer.unref?.();
});
/** The default token: short, unique, and sanitized by {@link sessionScopeUnit}. */
const defaultToken = () => randomUUID().replace(/-/gu, "").slice(0, 12);
/**
 * The refcounted registry. One instance lives for the process; providers share
 * it so the shell and filesystem sides address the same runtime for a session.
 */
export class SessionRuntimes {
    /** The live runtimes, by key. */
    runtimes = new Map();
    /** The agent factory. */
    spawnAgent;
    /** The scope stopper. */
    stopScope;
    /** The unit-token generator. */
    token;
    /** The clock the native-entry verdict reads. */
    now;
    /**
     * @param options - the injectable edges; production passes none.
     */
    constructor(options = {}) {
        this.spawnAgent = options.spawnAgent ?? spawnSessionAgent;
        this.stopScope = options.stopScope ?? stopSessionScope;
        this.token = options.token ?? defaultToken;
        this.now = options.now ?? Date.now;
    }
    /**
     * The key a request addresses: session, distro, workspace, mode and mask. A policy
     * change is a different runtime, because the mount profile is fixed for the
     * agent's lifetime.
     *
     * @param request - the runtime request.
     * @returns the registry key.
     */
    static key(request) {
        // Every list field is JSON-encoded, like the deny masks already were: a
        // NUL join of two neighbouring lists let `writableRoots: ["/a", "/b"],
        // socketMasks: ["/c"]` and `writableRoots: ["/a"], socketMasks: ["/b",
        // "/c"]` spell one key, and a second session's command ran on the first
        // session's resident under the wrong mounts. The root is keyed in the
        // Linux spelling the profile binds (below), so two host spellings of one
        // root share a runtime instead of minting a second.
        return [
            request.sessionId ?? "",
            request.wslPath ?? "wsl.exe",
            request.distro,
            toLinuxPath(request.workspaceRoot),
            request.mode,
            request.maskWindowsDrive === true ? "masked" : "visible",
            JSON.stringify(request.writableRoots ?? []),
            JSON.stringify(request.socketMasks ?? []),
            request.maskInterop === true ? "interop-masked" : "interop-visible",
            JSON.stringify([request.denyMasks?.dirs ?? [], request.denyMasks?.files ?? []]),
            request.unshareNet === true ? "net-none" : "net-inherit",
            JSON.stringify(request.readonlySubpaths ?? []),
            JSON.stringify(request.allowDevices ?? []),
            request.sessionLimits === undefined
                ? ""
                : JSON.stringify([
                    request.sessionLimits.memoryHigh ?? "",
                    request.sessionLimits.memoryMax ?? "",
                    request.sessionLimits.tasksMax ?? "",
                    request.sessionLimits.cpuQuota ?? "",
                ]),
        ].join("\u0000");
    }
    /**
     * Acquire the runtime for one key, creating it on first use.
     *
     * @param request - the runtime request.
     * @returns the live entry; the caller holds one reference.
     */
    acquire(request) {
        const sessionId = request.sessionId || defaultToken();
        const key = SessionRuntimes.key({ ...request, sessionId });
        const existing = this.runtimes.get(key);
        if (existing !== undefined) {
            existing.refs += 1;
            return existing;
        }
        const wslPath = request.wslPath ?? "wsl.exe";
        const unit = sessionScopeUnit(request.distro, this.token());
        const prefix = sessionScopePrefix(unit, request.sessionLimits);
        let scriptPath = toLinuxPath(agentScriptPath);
        if (request.mode !== "danger-full-access") {
            const privateRunDir = request.mode === "read-only"
                ? AGENT_READONLY_PRIVATE_RUN_DIR
                : request.mode === "workspace-write" ? AGENT_PRIVATE_RUN_DIR : undefined;
            const agentScriptDir = request.maskWindowsDrive === true && privateRunDir !== undefined
                ? { source: dirname(scriptPath), destination: `${privateRunDir}/entry` }
                : undefined;
            if (agentScriptDir !== undefined)
                scriptPath = `${agentScriptDir.destination}/${basename(scriptPath)}`;
            prefix.push(...bwrapArgvPrefix({ mode: request.mode, workspaceRoot: toLinuxPath(request.workspaceRoot) }, {
                maskWindowsDrive: request.maskWindowsDrive,
                realTmp: true,
                privateRunDir: request.mode === "workspace-write" ? AGENT_PRIVATE_RUN_DIR : undefined,
                readOnlyPrivateRunDir: request.mode === "read-only" ? AGENT_READONLY_PRIVATE_RUN_DIR : undefined,
                pidNamespace: false,
                agentScriptDir,
                writableRoots: request.writableRoots,
                socketMasks: request.socketMasks,
                maskInterop: request.maskInterop,
                denyMasks: request.denyMasks,
                unshareNet: request.unshareNet,
                readonlySubpaths: request.readonlySubpaths,
                allowDevices: request.allowDevices,
            }));
        }
        const agent = this.spawnAgent({
            distro: request.distro,
            wslPath,
            scriptPath,
            argvPrefix: prefix,
            idleMs: 0,
            leaseMs: request.leaseMs ?? 0,
            signalable: true,
            now: this.now,
        });
        const entry = { key, unit, agent, distro: request.distro, wslPath, refs: 1, sessionId };
        this.runtimes.set(key, entry);
        return entry;
    }
    /**
     * Release one reference. The last release closes the agent and stops the
     * scope, in that order: the agent's exit ends the protocol, the stop reaps
     * whatever the session left running.
     *
     * @param key - the entry's key.
     * @returns resolved once the last holder's teardown finished.
     */
    async release(key) {
        const entry = this.runtimes.get(key);
        if (entry === undefined)
            return;
        entry.refs -= 1;
        if (entry.refs > 0)
            return;
        this.runtimes.delete(key);
        await this.teardown(entry);
    }
    /**
     * Whether the registry still keeps THIS entry. A holder caches the entry it
     * acquired; a session end tears the entry down whatever references remain,
     * so a holder that did not drop its cache itself asks here before reusing
     * it — a closed agent must never be handed out as a live runtime.
     *
     * @param entry - the entry the holder cached.
     * @returns true while the registry tracks that exact entry.
     */
    holds(entry) {
        return this.runtimes.get(entry.key) === entry;
    }
    /**
     * End one session. Every runtime it named is torn down regardless of its
     * reference count: the session is over, and a reference nobody will release
     * again is not a reason to keep a scope. Holders drop their own books on the
     * same event; a holder that did not notices through {@link
     * SessionRuntimes.holds}. Idempotent: a second call finds nothing.
     *
     * @param sessionId - the session that ended.
     * @returns resolved once every runtime of the session is torn down.
     */
    async releaseSession(sessionId) {
        for (const [key, entry] of [...this.runtimes]) {
            if (entry.sessionId !== sessionId)
                continue;
            this.runtimes.delete(key);
            await this.teardown(entry);
        }
    }
    /**
     * Tear one runtime down: close the agent, then stop the scope.
     *
     * @param entry - the runtime, already removed from the map.
     */
    async teardown(entry) {
        try {
            await entry.agent.close();
        }
        finally {
            try {
                await this.stopScope({ wslPath: entry.wslPath, distro: entry.distro, unit: entry.unit });
            }
            catch {
                // A failed stop is best effort cleanup; the scope may already be gone.
            }
        }
    }
    /**
     * Release every runtime, for a host shutdown or a test. Sequential on
     * purpose: concurrent closes would race the shared agent's state.
     *
     * @returns resolved once every runtime is torn down.
     */
    async disposeAll() {
        // Session by session, through the same door a session end takes: the
        // holders are told, so no provider's book names a runtime that is gone.
        for (const sessionId of new Set([...this.runtimes.values()].map((entry) => entry.sessionId))) {
            await this.releaseSession(sessionId);
        }
    }
}
/** The process-wide registry the providers will share. */
export const sessionRuntimes = new SessionRuntimes();
