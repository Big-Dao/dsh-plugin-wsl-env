import z from "@deepseek-ai/schemastery";
import type Schema from "@deepseek-ai/schemastery";
import { LocalBashExecutor } from "@deepseek-ai/dsh-bash-local";
import { LocalShellExecutor, type LocalShellConfig } from "@deepseek-ai/dsh-shell-local";
import { WslSandbox } from "./sandbox.js";
import { type AllowedDeviceName } from "./bwrap.js";
export { confinedLaunchCommand, withBwrapSetenv } from "./bwrap.js";
import type { WslAgent } from "./agent.js";
import { SessionRuntimes } from "./session-runtime.js";
import type { AgentBackend } from "./native-agent.js";
import type { SessionRuntimeEntry } from "./session-runtime.js";
import { type SocketIsolation } from "./socket-isolation.js";
import { type DenyMasks } from "./deny-reads.js";
import { ProviderRuntimeBook, SessionEndWatch } from "./provider-common.js";
import type { Context } from "@deepseek-ai/cordis";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import type { SubprocessSpawnSpec } from "@deepseek-ai/dsh-subprocess";
/**
 * Upstream shell vocabulary, derived through `@deepseek-ai/dsh-bash-local` —
 * this package does not depend on `@deepseek-ai/dsh-shell` directly, so the
 * execution types ride in through the executor's own signatures.
 */
export type ShellExecSpec = Parameters<LocalBashExecutor["execute"]>[0];
type ShellExecRequest = Parameters<LocalBashExecutor["resolve"]>[0];
export type ShellExecution = Awaited<ReturnType<LocalBashExecutor["execute"]>>;
/**
 * The resolved spec this executor stamps with its home-marker fields: an empty
 * `workdir` plus the relative tail that {@link WslShellExecutor.withDefaultWorkdir}
 * joins against the distro home. The extra keys are this provider's own; the
 * seam's `ShellExecSpec` does not know them.
 */
type WslExecSpec = ShellExecSpec & {
    relativeWorkdir?: string;
};
interface WslShellExecutorConfig {
    /** The pinned distro; empty means WSL's default. */
    distro: string;
    /** The `wsl.exe` path. */
    wslPath: string;
    /** The distro shell; empty resolves the login shell. */
    shell: string;
    /** Whether `<shell> -lc` semantics apply. */
    loginShell: boolean;
    /** Whether commands confine inside the distro. */
    sandbox: boolean;
    /** Which socket surfaces confined commands cannot reach. */
    socketIsolation: SocketIsolation;
    /** Network namespace policy for confined commands (`"inherit"` or `"none"`). */
    networkIsolation?: "inherit" | "none";
    /** Distro paths hidden from confined commands; `~` entries hit the distro home. */
    denyReads?: string[];
    /** Allowlisted physical device nodes (`"kvm"`) confined profiles pass through. */
    allowDevices?: readonly AllowedDeviceName[];
    /** Extra distro directories granted read-write under `workspace-write`. */
    writableRoots: string[];
    /**
     * Per-distro overrides of {@link writableRoots}: a distro named here grants
     * exactly that list instead, and an empty list grants nothing extra there.
     */
    writableRootsByDistro?: Record<string, string[]>;
    /** Official remote-workspace placeholder store; empty selects the default store. */
    remoteWorkspaceStore?: string;
    /** The interop stance; `visible` or unset leaves `/mnt` untouched. */
    interopVisibility?: "visible" | "masked" | "disabled";
    /** The volatile default workdir. */
    cwd: {
        get(): string | undefined;
    };
    /** The volatile Windows spawn directory. */
    hostCwd: {
        get(): string | undefined;
    };
    /** Extra env names forwarded through WSLENV. */
    forwardEnv: string[];
    /** The volatile default timeout. */
    timeoutMs: {
        get(): number;
    };
    /** The volatile timeout cap. */
    maxTimeoutMs: {
        get(): number;
    };
    /** The volatile per-stream output cap. */
    maxOutputBytes: {
        get(): number;
    };
    /** The volatile spill-file cap. */
    maxSpillBytes: {
        get(): number;
    };
    /** The volatile kill-escalation grace. */
    graceMs: {
        get(): number;
    };
    /** Whether execution prefers the resident agent. */
    agent: boolean;
    /** Session runtime: `true` requires it, `false` disables it, `"auto"` uses it when usable. */
    sessionSandbox: boolean | "auto";
    /** The session runtime's agent backend; `auto` when omitted. */
    agentBackend?: AgentBackend;
}
/**
 * The upstream executor's spawn-spec builder, re-opened for this subclass —
 * see docs/UPSTREAM-SPAWN-SEAM.md. Type-level bridge only; the runtime class
 * is untouched.
 */
export type SpawnSeamExecutor = Omit<LocalShellExecutor<LocalShellConfig>, "spawnSpec"> & {
    spawnSpec: (spec: ShellExecSpec, argv: readonly string[], signal?: AbortSignal) => SubprocessSpawnSpec;
};
/** The per-process confinement facts retained until settlement. */
interface ProcessFacts {
    /** The mode the process ran under. */
    mode: SandboxMode | undefined;
    /** The seam's enforcement completeness. */
    enforcement: "full" | "partial";
    /** The case-insensitive stderr substrings a denial produces. */
    denialSignatures: string[];
    /** Structured runner-failure evidence rules. */
    runnerFailureRules: Array<{
        fatalSignatures: string[];
        allowedExitCodes?: number[];
        informationalLines?: string[];
    }>;
    /** The confinement runner program (`argv[0]`), for spawn-failure attribution. */
    runnerProgram: string;
    /** The Linux workdir the process was given. */
    workdir: string;
    /** Whether the profile masks the Windows drive. */
    windowsDrive: "masked" | "visible";
    /** Which runtime the process used: the session scope or a per-command profile. */
    sessionScope: "session" | "per-command";
}
/**
 * Bash executor that runs every command inside a WSL distro.
 *
 * Extends the unconfined `LocalBashExecutor`, so command defaulting, deadline
 * handling, output caps, spill files and background-process management are the
 * shipped implementation's; this subclass replaces only the argv (prefix with
 * `wsl.exe`) and the process working directory (wsl.exe must be started from a
 * Windows directory, while the Linux directory rides on `--cd`).
 */
export declare class WslShellExecutor extends LocalBashExecutor {
    static inject: string[];
    static Config: z<Schemastery.ObjectS<NoInfer<{
        /**
         * Distro mode: empty/`"auto"` follows the request workdir, `"default"`
         * forces WSL's default, and an explicit name pins every command.
         */
        distro: z<string, string, "defined">;
        /** Path to `wsl.exe`; overridable for a non-standard install. */
        wslPath: z<string, string, "defined">;
        /**
         * The shell commands run in. Empty means "resolve the login shell of the
         * distro's user" — hardcoding bash silently ignores a user whose passwd
         * entry points at zsh, fish, dash, or anything else, losing their PATH and
         * rc setup. Set an absolute path inside the distro to pin one.
         */
        shell: z<string, string, "defined">;
        /**
         * Login-shell semantics (`<shell> -lc`) source the profile scripts, which is
         * what makes an interactive WSL setup's PATH (nvm, cargo, pyenv) visible.
         * Set false for a fast, fully deterministic `<shell> -c`. Applies only to the
         * POSIX family — see `shellArgs` for why other shells get a bare `-c`.
         */
        loginShell: z<boolean, boolean, "defined">;
        /**
         * Confine every command inside the distro with `bwrap`, and report the
         * policy's mode through {@link sandboxMode}. Fails closed: a distro without
         * a usable `bwrap` produces `SANDBOX_UNAVAILABLE` rather than an unconfined
         * run. `false` restores the pre-sandbox behaviour exactly — commands run
         * unconfined and `sandboxMode` is `undefined`, so the model is told so.
         */
        sandbox: z<boolean, boolean, "defined">;
        /**
         * The interop stance in one key (WSL-314), expanding to the per-key
         * values the measured matrix documents:
         *
         * - `visible` (default) — nothing masked; a confined command can read
         *   `/mnt` and launch Windows executables through interop, which escapes
         *   the Linux sandbox entirely.
         * - `masked` — `/mnt` is shadowed with an empty tmpfs; the drive's files
         *   and executables are unreachable (binfmt can still run a
         *   workspace-written .exe, so enforcement stays `partial`).
         * - `disabled` — `masked`, plus the distro-level closure: `[interop]
         *   enabled=false` in `/etc/wsl.conf` + `wsl --shutdown`, which the
         *   doctor's remedy prints as copy-paste (a config key does not write
         *   distro config; enforcement is the kernel's, not the schema's).
         *
         */
        interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
        /**
         * The socket surfaces a confined COMMAND cannot reach. The sandbox's mount
         * profile confines file effects, not process authority: a command can
         * otherwise ask the user's systemd manager to start a unit outside the
         * fence, or connect to a container daemon and start work outside it.
         *
         * - `off` (default) — nothing masked; the boundary is the documented
         *   `enforcement: partial`.
         * - `session-bus` — masks `$XDG_RUNTIME_DIR/bus` and
         *   `$XDG_RUNTIME_DIR/systemd/private`, so `systemd-run --user` and
         *   `systemctl --user` fail inside the command.
         * - `strict` — adds `/run/dbus/system_bus_socket` and the container
         *   sockets (`docker`, `podman`, `containerd`, `crio`) that exist and are
         *   reachable by the distro user; D-Bus and container clients inside the
         *   command fail.
         *
         * The masks are a narrowing, not a closure: same-user `/proc`, the
         * interop transport and other IPC remain, and `enforcement` stays
         * `partial`. The key applies to the command plane (`wsl-shell`); the
         * filesystem rows' confined agent runs only this plugin's fs protocol,
         * never model-authored commands. Verified by `pnpm run probe:sandbox`.
         */
        socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
        /**
         * Network namespace isolation for confined commands (`read-only` or
         * `workspace-write`):
         *
         * - `inherit` (default) — share the WSL distro's network stack so package
         *   managers, builds, and local servers reach the network normally.
         * - `none` — pass `--unshare-net` to `bwrap` (loopback only inside the
         *   command sandbox or session runtime). Creates a separate session runtime
         *   key when `sessionSandbox` is active. Inert under `danger-full-access`
         *   and `sandbox: false`; when Windows interop remains visible, a Windows
         *   executable on `/mnt` still keeps its host network token, so
         *   `enforcement` remains `partial`.
         */
        networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
        /**
         * Distro paths hidden from this row's confined commands. Each entry is
         * resolved inside the distro to the physical path a reader actually
         * reaches (`~` and `~/...` expand against the distro user's home; a
         * symlink resolves to its target), then shadowed on every confined
         * surface this row builds — the session runtime, the per-command bwrap
         * profile and the one-shot fallback: a directory as an empty read-only
         * tmpfs, a file behind a `/dev/null` bind. A confined command can no
         * longer read a listed path itself (`cat ~/.ssh/id_ed25519` fails), but
         * while Windows interop is visible — the default — it can still start a
         * Windows program, which reads the distro through
         * `\\wsl.localhost\<distro>\…` where neither the masks nor the file
         * checks reach. The list holds for commands only with
         * `interopVisibility: masked` (or `disabled`, once the distro itself
         * closed interop) together with `socketIsolation: strict`; a list set
         * without them is logged as a warning when the row starts and still
         * runs. The probe runs once per distro and list and is re-run after a
         * short TTL, so an entry that appears later is hidden too. Fail-closed:
         * a distro that cannot answer the probe refuses the command as
         * `SANDBOX_UNAVAILABLE` rather than running it un-denied, and an entry
         * that would hide the workspace or a `writableRoots` grant, that resolves
         * to a path another letter case of which names the same file (a
         * case-insensitive file system), or that the probe cannot check, is
         * refused as an invalid root. Only confined commands are affected —
         * `sandbox: false` and `danger-full-access` see everything, and the
         * boundary stays `enforcement: partial`. The file and search tools do
         * not read this key: write the same list on the `wsl-fs` row (its
         * confined write agent) and the `subprocess-wsl` row (its searches),
         * each of which honors its own copy; the root `sandbox-wsl` plane
         * carries no `denyReads` key. Default empty: nothing is hidden.
         */
        denyReads: z<string[], string[], "defined">;
        /**
         * Extra directories under `workspace-write`, in distro spelling. The
         * plugin grants them together with the workspace, so toolchain caches
         * (`~/.npm`, pnpm's store, `~/.cargo/registry`) and a linked worktree's
         * shared Git directory work without escalating the whole command to
         * `danger-full-access`. `~` and `~/...` expand against the distro user's
         * home; every entry must be an existing physical directory. Entries
         * already writable (inside the workspace, `/tmp`, `/dev/shm`) and entries
         * nested inside another grant are ignored. The same list belongs on
         * `wsl-fs` so writes and commands see the same mount table. Default empty:
         * the mode still grants only the workspace and the temp areas.
         */
        writableRoots: z<string[], string[], "defined">;
        /**
         * Per-distro overrides of `writableRoots`. A distro named here grants that
         * list verbatim (an empty list grants nothing extra in it), so a cache list
         * that only exists in one distro stops refusing every command in another.
         * Default empty: every distro uses `writableRoots`.
         */
        writableRootsByDistro: Schema<Record<string, string[]>>;
        /**
         * Device passthrough allowlist (`"kvm"` only for now), default empty.
         * Each name is verified inside the distro first: only a physical
         * non-symlink character device is bound with `--dev-bind` after
         * `--dev /dev`; a missing or invalid node is skipped with a diagnostic
         * and the command keeps its normal boundary. Applies to `workspace-write`
         * / `read-only` profiles in Layer A; a `danger-full-access` command skips
         * bwrap entirely and already sees devices. In Layer B the upstream inner
         * profile still masks `/dev`, so only the outer daemon row
         * (`environment-wsl-config`) can pass the device to `danger-full-access`.
         * Exposing a device node widens the kernel attack surface; the contract
         * stays `enforcement: "partial"`.
         */
        allowDevices: z<"kvm"[], "kvm"[], "defined">;
        /**
         * Official remote-workspace placeholder store, the same path as
         * `fs-routing` / `sandbox-wsl`. Empty selects the default store. A shared
         * policy `additionalWritableRoots` entry naming a same-distro Layer B
         * placeholder is normalized through its marker to the Linux path before
         * resolution; every other Windows path still fails closed.
         */
        remoteWorkspaceStore: z<string, string, "defined">;
        /**
         * Default workdir for a request that names none; accepts `/home/andy/proj`,
         * a UNC path, or `C:\...`. Empty — the default — means the distro user's
         * home, resolved inside the distro.
         */
        cwd: z<string, string, "volatile">;
        /** Windows directory the `wsl.exe` process itself starts in. */
        hostCwd: z<string, string, "volatile">;
        /** Extra env names to forward into the distro through WSLENV. */
        forwardEnv: z<string[], string[], "defined">;
        timeoutMs: z<number, number, "volatile-defined">;
        maxTimeoutMs: z<number, number, "volatile-defined">;
        maxOutputBytes: z<number, number, "volatile-defined">;
        maxSpillBytes: z<number, number, "volatile-defined">;
        graceMs: z<number, number, "volatile-defined">;
        /**
         * Run commands through the resident agent when it is up (one long-lived
         * in-distro process; in-distro timeout semantics), falling back to the
         * one-shot `wsl.exe` path whenever the agent is out and the command had
         * not reached it. A command that was in flight when the resident died is
         * not run again — its state is unknown — and fails saying so. `false`
         * never uses the agent. The confinement, the output budgets' shapes and
         * the result decoration are identical on both paths.
         */
        agent: z<boolean, boolean, "defined">;
        agentBackend: z<"auto" | "native" | "shell", "auto" | "native" | "shell", "defined">;
        /**
         * Run this session's commands in one persistent systemd user scope (ADR
         * 0001): background processes survive the command that started them, `/tmp`
         * is the distro's real `/tmp` under workspace-write, and `ps` sees the
         * session. The executor holds the runtime until the session's agent is
         * disposed, then stops it. Requires systemd, a reachable user manager and
         * `Linger`; the preflight refuses with the remedy when one is missing, and
         * only a success is cached. Off by default; requires `agent: true`.
         */
        sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        /**
         * Distro mode: empty/`"auto"` follows the request workdir, `"default"`
         * forces WSL's default, and an explicit name pins every command.
         */
        distro: z<string, string, "defined">;
        /** Path to `wsl.exe`; overridable for a non-standard install. */
        wslPath: z<string, string, "defined">;
        /**
         * The shell commands run in. Empty means "resolve the login shell of the
         * distro's user" — hardcoding bash silently ignores a user whose passwd
         * entry points at zsh, fish, dash, or anything else, losing their PATH and
         * rc setup. Set an absolute path inside the distro to pin one.
         */
        shell: z<string, string, "defined">;
        /**
         * Login-shell semantics (`<shell> -lc`) source the profile scripts, which is
         * what makes an interactive WSL setup's PATH (nvm, cargo, pyenv) visible.
         * Set false for a fast, fully deterministic `<shell> -c`. Applies only to the
         * POSIX family — see `shellArgs` for why other shells get a bare `-c`.
         */
        loginShell: z<boolean, boolean, "defined">;
        /**
         * Confine every command inside the distro with `bwrap`, and report the
         * policy's mode through {@link sandboxMode}. Fails closed: a distro without
         * a usable `bwrap` produces `SANDBOX_UNAVAILABLE` rather than an unconfined
         * run. `false` restores the pre-sandbox behaviour exactly — commands run
         * unconfined and `sandboxMode` is `undefined`, so the model is told so.
         */
        sandbox: z<boolean, boolean, "defined">;
        /**
         * The interop stance in one key (WSL-314), expanding to the per-key
         * values the measured matrix documents:
         *
         * - `visible` (default) — nothing masked; a confined command can read
         *   `/mnt` and launch Windows executables through interop, which escapes
         *   the Linux sandbox entirely.
         * - `masked` — `/mnt` is shadowed with an empty tmpfs; the drive's files
         *   and executables are unreachable (binfmt can still run a
         *   workspace-written .exe, so enforcement stays `partial`).
         * - `disabled` — `masked`, plus the distro-level closure: `[interop]
         *   enabled=false` in `/etc/wsl.conf` + `wsl --shutdown`, which the
         *   doctor's remedy prints as copy-paste (a config key does not write
         *   distro config; enforcement is the kernel's, not the schema's).
         *
         */
        interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
        /**
         * The socket surfaces a confined COMMAND cannot reach. The sandbox's mount
         * profile confines file effects, not process authority: a command can
         * otherwise ask the user's systemd manager to start a unit outside the
         * fence, or connect to a container daemon and start work outside it.
         *
         * - `off` (default) — nothing masked; the boundary is the documented
         *   `enforcement: partial`.
         * - `session-bus` — masks `$XDG_RUNTIME_DIR/bus` and
         *   `$XDG_RUNTIME_DIR/systemd/private`, so `systemd-run --user` and
         *   `systemctl --user` fail inside the command.
         * - `strict` — adds `/run/dbus/system_bus_socket` and the container
         *   sockets (`docker`, `podman`, `containerd`, `crio`) that exist and are
         *   reachable by the distro user; D-Bus and container clients inside the
         *   command fail.
         *
         * The masks are a narrowing, not a closure: same-user `/proc`, the
         * interop transport and other IPC remain, and `enforcement` stays
         * `partial`. The key applies to the command plane (`wsl-shell`); the
         * filesystem rows' confined agent runs only this plugin's fs protocol,
         * never model-authored commands. Verified by `pnpm run probe:sandbox`.
         */
        socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
        /**
         * Network namespace isolation for confined commands (`read-only` or
         * `workspace-write`):
         *
         * - `inherit` (default) — share the WSL distro's network stack so package
         *   managers, builds, and local servers reach the network normally.
         * - `none` — pass `--unshare-net` to `bwrap` (loopback only inside the
         *   command sandbox or session runtime). Creates a separate session runtime
         *   key when `sessionSandbox` is active. Inert under `danger-full-access`
         *   and `sandbox: false`; when Windows interop remains visible, a Windows
         *   executable on `/mnt` still keeps its host network token, so
         *   `enforcement` remains `partial`.
         */
        networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
        /**
         * Distro paths hidden from this row's confined commands. Each entry is
         * resolved inside the distro to the physical path a reader actually
         * reaches (`~` and `~/...` expand against the distro user's home; a
         * symlink resolves to its target), then shadowed on every confined
         * surface this row builds — the session runtime, the per-command bwrap
         * profile and the one-shot fallback: a directory as an empty read-only
         * tmpfs, a file behind a `/dev/null` bind. A confined command can no
         * longer read a listed path itself (`cat ~/.ssh/id_ed25519` fails), but
         * while Windows interop is visible — the default — it can still start a
         * Windows program, which reads the distro through
         * `\\wsl.localhost\<distro>\…` where neither the masks nor the file
         * checks reach. The list holds for commands only with
         * `interopVisibility: masked` (or `disabled`, once the distro itself
         * closed interop) together with `socketIsolation: strict`; a list set
         * without them is logged as a warning when the row starts and still
         * runs. The probe runs once per distro and list and is re-run after a
         * short TTL, so an entry that appears later is hidden too. Fail-closed:
         * a distro that cannot answer the probe refuses the command as
         * `SANDBOX_UNAVAILABLE` rather than running it un-denied, and an entry
         * that would hide the workspace or a `writableRoots` grant, that resolves
         * to a path another letter case of which names the same file (a
         * case-insensitive file system), or that the probe cannot check, is
         * refused as an invalid root. Only confined commands are affected —
         * `sandbox: false` and `danger-full-access` see everything, and the
         * boundary stays `enforcement: partial`. The file and search tools do
         * not read this key: write the same list on the `wsl-fs` row (its
         * confined write agent) and the `subprocess-wsl` row (its searches),
         * each of which honors its own copy; the root `sandbox-wsl` plane
         * carries no `denyReads` key. Default empty: nothing is hidden.
         */
        denyReads: z<string[], string[], "defined">;
        /**
         * Extra directories under `workspace-write`, in distro spelling. The
         * plugin grants them together with the workspace, so toolchain caches
         * (`~/.npm`, pnpm's store, `~/.cargo/registry`) and a linked worktree's
         * shared Git directory work without escalating the whole command to
         * `danger-full-access`. `~` and `~/...` expand against the distro user's
         * home; every entry must be an existing physical directory. Entries
         * already writable (inside the workspace, `/tmp`, `/dev/shm`) and entries
         * nested inside another grant are ignored. The same list belongs on
         * `wsl-fs` so writes and commands see the same mount table. Default empty:
         * the mode still grants only the workspace and the temp areas.
         */
        writableRoots: z<string[], string[], "defined">;
        /**
         * Per-distro overrides of `writableRoots`. A distro named here grants that
         * list verbatim (an empty list grants nothing extra in it), so a cache list
         * that only exists in one distro stops refusing every command in another.
         * Default empty: every distro uses `writableRoots`.
         */
        writableRootsByDistro: Schema<Record<string, string[]>>;
        /**
         * Device passthrough allowlist (`"kvm"` only for now), default empty.
         * Each name is verified inside the distro first: only a physical
         * non-symlink character device is bound with `--dev-bind` after
         * `--dev /dev`; a missing or invalid node is skipped with a diagnostic
         * and the command keeps its normal boundary. Applies to `workspace-write`
         * / `read-only` profiles in Layer A; a `danger-full-access` command skips
         * bwrap entirely and already sees devices. In Layer B the upstream inner
         * profile still masks `/dev`, so only the outer daemon row
         * (`environment-wsl-config`) can pass the device to `danger-full-access`.
         * Exposing a device node widens the kernel attack surface; the contract
         * stays `enforcement: "partial"`.
         */
        allowDevices: z<"kvm"[], "kvm"[], "defined">;
        /**
         * Official remote-workspace placeholder store, the same path as
         * `fs-routing` / `sandbox-wsl`. Empty selects the default store. A shared
         * policy `additionalWritableRoots` entry naming a same-distro Layer B
         * placeholder is normalized through its marker to the Linux path before
         * resolution; every other Windows path still fails closed.
         */
        remoteWorkspaceStore: z<string, string, "defined">;
        /**
         * Default workdir for a request that names none; accepts `/home/andy/proj`,
         * a UNC path, or `C:\...`. Empty — the default — means the distro user's
         * home, resolved inside the distro.
         */
        cwd: z<string, string, "volatile">;
        /** Windows directory the `wsl.exe` process itself starts in. */
        hostCwd: z<string, string, "volatile">;
        /** Extra env names to forward into the distro through WSLENV. */
        forwardEnv: z<string[], string[], "defined">;
        timeoutMs: z<number, number, "volatile-defined">;
        maxTimeoutMs: z<number, number, "volatile-defined">;
        maxOutputBytes: z<number, number, "volatile-defined">;
        maxSpillBytes: z<number, number, "volatile-defined">;
        graceMs: z<number, number, "volatile-defined">;
        /**
         * Run commands through the resident agent when it is up (one long-lived
         * in-distro process; in-distro timeout semantics), falling back to the
         * one-shot `wsl.exe` path whenever the agent is out and the command had
         * not reached it. A command that was in flight when the resident died is
         * not run again — its state is unknown — and fails saying so. `false`
         * never uses the agent. The confinement, the output budgets' shapes and
         * the result decoration are identical on both paths.
         */
        agent: z<boolean, boolean, "defined">;
        agentBackend: z<"auto" | "native" | "shell", "auto" | "native" | "shell", "defined">;
        /**
         * Run this session's commands in one persistent systemd user scope (ADR
         * 0001): background processes survive the command that started them, `/tmp`
         * is the distro's real `/tmp` under workspace-write, and `ps` sees the
         * session. The executor holds the runtime until the session's agent is
         * disposed, then stops it. Requires systemd, a reachable user manager and
         * `Linger`; the preflight refuses with the remedy when one is missing, and
         * only a success is cached. Off by default; requires `agent: true`.
         */
        sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    }>>, "plain">;
    /** Cached default distro, resolved once from `wsl.exe -l -q`. */
    resolvedDistro: string;
    /** Per-distro login shells, resolved once each (a configured shell bypasses the cache). */
    resolvedShells: Map<string, string>;
    /** Shared per-provider bookkeeping (homes, session runtimes, preflight caches). */
    runtimeBook: ProviderRuntimeBook;
    /** The default mode — the capability fact the tool layer reads. */
    mode: SandboxMode | undefined;
    /** The distro-side confinement, or nothing when the operator opted out. */
    sandbox: InstanceType<typeof WslSandbox> | undefined;
    /** The session-runtime registry; tests substitute it. */
    sessionRuntimes: SessionRuntimes;
    /** Isolates calls that have no session identity. */
    sessionRuntimeOwner: string;
    /** Ends the session runtimes with their sessions; see `SessionEndWatch`. */
    sessionEndWatch: SessionEndWatch;
    /** The preflight's host runner; tests substitute it. */
    sessionScopeProbe: (argv: string[]) => Promise<string>;
    /** The one-time writable-root check's runner; tests substitute it. */
    writableRootsProbe: (argv: string[]) => Promise<string>;
    /** The socket-facts probe's runner; tests substitute it. */
    socketIsolationProbe: (argv: string[]) => Promise<string>;
    /** The denyReads probe's runner; tests substitute it. */
    denyReadsProbe: (argv: string[]) => Promise<string>;
    /** The allowDevices probe's runner; tests substitute it. */
    allowDevicesProbe: (argv: string[]) => Promise<string>;
    /**
     * Per-process confinement facts retained until settlement. Overlapping calls
     * can carry different policies, so a shared latest-wrap value would classify
     * a process against the wrong facts. Unconfined processes have no entry.
     */
    processFacts: Map<ShellExecution, ProcessFacts>;
    /**
     * Per-distro homes, delegated to the shared runtime book: `provider-common`'s
     * `distroHome` reads this view, and tests pin the cache through it.
     */
    get resolvedHomes(): Map<string, string>;
    /**
     * The row's config without the peer's volatile wrapper. The schema validates
     * the plain shape; the wrapper only widens the type, so one accessor states
     * the cast instead of every method repeating it.
     */
    private get wslConfig();
    /**
     * @param ctx - the composition context.
     * @param config - the validated plugin config.
     */
    constructor(ctx: Context, config: WslShellExecutorConfig);
    /**
     * The mode this executor confines with, or `undefined` when it does not
     * confine at all. `dsh-tool-bash` reads exactly this to decide whether to
     * advertise the escalation field, so it must disappear together with the
     * enforcement — never claim a boundary that is not applied.
     *
     * @returns the deployment default mode, or `undefined` when unconfined.
     */
    get sandboxMode(): SandboxMode | undefined;
    /**
     * One cache key per distro; the pinned distro matches case-insensitively and
     * keeps its configured spelling.
     *
     * @param distro - the distro name to key.
     * @returns the cache key.
     */
    private cacheKeyFor;
    /**
     * The distro used when no path supplies evidence: the pinned name, WSL's
     * default, or the default for the automatic modes.
     *
     * @returns the distro name.
     */
    distro(): Promise<string>;
    /**
     * The distro one command belongs to: an explicit pin wins; otherwise the
     * request workdir, then the configured `cwd`, may name a distro; both
     * absent falls back to WSL's default.
     *
     * @param workdir - the request's workdir, in any coordinate system.
     * @param cwd - the configured default workdir, when the caller has it.
     * @returns the distro name.
     */
    distroFor(workdir?: string, cwd?: string): Promise<string>;
    /**
     * The distro a request belongs to: the sandbox policy's workspace is the
     * strongest evidence, exactly as the filesystem provider treats it, then the
     * request workdir, then the configured cwd. In pinned mode the configured
     * distro still wins; a foreign policy workspace is refused by
     * {@link throwIfPolicyWorkspaceInAnotherDistro} before any bind.
     *
     * @param workdir - the request workdir, in any coordinate system.
     * @param policy - the resolved sandbox policy, when the request has one.
     * @param cwd - the configured fallback directory.
     * @returns the distro the command belongs to.
     */
    distroForRequest(workdir: string | undefined, policy: {
        workspaceRoot: string;
    } | undefined, cwd?: string): Promise<string>;
    /**
     * The shell name for the default/pinned distro, as the shell tool presents
     * it.
     *
     * @returns the basename of the shell; `shell` while the probe fails, and
     *   `bash` for an implausible basename.
     */
    shellName(): Promise<string>;
    /**
     * The shell for one distro: the configured shell, else that distro's login
     * shell, cached per distro. The default/pinned distro shares the same map
     * under its canonical name.
     *
     * @param distro - the distro name.
     * @returns an absolute path to the shell inside the distro.
     * @throws {Error} when neither the config nor the distro names a usable
     *   shell — the failure is not cached, so the next call re-probes.
     */
    shellFor(distro: string): Promise<string>;
    /**
     * The shell for the default/pinned distro: the configured one, else the
     * login shell through the shared per-distro cache.
     *
     * @returns an absolute path to the shell inside the distro.
     * @throws {Error} when neither the config nor the distro names a usable
     *   shell — the failure is not cached, so the next call re-probes.
     */
    shell(): Promise<string>;
    /**
     * Windows directory the `wsl.exe` process is started from.
     *
     * @returns the host directory to spawn in.
     */
    hostCwd(): string;
    /**
     * The shared resident agent serving this executor's distro.
     *
     * @param distro - the resolved distro name.
     * @returns the shared agent.
     */
    executionAgent(distro: string): WslAgent;
    /**
     * The persistent session runtime for one policy, when `sessionSandbox` is
     * on. The executor holds one reference per `(session, distro, workspace, policy)`;
     * the session's end (`agent/disposed`, through {@link sessionEndWatch})
     * releases them.
     *
     * @param policy - the resolved file-effect policy, when the executor has one.
     * @param resolved - the resolved spec, for the fallback workspace.
     * @param distro - the resolved distro name.
     * @param denyMasks - the physical paths the runtime's profile hides.
     * @returns the runtime entry, or undefined when the mode is off.
     */
    sessionRuntimeFor(policy: {
        mode: string;
        workspaceRoot: string;
        sessionId?: string;
    } | undefined, resolved: WslExecSpec, distro: string, writableRoots?: readonly string[], socketMasks?: readonly string[], maskInterop?: boolean, denyMasks?: DenyMasks, unshareNet?: boolean, allowDevices?: readonly AllowedDeviceName[]): SessionRuntimeEntry | undefined;
    /**
     * Run the session runtime's preflight once per executor. A failure is a
     * configuration verdict, not an agent outage: it is raised as an Error with
     * the remedy, so the command fails closed instead of falling back to the
     * per-command sandbox. Only success is cached, so a user who follows the
     * remedy (`loginctl enable-linger`, `[boot] systemd=true`) does not need to
     * restart the app.
     *
     * @param distro - the resolved distro name.
     * @returns resolved once the platform can host a session runtime.
     * @throws {Error} with the remedy when it cannot.
     */
    ensureSessionRuntimeUsable(distro: string): Promise<void>;
    /**
     * Whether this executor should use the session runtime for one distro, with
     * the `auto` downgrade and its bounded re-probe. `true` keeps the refusing
     * behavior; `false` stays off.
     *
     * @param distro - the resolved distro.
     * @returns whether to acquire the per-session scope.
     */
    wantsSessionRuntime(distro: string): Promise<boolean>;
    /**
     * Release every runtime this executor holds, stopping each scope. Called
     * when the row goes away (the preset is unregistered, the app shuts down) —
     * the sessions ended long before, each through {@link sessionEndWatch};
     * public so tests and shutdown paths can await it.
     *
     * @returns resolved once every runtime is torn down.
     */
    disposeSessionRuntimes(): Promise<void>;
    /**
     * The argv that runs INSIDE the distro for one spec: the resolved shell, its
     * login/command flags, and the command string. This is the argv a
     * distro-side sandbox wraps, which is why it is built separately from the
     * `wsl.exe` invocation around it.
     *
     * @param spec - the resolved spec from {@link LocalBashExecutor.resolve}.
     * @param shell - the resolved distro shell.
     * @returns the distro-side argv.
     */
    distroArgv(spec: ShellExecSpec, shell: string): string[];
    /**
     * Build the `wsl.exe` argv for one resolved spec. The command string is
     * passed as a single argv element to the resolved shell, so there is no
     * quoting layer of our own; Node's argv array reaches `wsl.exe` verbatim.
     *
     * `--exec` is load-bearing — see the comment inside.
     *
     * @param spec - the resolved spec from {@link LocalBashExecutor.resolve}.
     * @param distro - the resolved distro name.
     * @param shell - the resolved distro shell.
     * @param inner - the already-confined distro argv, when confinement applies.
     * @returns the argv to spawn.
     */
    argv(spec: ShellExecSpec, distro: string, shell: string, inner?: string[]): string[];
    /**
     * Override only the spawn's working directory and environment. `spec.workdir`
     * is a Linux path, which a Windows CreateProcess call cannot use as `cwd`.
     *
     * The inherited builder is private, so the call goes through the
     * {@link SpawnSeamExecutor} bridge (`inheritedSpawnSpec`) instead of `super`
     * — see docs/UPSTREAM-SPAWN-SEAM.md.
     *
     * @param spec - resolved execution settings.
     * @param argv - the argv from {@link WslShellExecutor.argv}.
     * @param signal - the spawn cancellation signal.
     * @returns the subprocess spawn spec.
     */
    spawnSpec(spec: ShellExecSpec, argv: readonly string[], signal?: AbortSignal): SubprocessSpawnSpec;
    /**
     * Resolve a request into a spec, replacing the parent's `process.cwd()`
     * fallback with this provider's distro-home marker and stamping the per-call
     * sandbox policy.
     *
     * The seam requires this step to be synchronous — the tool layer calls
     * `ctx.shell.execute(ctx.shell.resolve(…))` with no `await` between them — so
     * neither the home nor a confinement decision can be made here. Two request
     * shapes default to the home when no `cwd` is configured: one that names no
     * `workdir` at all, and one that names it only RELATIVELY — the parent
     * resolves the first against `process.cwd()` (a Windows directory) and has
     * nothing of its own to join the second onto. Both are stamped as the empty
     * marker, with a relative tail carried verbatim in `relativeWorkdir`;
     * {@link withDefaultWorkdir} resolves the pair against the home. The policy
     * travels on the spec to {@link execute}, which awaits the wrap.
     *
     * @param request - the caller's request.
     * @returns the fully-resolved spec.
     */
    resolve(request: ShellExecRequest): WslExecSpec;
    /**
     * The spec to execute, with the home marker resolved against the distro
     * user's home: `workdir: ""` becomes the home itself, and a relative tail
     * carried by {@link WslShellExecutor.resolve} is joined under it. That is one
     * `sh -c 'printf %s "$HOME"'` per distro, cached, and it happens only for a
     * request that defaulted — an absolute workdir never reaches here.
     *
     * @param spec - the resolved spec.
     * @returns the spec to execute.
     */
    withDefaultWorkdir(spec: WslExecSpec): Promise<WslExecSpec>;
    /**
     * Decorate a handle's foreground projection in place, memoized once. The
     * handle keeps its identity — never wrapped in a second object — because the
     * per-process facts and `onProcessDone` key on the exact instance.
     *
     * @template H - the concrete handle type, preserved so the decorated handle
     *   keeps its identity in the callers' types; the settled result row the maps
     *   are spelled in is derived from its `result()`.
     * @param ex - the execution handle to decorate.
     * @param map - maps the settled result.
     * @param mapError - maps a rejection, when the caller has one.
     * @returns the same handle.
     */
    static decorateResult<H extends {
        result(): Promise<unknown>;
    }>(ex: H, map: (result: Awaited<ReturnType<H["result"]>>) => Awaited<ReturnType<H["result"]>>, mapError: (error: unknown) => Awaited<ReturnType<H["result"]>> | Promise<Awaited<ReturnType<H["result"]>>>): H;
    /**
     * Stamp the per-process sandbox facts before `done` settles, so a background
     * process reports the same mode, denial and enforcement a foreground run
     * would. Signal deaths are not denials.
     *
     * @param proc - the settled process handle.
     * @param stderr - the process's retained stderr tail used by subclasses for settlement classification.
     * @param providerRejected - whether the subprocess promise rejected without a direct outcome.
     * @param providerError - the provider rejection reason, which may itself be undefined.
     */
    onProcessDone(proc: ShellExecution, stderr: string, providerRejected: boolean, providerError?: unknown): void;
    /**
     * Reject a settled command that failed because the distro itself is missing,
     * stopped or unregistered.
     *
     * `wsl.exe` exits non-zero for that with an EMPTY stderr and its diagnostic on
     * stdout, so nothing else here can see it: the denial signatures read stderr, and
     * the result would otherwise reach the model as a bare non-zero code with no
     * cause. The message names the remedy and says plainly that a wider permission
     * cannot help — a sandbox flag does not create a distro.
     *
     * @param result - the settled shell result.
     * @param distro - the distro the command asked for.
     * @throws {Error} carrying the `WSL_E_*` code and the remedy.
     */
    throwIfDistroUnavailable(result: {
        exitCode?: number | null;
        stdout?: {
            text?: string;
        };
        stderr?: {
            text?: string;
        };
    } | undefined, distro: string): void;
    /**
     * Reject a command that ran in the wrong directory.
     *
     * `wsl.exe --cd <path>` does not fail on a missing directory: it warns on stderr,
     * runs the command in `/`, and exits 0. Reporting that as success would let a write
     * or a build act on the wrong tree while every signal says it worked, so it becomes
     * an error naming the directory that could not be entered.
     *
     * The relay line is matched against the directory THIS launch asked for, so
     * a command that merely prints such a line for another directory (a build
     * log, a test fixture) keeps its own result.
     *
     * @param result - the settled shell result.
     * @param workdir - the Linux directory the request asked for.
     * @throws {Error} naming the directory and the fallback that happened.
     */
    throwIfWorkdirMissing(result: {
        exitCode?: number | null;
        stdout?: {
            text?: string;
        };
        stderr?: {
            text?: string;
        };
    } | undefined, workdir: string): void;
    /**
     * The effective extra writable roots for one command: the row's
     * `writableRoots` plus the shared policy's `additionalWritableRoots`,
     * resolved to Linux paths and checked once per process. Empty unless the
     * command is confined under `workspace-write`.
     *
     * @param distro - the distro the command runs in.
     * @param policy - the per-call file-effect policy, when there is one.
     * @param signal - optional cancellation for the one-time check.
     * @returns the roots every confinement site binds.
     * @throws {SandboxInvalidRootError} when an entry cannot be granted or checked.
     */
    writableRootsFor(distro: string, policy: SandboxExecutionPolicy | undefined, signal?: AbortSignal): Promise<string[]>;
    /**
     * The socket masks one confined command's profile binds, resolved once per
     * distro from the row's `socketIsolation` stance. Empty when the sandbox is
     * off, the command is unconfined, or the stance is `off`. A probe failure is
     * a sandbox refusal, never an unmasked run.
     *
     * @param distro - the distro the command runs in.
     * @param mode - the per-call file-effect mode.
     * @param signal - optional cancellation for the one-time probe.
     * @returns the existing socket paths to mask.
     * @throws {SandboxUnavailableError} when a configured isolation cannot be resolved.
     */
    socketMasksFor(distro: string, mode: SandboxMode | undefined, signal?: AbortSignal): Promise<string[]>;
    /**
     * The deny masks one confined command's profile binds, resolved from the
     * row's `denyReads` list. Empty — with no probe and no extra round trip —
     * when the sandbox is off, the command is unconfined, or the list is empty.
     * The verdict and its error mapping live in {@link effectiveDenyMasks}, so
     * the filesystem row resolves the same list the same way. Skipped entries
     * reach the app log here as they do on the filesystem row. No physical
     * resolver rides along: the command plane's workspace check refuses a
     * symlinked workspace root outright, so the conflict check stays lexical.
     *
     * @param distro - the distro the command runs in.
     * @param mode - the per-call file-effect mode.
     * @param workspaceRoot - the policy workspace, in any coordinate system;
     *   `undefined` skips the conflict check.
     * @param writableRoots - the extra roots the profile binds, checked
     *   against the list as well.
     * @param signal - optional cancellation for the probe.
     * @returns the physical paths to hide.
     * @throws {SandboxInvalidRootError} when an entry is invalid or swallows
     *   the workspace or a grant.
     * @throws {SandboxUnavailableError} when the probe cannot answer.
     */
    denyMasksFor(distro: string, mode: SandboxMode | undefined, workspaceRoot: string | undefined, writableRoots?: readonly string[], signal?: AbortSignal): Promise<DenyMasks>;
    /**
     * Resolve the row's `allowDevices` allowlist inside one distro. Empty —
     * with no probe and no extra round trip — when the sandbox is off, the
     * command is unconfined, or the list is empty. Each requested device must
     * verify as a non-symlink character device; a missing or invalid node is
     * skipped with a diagnostic and never fails the command.
     *
     * @param distro - the distro the command runs in.
     * @param mode - the per-call file-effect mode.
     * @param signal - optional cancellation.
     * @returns the verified device names safe to pass to `bwrap`.
     */
    allowDevicesFor(distro: string, mode: SandboxMode | undefined, signal?: AbortSignal): Promise<AllowedDeviceName[]>;
    /**
     * Execute one resolved spec inside the distro, confined by the per-call policy
     * when there is one.
     *
     * Confinement wraps the DISTRO-side argv (`<shell> -lc <command>`) in `bwrap`
     * and hands the result to `wsl.exe --exec`, so the sandbox is built inside the
     * distro while the process that spawns it stays the ordinary Windows one. The
     * `danger-full-access` escalation — and an operator's `sandbox: false` — skip
     * the wrap entirely and run the command as before.
     *
     * @param spec - resolved execution settings.
     * @returns the live shell process handle.
     */
    execute(spec: ShellExecSpec): Promise<ShellExecution>;
    /**
     * Refuse a workdir that names another WSL distro — the shell-side twin of
     * the filesystem's `FS_OUTSIDE_DISTRO` fence. Left unguarded, `toLinuxPath`
     * strips the UNC's distro name and the command runs inside THIS distro
     * against whatever tree happens to share the path, silently, while the fs
     * side refuses the same workspace outright. The wording mirrors the fs
     * refusal (minus `restrictToDistro`, which is an fs-only key).
     *
     * @param workdir - the resolved workdir (UNC, Linux path, or Windows path).
     * @param distro - the pinned distro name.
     * @throws {Error} naming both distros and both ways out.
     */
    throwIfWorkdirInAnotherDistro(workdir: string, distro: string): void;
    /**
     * Refuse a sandbox policy whose workspace names another distro. The policy
     * root is bound read-write by `confine()` and the session runtime; without
     * this check its Linux spelling would be bound in this distro's namespace,
     * granting a same-named tree the policy never selected.
     *
     * @param policy - the resolved sandbox policy, when the request has one.
     * @param distro - the distro the command runs in.
     * @throws {Error} naming both the workspace and the pinned distro.
     */
    throwIfPolicyWorkspaceInAnotherDistro(policy: {
        workspaceRoot: string;
    } | undefined, distro: string): void;
    /**
     * The agent-backed execution path: one long-lived in-distro process, the
     * confinement argv unchanged, the handle shape unchanged. An
     * {@link AgentUnavailableError} for a command the resident never took
     * retries on the one-shot path behind one unified handle proxy — unless
     * `sessionSandbox: true` made the session scope mandatory, in which case
     * the failure surfaces instead of dropping the scope. One for a command
     * that was in flight when the resident was lost also propagates.
     *
     * @param resolved - the resolved spec from {@link WslShellExecutor.execute}.
     * @param distro - the resolved distro name.
     * @param shell - the resolved distro shell.
     * @param denyMasks - the physical paths the profile hides.
     * @returns the decorated execution result.
     */
    executeViaAgent(resolved: WslExecSpec, distro: string, shell: string, writableRoots?: readonly string[], socketMasks?: readonly string[], maskInterop?: boolean, denyMasks?: DenyMasks, unshareNet?: boolean, allowDevices?: readonly AllowedDeviceName[]): Promise<ShellExecution>;
    /**
     * The pre-agent execution path, verbatim: one `wsl.exe` per command through
     * the inherited `executeArgv` machinery. Kept as the permanent fallback for
     * an out-of-service agent and as the `agent: false` behaviour.
     *
     * @param resolved - the resolved spec.
     * @param distro - the resolved distro name.
     * @param shell - the resolved distro shell.
     * @param denyMasks - the physical paths the profile hides.
     * @returns the decorated execution result.
     */
    executeOneShot(resolved: WslExecSpec, distro: string, shell: string, writableRoots?: readonly string[], socketMasks?: readonly string[], maskInterop?: boolean, denyMasks?: DenyMasks, unshareNet?: boolean, allowDevices?: readonly AllowedDeviceName[]): Promise<ShellExecution>;
    /**
     * The confined one-shot's argv prepare: confine the distro argv under the
     * policy, keep the resulting profile for the fact-stamper and the settlement
     * mapping, and hand back the wrapped host argv.
     *
     * @param resolved - the resolved spec.
     * @param distro - the resolved distro name.
     * @param shell - the resolved distro shell.
     * @param policy - the confined policy (narrowed in by `executeOneShot`).
     * @param slot - the closure the builder assigns the profile into.
     * @param writableRoots - the effective extra roots the profile binds.
     * @param denyMasks - the physical paths the profile hides.
     * @param unshareNet - whether `--unshare-net` wraps the confined command.
     * @param signal - the caller's cancellation.
     */
    private prepareConfinedArgv;
    /**
     * Stamp the per-process sandbox facts before `done` settles, so a background
     * process reports the same mode, denial and enforcement a foreground run
     * would.
     *
     * @param resolved - the resolved spec.
     * @param mode - the confined policy's mode.
     * @param slot - the closure holding the assigned profile.
     * @param process - the spawned handle.
     */
    private stampConfinedFacts;
    /**
     * Settle one confined one-shot result: the distro and workdir verdicts, the
     * never-armed honesty stamp, the runner-failure throw, and the denial facts.
     *
     * @param result - the settled process result.
     * @param distro - the resolved distro name.
     * @param resolved - the resolved spec.
     * @param mode - the confined policy's mode.
     * @param confined - the profile the argv prepare armed, when it ran.
     */
    private settleConfinedOneShot;
}
