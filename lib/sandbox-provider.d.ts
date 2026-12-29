/**
 * `ctx.sandbox` for a composition whose host plane runs on Windows while its
 * sessions work inside a distro: a distro UNC workspace is confined in the
 * distro by the same `bwrap` profile the model's own commands get, and every
 * other workspace is delegated unchanged to the shipped provider.
 *
 * ## Why this row exists
 *
 * The model-facing shell and filesystem live inside the `wsl` preset, but the
 * composition-root rows are host-plane consumers: the forge panel's Git status
 * (`client-ui-forge`'s `inspectCheckout`), the worktree service, the terminal
 * controller's agent launches and `ptc-runtime` resolve
 * `ctx.sandboxPolicy.resolve({ session })` and hand that workspace to
 * `ctx.sandbox.confine`. For a distro session the path is a
 * `\\wsl.localhost\<distro>\...` UNC identity, and the shipped win32 chain then
 * materialized a windows-acl write grant on it: `GetNamedSecurityInfoW` on the
 * 9P share answers Win32 1 (`ERROR_INVALID_FUNCTION`), so the command never ran
 * and the session panel reported `sandbox-local: windows-acl workspace grant
 * failed`.
 *
 * ## What replaces it
 *
 * For a distro root, `confine` returns a DISTRO argv — `bwrap … -- <program>
 * <args>` — because that is the only confinement that can govern a command
 * reading and writing that workspace. Two facts make it executable:
 *
 *   1. the program is normalized into distro coordinates: a git executable
 *      (host path, bare name, or the `DISTRO_GIT_SENTINEL` the root subprocess
 *      falls back to) becomes `git`, an absolute Linux path passes through, and
 *      any other program — a host-only binary, a `powershell.exe` — is refused
 *      with `SANDBOX_UNAVAILABLE`, because it can never run inside the distro;
 *   2. the root `subprocess` provider recognises the shape
 *      (`lib/sandbox-route.js`) and launches it in the distro, inserting the
 *      spawn's own scratch grants into the profile first. `enforcement` is the
 *      core's honest `partial`, with bwrap's denial dialect and runner-failure
 *      rules, so a denial reads like any other confined command.
 *
 * The delegation for a host root is untouched, which keeps the shipped platform
 * chain, its windows-acl grants and the ACL diagnosis skill for host sessions.
 *
 * This is a TypeScript source built to `lib/sandbox-provider.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/sandbox-provider
 */
import z from "@deepseek-ai/schemastery";
import type Schema from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { LocalSandboxProvider } from "@deepseek-ai/dsh-sandbox-local";
import type { ConfinedArgv, SandboxBackendDescription, SandboxPolicy } from "@deepseek-ai/dsh-sandbox";
import { PLUGIN_PROVIDER } from "./provider-marker.js";
import { type AllowedDeviceName } from "./bwrap.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** The row's schema-validated configuration. */
export interface SandboxProviderConfig {
    /** The host chain's runner override, forwarded to `LocalSandboxProvider`. */
    runnerCommand: string[];
    /** The host runner's failure signatures, forwarded to `LocalSandboxProvider`. */
    runnerFailureSignatures: string[];
    /** The host chain's per-probe timeout, forwarded to `LocalSandboxProvider`. */
    probeTimeoutMs: number;
    /** The `wsl.exe` path the probe and the workspace check spawn. */
    wslPath: string;
    /** Extra write grants under `workspace-write`, in distro spelling. */
    writableRoots: string[];
    /**
     * Per-distro overrides of {@link writableRoots}: a distro named here grants
     * exactly that list instead, and an empty list grants nothing extra there.
     */
    writableRootsByDistro?: Record<string, string[]>;
    /** Distro paths hidden inside confined sessions. */
    denyReads?: string[];
    /** Socket masking stance inside distro `bwrap`. */
    socketIsolation?: SocketIsolation;
    /** WSL interop visibility stance; `visible` or unset leaves `/mnt` untouched. */
    interopVisibility?: "visible" | "masked" | "disabled";
    /** Allowlisted physical device nodes (`"kvm"`) the confined profile passes through. */
    allowDevices?: readonly AllowedDeviceName[];
    /** Official remote-workspace placeholder store; empty uses the default store. */
    remoteWorkspaceStore?: string;
}
/**
 * Whether `argv` is a bare `wsl.exe` terminal shell request (optionally with
 * `-i`/`-l`) rather than a host binary or explicit `wsl.exe --exec ...` call.
 */
export declare function isWslTerminalShellLaunch(argv: readonly string[]): boolean;
/**
 * The two-world sandbox provider: a distro workspace gets the `bwrap` profile,
 * a host workspace the shipped platform chain.
 */
export declare class WslSandboxProvider extends LocalSandboxProvider {
    /** The brand the in-app doctor's takeover report matches. */
    get [PLUGIN_PROVIDER](): "sandbox";
    private readonly routeContext;
    private readonly config;
    private readonly wsl;
    private readonly denyReads;
    private readonly socketIsolation;
    private readonly allowDevices;
    /**
     * @param ctx - the row's context; it owns the provision.
     * @param config - the schema-validated row config.
     */
    constructor(ctx: Context, config: SandboxProviderConfig);
    /**
     * Run one in-distro probe. The shared probe caches (`socketMasksFor`,
     * `resolveDenyMasks`, `ensureWritableRoots`) each race a caller's own signal
     * around the shared promise, so this runner must never capture one caller's
     * signal — its cancellation would fail the probe for every other caller.
     */
    private runProbe;
    private socketMasksFor;
    private resolveDistroFromHost;
    private resolveWorkspaceRoot;
    /**
     * Wrap one argv under the policy, in the world the policy's workspace names.
     *
     * @param argv - the exact argv the caller is about to spawn. For a distro
     *   root it must carry a distro-runnable program or bare `wsl.exe` shell
     *   request; the root subprocess resolved it (a host git path normalizes, a
     *   host-only binary is refused).
     * @param policy - the per-call file-effect policy.
     * @param signal - cancellation while the distro is probed and checked.
     * @returns the argv to spawn instead, in the seam's `ConfinedArgv` shape.
     * @throws {SandboxUnavailableError} when the policy is a distro one and the
     *   command cannot be confined there (no usable `bwrap`, or a host-only
     *   program).
     */
    confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>;
    /**
     * Report no single backend: this provider confines a distro workspace with
     * `bwrap` inside the distro and a host workspace with the shipped platform
     * chain. `describe()` carries no policy, so the inherited local
     * implementation would name the host runner (for example `windows-acl`) even
     * for a call that will run `bwrap` in the distro. Returning `undefined` is the
     * seam's "not deterministically known" answer and never misreports the world.
     *
     * @param signal - checks cancellation before returning the unknown answer.
     * @returns always `undefined`.
     */
    describe(signal?: AbortSignal): Promise<SandboxBackendDescription | undefined>;
    /**
     * The extra write grants for one distro call: the row's `writableRoots` plus
     * the policy's `additionalWritableRoots`, resolved to distro paths and
     * physically checked once per process — the shell provider's own policy, so
     * both planes grant the same table. The caller's git scratch is NOT here: it
     * is declared by the spawn's environment and granted by the spawn route.
     *
     * @param distro - the distro the command runs in.
     * @param policy - the per-call file-effect policy.
     * @param signal - optional cancellation for the one-time checks.
     * @returns the roots to bind read-write; empty outside `workspace-write`.
     * @throws {SandboxInvalidRootError} when an entry cannot be granted.
     */
    private writableRootsFor;
}
/**
 * The row the loader mounts: registers {@link WslSandboxProvider} under the
 * `sandbox` name now, or after an outgoing provision releases (see
 * {@link mountTakeover}).
 */
export default class WslSandboxProviderRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        /** The host chain's runner override, forwarded to `LocalSandboxProvider`. */
        runnerCommand: z<string[], string[], "defined">;
        /** The host runner's failure signatures, forwarded to `LocalSandboxProvider`. */
        runnerFailureSignatures: z<string[], string[], "defined">;
        /** The host chain's per-probe timeout, forwarded to `LocalSandboxProvider`. */
        probeTimeoutMs: z<number, number, "defined">;
        /** The `wsl.exe` path the probe and the workspace check spawn. */
        wslPath: z<string, string, "defined">;
        /** Extra write grants under `workspace-write`, in distro spelling. */
        writableRoots: z<string[], string[], "defined">;
        /**
         * Per-distro overrides of `writableRoots`, the same shape and rules as
         * `wsl-shell`'s key. A distro with its own list grants it verbatim, so a
         * cache list written for one distro stops refusing commands in another.
         */
        writableRootsByDistro: Schema<Record<string, string[]>>;
        /** Distro paths hidden inside confined sessions. */
        denyReads: z<string[], string[], "defined">;
        /** Socket masking stance inside distro `bwrap`. */
        socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
        /** WSL interop visibility stance; `visible` or unset leaves `/mnt` untouched. */
        interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
        /** Device passthrough allowlist (`"kvm"`); verified in the distro, skipped with a diagnostic when absent. */
        allowDevices: z<"kvm"[], "kvm"[], "defined">;
        /** Official remote-workspace placeholder store; empty uses the default store. */
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        /** The host chain's runner override, forwarded to `LocalSandboxProvider`. */
        runnerCommand: z<string[], string[], "defined">;
        /** The host runner's failure signatures, forwarded to `LocalSandboxProvider`. */
        runnerFailureSignatures: z<string[], string[], "defined">;
        /** The host chain's per-probe timeout, forwarded to `LocalSandboxProvider`. */
        probeTimeoutMs: z<number, number, "defined">;
        /** The `wsl.exe` path the probe and the workspace check spawn. */
        wslPath: z<string, string, "defined">;
        /** Extra write grants under `workspace-write`, in distro spelling. */
        writableRoots: z<string[], string[], "defined">;
        /**
         * Per-distro overrides of `writableRoots`, the same shape and rules as
         * `wsl-shell`'s key. A distro with its own list grants it verbatim, so a
         * cache list written for one distro stops refusing commands in another.
         */
        writableRootsByDistro: Schema<Record<string, string[]>>;
        /** Distro paths hidden inside confined sessions. */
        denyReads: z<string[], string[], "defined">;
        /** Socket masking stance inside distro `bwrap`. */
        socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
        /** WSL interop visibility stance; `visible` or unset leaves `/mnt` untouched. */
        interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
        /** Device passthrough allowlist (`"kvm"`); verified in the distro, skipped with a diagnostic when absent. */
        allowDevices: z<"kvm"[], "kvm"[], "defined">;
        /** Official remote-workspace placeholder store; empty uses the default store. */
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    /**
     * @param ctx - the row's context; it owns the provider's provision.
     * @param config - the schema-validated row config.
     */
    constructor(ctx: Context, config: SandboxProviderConfig);
}
