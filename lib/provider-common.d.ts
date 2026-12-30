import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionRuntimeEntry } from "./session-runtime.js";
import { type DenyMasks, type DenySkipped } from "./deny-reads.js";
import { type RemoteWorkspaceFileLocation } from "./remote-workspace-files.js";
/**
 * How long a session runtime must have been quiet before the sweep may end
 * the session of one that no live agent holds any more. The same window the
 * shared resident idles out after; a live session's runtime is never subject
 * to it, however long it sits quiet.
 */
export declare const ORPHAN_RUNTIME_IDLE_MS = 600000;
/** How often a provider sweeps its session runtimes for unheld ones. */
export declare const ORPHAN_SWEEP_MS = 60000;
interface DistroHomeOwner {
    config: unknown;
    resolvedHomes: Map<string, string>;
}
/**
 * The configured default workdir, or an empty string when the operator left it
 * unset. `cwd` is a volatile field on both providers, so it is read through
 * `.get()`, and it may be absent entirely.
 */
export declare function configuredCwd(config: {
    cwd?: {
        get(): string | undefined;
    };
}): string;
/**
 * The distro user's home as a Linux path, cached per distro on the provider
 * instance whose `distro`/`wslPath` config it belongs to.
 */
export declare function distroHome(owner: DistroHomeOwner, distro: string): Promise<string>;
/**
 * Translate workspace-write grants into the vocabulary used by the target
 * filesystem. Every target this fence serves lives inside the distro, so the
 * workspace, the distro temp areas and the resolved extras are all expressed
 * as distro UNC roots; a host-rooted workspace is translated through `/mnt`
 * rather than keeping Windows spellings that can never match a distro target.
 */
export declare function wslWritableRoots(policy: SandboxExecutionPolicy, distro: string, linuxExtraRoots: readonly string[]): string[];
/** The fields of a mapped remote-workspace placeholder that policy-root normalization needs. */
export type PolicyPlaceholderMapping = Pick<RemoteWorkspaceFileLocation, "host" | "remotePath">;
/** Options for {@link normalizePolicyWritableRoots}. */
export interface NormalizePolicyWritableRootsOptions {
    /** The distro the command runs in. */
    distro: string;
    /** Official remote-workspace placeholder store; empty selects the default store. */
    remoteWorkspaceStore?: string | undefined;
    /** Resolve an execution-host handle to its distro name; defaults to the `wsl-<distro>` handle suffix. */
    resolveHostDistro?: ((host: string) => string | undefined) | undefined;
    /** Test seam: map one local placeholder path; defaults to the remote-workspace marker lookup. */
    mapPlaceholder?: ((root: string) => PolicyPlaceholderMapping | undefined) | undefined;
}
/**
 * Resolve one execution-host handle to the distro that runs it. The WSL host
 * registry names the distro exactly; without a record the registry's display
 * name stands in when it names a distro directly, and otherwise the default
 * `wsl-<distro>` handle convention applies.
 *
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param hostId - the execution-host handle.
 * @returns the distro name, or an empty string when the handle names no WSL distro.
 */
export declare function resolveExecHostDistro(ctx: unknown, hostId: string): string;
/**
 * Normalize the shared policy's `additionalWritableRoots` before they reach
 * {@link resolveWritableRoots}. A Layer B Windows placeholder path is a valid
 * grant only when its authoritative remote-workspace marker maps it to a path
 * in the SAME distro: then the Linux path is the real grant. Everything else
 * (an ordinary drive path, another distro's placeholder, a missing or broken
 * marker) is returned unchanged so the resolver fails closed as before.
 *
 * @param roots - the policy's raw `additionalWritableRoots`.
 * @param options - the distro, placeholder store and optional test seams.
 * @returns the roots with same-distro placeholder paths replaced by Linux paths.
 */
export declare function normalizePolicyWritableRoots(roots: readonly string[] | undefined, options: NormalizePolicyWritableRootsOptions): string[];
/**
 * Resolve configured and policy-provided roots for one distro, then verify
 * their physical directories before they are bound into a confinement profile.
 */
export declare function effectiveWritableRoots(input: {
    configured?: readonly string[] | undefined;
    /** Per-distro overrides of `configured`; see `writableRootsForDistro`. */
    configuredByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
    policy?: SandboxExecutionPolicy | undefined;
    /** Official remote-workspace placeholder store; empty selects the default store. */
    remoteWorkspaceStore?: string | undefined;
    /** Resolves one execution-host handle to its distro name. */
    resolveHostDistro?: ((host: string) => string | undefined) | undefined;
    /** Test seam: placeholder mapper; see {@link normalizePolicyWritableRoots}. */
    mapRemotePlaceholder?: ((root: string) => PolicyPlaceholderMapping | undefined) | undefined;
    distro: string;
    home: string;
    wslPath: string;
    signal?: AbortSignal | undefined;
    run?: ((argv: string[]) => Promise<string>) | undefined;
    check?: boolean;
}): Promise<string[]>;
/**
 * Resolve a row's `denyReads` list into the physical paths a confinement
 * profile hides — the one place both providers share, so the command row and
 * the filesystem row reach the same verdict and the same error vocabulary.
 * Off is free: an unconfined row (`sandbox: false`), an unconfined mode
 * (`undefined` or `danger-full-access`) and an empty list all return the
 * frozen empty masks with no probe and no extra round trip. A list that
 * cannot be resolved refuses the operation instead of running un-denied; a
 * list that would hide the workspace or a writable grant is a configuration
 * error, because the sandbox would bind a hidden path writable again. An
 * entry the probe refuses — another letter case of its path names the same
 * file, or the probe could not check that — refuses the list the same way.
 *
 * @param options - the row's entries and stance, the operation's mode,
 *   distro, workspace and grants, the transport, and the host runner.
 * @returns the physical paths to hide.
 * @throws {SandboxInvalidRootError} when an entry is not a supported
 *   spelling, was refused by the probe, or would hide the workspace or one
 *   of `writableRoots`.
 * @throws {SandboxUnavailableError} when the distro cannot answer the probe.
 */
export declare function effectiveDenyMasks(options: {
    entries: readonly string[] | undefined;
    sandbox: boolean;
    mode: string | undefined;
    distro: string;
    /** Any coordinate system; `undefined` skips the conflict check. */
    workspaceRoot: string | undefined;
    writableRoots?: readonly string[];
    wslPath: string;
    run: (argv: string[]) => Promise<string>;
    /** Optional physical path resolver so symlinked workspaces are checked too. */
    resolvePath?: (linuxPath: string) => Promise<string>;
    /** Optional observer for entries skipped during the in-distro probe. */
    onSkipped?: (skipped: readonly DenySkipped[]) => void;
    signal?: AbortSignal | undefined;
}): Promise<DenyMasks>;
import { effectiveMaskWindowsDrive } from "./policy-core.js";
export { effectiveMaskWindowsDrive };
/**
 * The warning a command row owes at start for its `denyReads` list, or
 * undefined when the list can hold for commands.
 *
 * The masks land inside the bwrap mount namespace. A confined command that can
 * still start a Windows program hands it the distro to read through
 * `\\wsl.localhost\<distro>\…`, where no mount namespace of ours applies, so
 * the command plane needs two things besides the list: the drive hidden
 * (`interopVisibility: masked`, or `disabled` once the distro itself closed
 * interop) and the interop transport shadowed (`socketIsolation: strict`,
 * since a PE copied into the workspace runs without `/mnt`). The default
 * posture has neither, so a list alone leaves the command plane open.
 *
 * The row still runs without them — refusing would make `denyReads` force two
 * switches with usability costs onto every profile, which is the maintainer's
 * decision, not this row's — but it says so once, so a list that does not
 * hold is never silent.
 *
 * @param config - the row's sandbox switch, list and stances.
 * @returns the warning, or undefined when nothing is missing.
 */
export declare function denyReadsCommandPlaneWarning(config: {
    sandbox: boolean;
    denyReads?: readonly string[] | undefined;
    interopVisibility?: "visible" | "masked" | "disabled";
    socketIsolation: string;
}): string | undefined;
/** Resolve the distro for an operation from its configuration and candidates. */
export declare function resolveOperationDistro(configured: string, candidates: ReadonlyArray<string | undefined>, probeDefault: () => Promise<string>): Promise<string>;
/**
 * Choose the session runtime policy for one distro, retrying an automatic
 * failed probe after its short cache expires.
 */
export declare function sessionRuntimeWanted(value: boolean | "auto", distro: string, ensure: () => Promise<void>, cache: Map<string, {
    usable: boolean;
    checkedAt: number;
}>): Promise<boolean>;
/**
 * The per-provider bookkeeping the filesystem and shell providers share.
 *
 * Both rows cache distro homes, hold session runtimes by registry key, cache
 * the session-runtime preflight that succeeded per distro, and cache the
 * `auto` preflight verdict. Own the state in one place so a semantic change
 * (the last one was the session-runtime move) is made once, not twice.
 */
export declare class ProviderRuntimeBook {
    /** Per-distro homes, so two concurrent distros cannot share one. */
    readonly homes: Map<string, string>;
    /** The runtimes this provider holds, by registry key. */
    readonly sessionRuntimeEntries: Map<string, SessionRuntimeEntry>;
    /** Distros whose session-runtime preflight has succeeded. */
    readonly sessionRuntimePreflight: Set<string>;
    /** Per-distro `auto` verdicts, re-probed when they were negative and stale. */
    readonly autoSessionScope: Map<string, {
        usable: boolean;
        checkedAt: number;
    }>;
}
/** The lifecycle slice the session-end wiring listens on. */
export interface SessionLifecycle {
    /** The harness's agent-disposed event, carrying the agent that left. */
    on: (event: "agent/disposed", listener: (payload: {
        agent?: {
            id: string;
        } | undefined;
    } | undefined) => void | Promise<void>) => () => boolean;
}
/** The registry slice a provider's session-end wiring drives. */
interface SessionRuntimeRegistry {
    /** Release one reference. */
    release: (key: string) => Promise<void>;
    /** Whether the registry still keeps a cached entry. */
    holds: (entry: SessionRuntimeEntry) => boolean;
    /** End one session for every holder. */
    releaseSession: (sessionId: string) => Promise<void>;
}
/** The provider state the session-end wiring reads and keeps. */
export interface SessionEndOwner {
    /** The provider's book. */
    runtimeBook: ProviderRuntimeBook;
    /** The registry; tests substitute it after construction. */
    sessionRuntimes: SessionRuntimeRegistry;
    /** The provider's token for requests that carry no session identity. */
    sessionRuntimeOwner: string;
}
/**
 * The sessions to end: every one whose runtimes are quiet past the idle
 * window and that nothing holds any more — no live agent serves it, or it
 * was never a session at all (the provider's own token).
 *
 * The sweep is the safety net under `agent/disposed`, not a second way to end
 * a session: a runtime used inside the window is spared whatever its session
 * looks like, and when the harness exposes no agent registry to read, every
 * runtime is spared — an unreadable fact is never read as "gone".
 *
 * @param object - the held runtimes and the facts the verdict needs.
 * @returns the session ids to end, without duplicates.
 */
export declare function orphanedSessions({ entries, sessionless, sessionLive, now, idleMs }: {
    /** The runtimes a provider holds. */
    entries: Iterable<SessionRuntimeEntry>;
    /** The token the provider keys sessionless requests by. */
    sessionless: string;
    /**
     * Whether a live agent still serves a session; `undefined` when that cannot
     * be read.
     */
    sessionLive: (sessionId: string) => boolean | undefined;
    /** The current time, epoch ms. */
    now: number;
    /** How long a runtime must have been quiet; defaults to {@link ORPHAN_RUNTIME_IDLE_MS}. */
    idleMs?: number;
}): string[];
/**
 * Tie one provider's session runtimes to the sessions they belong to.
 *
 * The preset realm both providers live in is shared by every session and
 * outlives all of them: upstream disposes its scope only when the preset
 * definition is unregistered, so nothing registered there runs "when the
 * session ends". What fires per session is the harness's `agent/disposed` —
 * the rows inside a preset inherit the preset scope's tag, and an agent's
 * events are dispatched up the scope chain — so that event ends the session
 * here. A periodic sweep underneath ends the sessions whose runtimes sit
 * quiet with no live agent behind them: it covers a session end the event did
 * not deliver, and requests that never named a session at all.
 */
export declare class SessionEndWatch {
    /** The provider whose runtimes this watch ends. */
    private readonly owner;
    /** Whether a live agent still serves a session; `undefined` when unreadable. */
    private readonly sessionLive;
    /** The unheld-session sweep, running while the provider holds a runtime. */
    private sweep;
    /** Detaches the `agent/disposed` listener. */
    private readonly off;
    /**
     * @param owner - the provider; read at call time, so a test may substitute
     *   its registry after construction.
     * @param ctx - the provider's composition context.
     */
    constructor(owner: SessionEndOwner, ctx: Context);
    /**
     * End one session for this provider: its own references go first, so its
     * book never names a runtime being torn down, then the registry ends the
     * session for every holder.
     *
     * @param sessionId - the session that ended.
     * @returns resolved once the session's runtimes are torn down.
     */
    endSession(sessionId: string): Promise<void>;
    /**
     * Make sure the unheld-session sweep runs; called once the provider holds a
     * runtime. The timer never keeps the process alive.
     */
    ensureSweep(): void;
    /** Stop the sweep while the provider holds nothing; a later acquire restarts it. */
    stopSweep(): void;
    /** Detach the listener and stop the sweep: the provider is going away. */
    dispose(): void;
}
