import z from "@deepseek-ai/schemastery";
import type Schema from "@deepseek-ai/schemastery";
import { randomUUID } from "node:crypto";
import { ENV_OVERRIDES, LocalBashExecutor } from "@deepseek-ai/dsh-bash-local";
import { LocalShellExecutor, type LocalShellConfig } from "@deepseek-ai/dsh-shell-local";
import { classifyRunnerFailure, isRunnerSpawnFailure, matchesSignature, SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { isAnotherDistrosUnc, isRelativeWorldPath, toLinuxPath, windowsToLinuxMount } from "./paths.js";
import { pinnedDistro } from "./distro-route.js";
import { WslSandbox } from "./sandbox.js";
import { ALLOWED_DEVICE_NAMES, confinedLaunchCommand, withBwrapSetenv, type AllowedDeviceName } from "./bwrap.js";
import { resolveAllowedDevices, validateAllowDevicesConfig } from "./allowed-devices.js";
export { confinedLaunchCommand, withBwrapSetenv } from "./bwrap.js";
import { withBwrapHint } from "./sandbox-core.js";
import type { WslAgent } from "./agent.js";
import { AgentRequestStateUnknownError, AgentUnavailableError, SpawnError } from "./agent-errors.js";
import { agentExecutionHandle, type AgentExecutionHandle } from "./agent-exec.js";
import { sharedAgent } from "./agent-shared.js";
import { SessionRuntimes, probeSessionRuntime, sessionRuntimes, setSessionNativeAgent } from "./session-runtime.js";
import { configureAgentBackend, ensureNativeSessionAgent } from "./native-agent.js";
import { installMessagesLocale, t } from "./messages.js";
import type { AgentBackend } from "./native-agent.js";
import type { SessionRuntimeEntry } from "./session-runtime.js";
import { defaultDistro, defaultShell, runCapture, shellArgs, workdirFailure, wslErrorCode } from "./wsl.js";
import { registerConfiguredWritableRoots, validateWritableRootsByDistroConfig, validateWritableRootsConfig, writableRootsForDistro } from "./writable-roots.js";
import { masksInterop, SocketIsolationError, socketMasksFor as resolveSocketMasks, type SocketIsolation } from "./socket-isolation.js";
import { EMPTY_DENY_MASKS, validateDenyReadsConfig, type DenyMasks } from "./deny-reads.js";
import { ProviderRuntimeBook, SessionEndWatch, configuredCwd, denyReadsCommandPlaneWarning, distroHome, effectiveDenyMasks, effectiveMaskWindowsDrive, effectiveWritableRoots, resolveExecHostDistro, resolveOperationDistro, sessionRuntimeWanted } from "./provider-common.js";
import type { Context } from "@deepseek-ai/cordis";
import type { ConfinedSandboxMode, SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import type { SubprocessSpawnSpec } from "@deepseek-ai/dsh-subprocess";

/** The settled shape the agent handle's `result()` resolves with. */
type AgentSettledResult = Awaited<ReturnType<AgentExecutionHandle["result"]>>;
/** The settled shape `executeOneShot`'s `result()` resolves with. */
type ShellSettledResult = Awaited<ReturnType<ShellExecution["result"]>>;

/**
 * The common read/lifecycle surface of the agent handle and the one-shot
 * handle, which the unified execution handle delegates to through one shared
 * active-handle slot.
 */
interface ExecutionHandleView {
  status: ShellExecution["status"];
  exitCode: number | null;
  signal: string | null;
  observed: ShellExecution["observed"];
  done: Promise<void>;
  readOutput(): { delta: string, lossy: boolean };
  kill(): boolean;
  sandbox?: ShellExecution["sandbox"];
}

/**
 * Upstream shell vocabulary, derived through `@deepseek-ai/dsh-bash-local` —
 * this package does not depend on `@deepseek-ai/dsh-shell` directly, so the
 * execution types ride in through the executor's own signatures.
 */
export type ShellExecSpec = Parameters<LocalBashExecutor["execute"]>[0];
type ShellExecRequest = Parameters<LocalBashExecutor["resolve"]>[0];
export type ShellExecution = Awaited<ReturnType<LocalBashExecutor["execute"]>>;

/**
 * One confined command's distro-side profile, as the confinement returns it:
 * the wrapped argv, the enforcement completeness, the denial dialect, the
 * runner-failure rules and the Windows-drive masking fact.
 */
type ConfinedProfile = Awaited<ReturnType<InstanceType<typeof WslSandbox>["confine"]>>;

/**
 * The resolved spec this executor stamps with its home-marker fields: an empty
 * `workdir` plus the relative tail that {@link WslShellExecutor.withDefaultWorkdir}
 * joins against the distro home. The extra keys are this provider's own; the
 * seam's `ShellExecSpec` does not know them.
 */
type WslExecSpec = ShellExecSpec & { relativeWorkdir?: string };

/**
 * Whether one rejection is the executor's cue to run the command again on the
 * one-shot `wsl.exe` path: the resident is out AND the command provably never
 * reached a distro process through it. A request that was with the resident
 * when it was lost may have run — {@link AgentRequestStateUnknownError} — and
 * re-running it there would run non-idempotent work twice, or report a create
 * that succeeded as a refusal, so it is not a cue.
 *
 * @param error - the rejection the agent path settled with.
 * @returns true when the command may be retried one-shot.
 */
function isFallbackCue(error: unknown): error is AgentUnavailableError {
  return error instanceof AgentUnavailableError && !(error instanceof AgentRequestStateUnknownError);
}

/**
 * Every model shell call gets a rebuilt managed `DSH_*` namespace (see
 * `dsh-shell-env` / `ctx.shellEnv`). Those names exist only in the Windows-side
 * process, so unless they are listed in WSLENV they never reach the distro and
 * the model sees none of its environment facts.
 */
/**
 * Of the managed facts, these two carry Windows paths. WSL's `WSLENV` `/p` flag
 * translates them on the way in, so a command inside the distro gets a usable
 * `/mnt/c/...` path instead of `C:\...`. `DSH_WSL_HOME` is deliberately absent:
 * it is already a POSIX path, and translating it would corrupt it.
 */
const DSH_ENV_PREFIX = "DSH_";
const PATH_TRANSLATED = new Set([`${DSH_ENV_PREFIX}HOME`, `${DSH_ENV_PREFIX}PROFILE_DIR`]);

/** Env names that are meaningful on the Linux side and safe to forward. */
const SAFE_FORWARD = ["NO_COLOR", "TERM", "PAGER", "GIT_PAGER", "LANG", "LC_ALL"];
/** Environment variable name grammar accepted by the resident's `env --` and bwrap `--setenv`. */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
  cwd: { get(): string | undefined };
  /** The volatile Windows spawn directory. */
  hostCwd: { get(): string | undefined };
  /** Extra env names forwarded through WSLENV. */
  forwardEnv: string[];
  /** The volatile default timeout. */
  timeoutMs: { get(): number };
  /** The volatile timeout cap. */
  maxTimeoutMs: { get(): number };
  /** The volatile per-stream output cap. */
  maxOutputBytes: { get(): number };
  /** The volatile spill-file cap. */
  maxSpillBytes: { get(): number };
  /** The volatile kill-escalation grace. */
  graceMs: { get(): number };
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
  spawnSpec: (
    spec: ShellExecSpec,
    argv: readonly string[],
    signal?: AbortSignal,
  ) => SubprocessSpawnSpec;
};

const inheritedSpawnSpec = (LocalShellExecutor.prototype as unknown as SpawnSeamExecutor).spawnSpec;

/** The per-process confinement facts retained until settlement. */
interface ProcessFacts {
  /** The mode the process ran under. */
  mode: SandboxMode | undefined;
  /** The seam's enforcement completeness. */
  enforcement: "full" | "partial";
  /** The case-insensitive stderr substrings a denial produces. */
  denialSignatures: string[];
  /** Structured runner-failure evidence rules. */
  runnerFailureRules: Array<{ fatalSignatures: string[], allowedExitCodes?: number[], informationalLines?: string[] }>;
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
 * The refusal both shell resolvers share: the probes named no shell, and the
 * command must not quietly run under some other interpreter.
 *
 * @param distro - the distro whose shell could not be resolved.
 */
const unusableShell = (distro: string): Error =>
  new Error(
    `dsh-plugin-wsl: distro "${distro}" named no usable shell (passwd probe and $SHELL both failed). ` +
      `Check the user's login shell in /etc/passwd (\`getent passwd "$(id -u)"\` inside the distro), ` +
      `or point this row's \`shell\` at an existing absolute path.`,
  );

/**
 * Bash executor that runs every command inside a WSL distro.
 *
 * Extends the unconfined `LocalBashExecutor`, so command defaulting, deadline
 * handling, output caps, spill files and background-process management are the
 * shipped implementation's; this subclass replaces only the argv (prefix with
 * `wsl.exe`) and the process working directory (wsl.exe must be started from a
 * Windows directory, while the Linux directory rides on `--cd`).
 */
export class WslShellExecutor
  extends LocalBashExecutor {
  static inject = ["subprocess", "sandboxPolicy"];

  static Config = z.object({
    /**
     * Distro mode: empty/`"auto"` follows the request workdir, `"default"`
     * forces WSL's default, and an explicit name pins every command.
     */
    distro: z.string().default(""),
    /** Path to `wsl.exe`; overridable for a non-standard install. */
    wslPath: z.string().default("wsl.exe"),
    /**
     * The shell commands run in. Empty means "resolve the login shell of the
     * distro's user" — hardcoding bash silently ignores a user whose passwd
     * entry points at zsh, fish, dash, or anything else, losing their PATH and
     * rc setup. Set an absolute path inside the distro to pin one.
     */
    shell: z.string().default(""),
    /**
     * Login-shell semantics (`<shell> -lc`) source the profile scripts, which is
     * what makes an interactive WSL setup's PATH (nvm, cargo, pyenv) visible.
     * Set false for a fast, fully deterministic `<shell> -c`. Applies only to the
     * POSIX family — see `shellArgs` for why other shells get a bare `-c`.
     */
    loginShell: z.boolean().default(true),
    /**
     * Confine every command inside the distro with `bwrap`, and report the
     * policy's mode through {@link sandboxMode}. Fails closed: a distro without
     * a usable `bwrap` produces `SANDBOX_UNAVAILABLE` rather than an unconfined
     * run. `false` restores the pre-sandbox behaviour exactly — commands run
     * unconfined and `sandboxMode` is `undefined`, so the model is told so.
     */
    sandbox: z.boolean().default(true),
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
    interopVisibility: z.union(["visible", "masked", "disabled"]),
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
    socketIsolation: z.union(["off", "session-bus", "strict"]).default("off"),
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
    networkIsolation: z.union(["inherit", "none"]).default("inherit"),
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
    denyReads: z.array(z.string()).default([]),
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
    writableRoots: z.array(z.string()).default([]),
    /**
     * Per-distro overrides of `writableRoots`. A distro named here grants that
     * list verbatim (an empty list grants nothing extra in it), so a cache list
     * that only exists in one distro stops refusing every command in another.
     * Default empty: every distro uses `writableRoots`.
     */
    writableRootsByDistro: z.dict(z.array(z.string())).default({}) as unknown as Schema<Record<string, string[]>>,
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
    allowDevices: z.array(z.union([...ALLOWED_DEVICE_NAMES])).default([]),
    /**
     * Official remote-workspace placeholder store, the same path as
     * `fs-routing` / `sandbox-wsl`. Empty selects the default store. A shared
     * policy `additionalWritableRoots` entry naming a same-distro Layer B
     * placeholder is normalized through its marker to the Linux path before
     * resolution; every other Windows path still fails closed.
     */
    remoteWorkspaceStore: z.string().default(""),
    /**
     * Default workdir for a request that names none; accepts `/home/andy/proj`,
     * a UNC path, or `C:\...`. Empty — the default — means the distro user's
     * home, resolved inside the distro.
     */
    cwd: z.string().volatile(),
    /** Windows directory the `wsl.exe` process itself starts in. */
    hostCwd: z.string().volatile(),
    /** Extra env names to forward into the distro through WSLENV. */
    forwardEnv: z.array(z.string()).default([]),
    timeoutMs: z.number().default(12e4).volatile(),
    maxTimeoutMs: z.number().default(6e5).volatile(),
    maxOutputBytes: z.number().default(64e3).volatile(),
    maxSpillBytes: z.number().default(64 * 1024 * 1024).volatile(),
    graceMs: z.number().default(3e3).volatile(),
    /**
     * Run commands through the resident agent when it is up (one long-lived
     * in-distro process; in-distro timeout semantics), falling back to the
     * one-shot `wsl.exe` path whenever the agent is out and the command had
     * not reached it. A command that was in flight when the resident died is
     * not run again — its state is unknown — and fails saying so. `false`
     * never uses the agent. The confinement, the output budgets' shapes and
     * the result decoration are identical on both paths.
     */
    agent: z.boolean().default(true),
    agentBackend: z.union(["auto", "native", "shell"]).default("auto"),
    /**
     * Run this session's commands in one persistent systemd user scope (ADR
     * 0001): background processes survive the command that started them, `/tmp`
     * is the distro's real `/tmp` under workspace-write, and `ps` sees the
     * session. The executor holds the runtime until the session's agent is
     * disposed, then stops it. Requires systemd, a reachable user manager and
     * `Linger`; the preflight refuses with the remedy when one is missing, and
     * only a success is cached. Off by default; requires `agent: true`.
     */
    sessionSandbox: z.union([z.boolean(), z.const("auto")]).default(false),
  });

  /** Cached default distro, resolved once from `wsl.exe -l -q`. */
  declare resolvedDistro: string;
  /** Per-distro login shells, resolved once each (a configured shell bypasses the cache). */
  declare resolvedShells: Map<string, string>;
  /** Shared per-provider bookkeeping (homes, session runtimes, preflight caches). */
  declare runtimeBook: ProviderRuntimeBook;
  /** The default mode — the capability fact the tool layer reads. */
  declare mode: SandboxMode | undefined;
  /** The distro-side confinement, or nothing when the operator opted out. */
  declare sandbox: InstanceType<typeof WslSandbox> | undefined;
  /** The session-runtime registry; tests substitute it. */
  declare sessionRuntimes: SessionRuntimes;
  /** Isolates calls that have no session identity. */
  declare sessionRuntimeOwner: string;
  /** Ends the session runtimes with their sessions; see `SessionEndWatch`. */
  declare sessionEndWatch: SessionEndWatch;
  /** The preflight's host runner; tests substitute it. */
  declare sessionScopeProbe: (argv: string[]) => Promise<string>;
  /** The one-time writable-root check's runner; tests substitute it. */
  declare writableRootsProbe: (argv: string[]) => Promise<string>;
  /** The socket-facts probe's runner; tests substitute it. */
  declare socketIsolationProbe: (argv: string[]) => Promise<string>;
  /** The denyReads probe's runner; tests substitute it. */
  declare denyReadsProbe: (argv: string[]) => Promise<string>;
  /** The allowDevices probe's runner; tests substitute it. */
  declare allowDevicesProbe: (argv: string[]) => Promise<string>;
  /**
   * Per-process confinement facts retained until settlement. Overlapping calls
   * can carry different policies, so a shared latest-wrap value would classify
   * a process against the wrong facts. Unconfined processes have no entry.
   */
  declare processFacts: Map<ShellExecution, ProcessFacts>;

  /**
   * Per-distro homes, delegated to the shared runtime book: `provider-common`'s
   * `distroHome` reads this view, and tests pin the cache through it.
   */
  get resolvedHomes(): Map<string, string> {
    return this.runtimeBook.homes;
  }

  /**
   * The row's config without the peer's volatile wrapper. The schema validates
   * the plain shape; the wrapper only widens the type, so one accessor states
   * the cast instead of every method repeating it.
   */
  private get wslConfig(): WslShellExecutorConfig {
    return this.config as unknown as WslShellExecutorConfig;
  }

  /**
   * @param ctx - the composition context.
   * @param config - the validated plugin config.
   */
  constructor(ctx: Context, config: WslShellExecutorConfig) {
    super(ctx, config);
    validateWritableRootsConfig(config.writableRoots);
    validateWritableRootsByDistroConfig(config.writableRootsByDistro);
    ctx.effect(() => registerConfiguredWritableRoots({ writableRoots: config.writableRoots ?? [], writableRootsByDistro: config.writableRootsByDistro, wslPath: config.wslPath }));
    validateDenyReadsConfig(config.denyReads);
    validateAllowDevicesConfig(config.allowDevices);
    // Said once, here: a list that cannot hold for commands is never silent,
    // and the row still runs (see `denyReadsCommandPlaneWarning`).
    const denyReadsWarning = denyReadsCommandPlaneWarning(config);
    if (denyReadsWarning !== undefined) this.ctx.logger?.warn?.(denyReadsWarning);
    configureAgentBackend(config.agentBackend ?? "auto");
    installMessagesLocale(ctx);
    this.resolvedDistro = pinnedDistro(config.distro) ?? "";
    this.resolvedShells = new Map();
    this.runtimeBook = new ProviderRuntimeBook();
    this.mode = config.sandbox ? ctx.sandboxPolicy.defaultMode : undefined;
    this.sandbox = config.sandbox
      ? new WslSandbox({ wslPath: config.wslPath, maskWindowsDrive: effectiveMaskWindowsDrive(config) })
      : undefined;
    this.processFacts = new Map();
    this.sessionRuntimes = sessionRuntimes;
    this.sessionRuntimeOwner = randomUUID();
    this.sessionScopeProbe = (argv) => runCapture(argv);
    this.writableRootsProbe = (argv) => runCapture(argv);
    this.socketIsolationProbe = (argv) => runCapture(argv);
    this.denyReadsProbe = (argv) => runCapture(argv);
    this.allowDevicesProbe = (argv) => runCapture(argv);
    // The preset realm this row lives in is the PROCESS's, not the session's:
    // upstream disposes it only when the preset definition is unregistered, so
    // this disposer is the process-level backstop. The session's end is the
    // harness's own `agent/disposed`, which the watch wires to a release.
    this.sessionEndWatch = new SessionEndWatch(this, ctx);
    ctx.effect(() => () => this.disposeSessionRuntimes().catch(() => {}), "wsl session runtimes");
  }

  /**
   * The mode this executor confines with, or `undefined` when it does not
   * confine at all. `dsh-tool-bash` reads exactly this to decide whether to
   * advertise the escalation field, so it must disappear together with the
   * enforcement — never claim a boundary that is not applied.
   *
   * @returns the deployment default mode, or `undefined` when unconfined.
   */
  get sandboxMode(): SandboxMode | undefined {
    return this.mode;
  }

  /**
   * One cache key per distro; the pinned distro matches case-insensitively and
   * keeps its configured spelling.
   *
   * @param distro - the distro name to key.
   * @returns the cache key.
   */
  private cacheKeyFor(distro: string): string {
    return this.resolvedDistro.length > 0 && distro.toLowerCase() === this.resolvedDistro.toLowerCase()
      ? this.resolvedDistro
      : distro;
  }

  /**
   * The distro used when no path supplies evidence: the pinned name, WSL's
   * default, or the default for the automatic modes.
   *
   * @returns the distro name.
   */
  async distro(): Promise<string> {
    const config = this.wslConfig;
    if (this.resolvedDistro.length === 0) this.resolvedDistro = await defaultDistro({ wslPath: config.wslPath });
    return this.resolvedDistro;
  }

  /**
   * The distro one command belongs to: an explicit pin wins; otherwise the
   * request workdir, then the configured `cwd`, may name a distro; both
   * absent falls back to WSL's default.
   *
   * @param workdir - the request's workdir, in any coordinate system.
   * @param cwd - the configured default workdir, when the caller has it.
   * @returns the distro name.
   */
  async distroFor(workdir?: string, cwd?: string): Promise<string> {
    const config = this.wslConfig;
    return resolveOperationDistro(config.distro, [workdir, cwd ?? configuredCwd(this.config)], () => this.distro());
  }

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
  async distroForRequest(workdir: string | undefined, policy: { workspaceRoot: string } | undefined, cwd?: string): Promise<string> {
    const config = this.wslConfig;
    return resolveOperationDistro(
      config.distro,
      [policy?.workspaceRoot, workdir, cwd ?? configuredCwd(this.config)],
      () => this.distro(),
    );
  }

  /**
   * The shell name for the default/pinned distro, as the shell tool presents
   * it.
   *
   * @returns the basename of the shell; `shell` while the probe fails, and
   *   `bash` for an implausible basename.
   */
  async shellName(): Promise<string> {
    // Consumed by the shell tool after upstream change A: it names and describes
    // itself from the executor, so a zsh distro is never presented as bash. The
    // naming path must not crash on a failed probe — "shell" is the honest
    // neutral — while an implausible basename keeps the bash fallback below.
    const shell = await this.shell().catch(() => undefined);
    if (shell === undefined) return "shell";
    const base = String(shell ?? "").split("/").pop() ?? "";
    const name = base.replace(/\.exe$/i, "").replace(/^[-.]+/, "");
    return /^[a-z0-9_+-]+$/i.test(name) ? name : "bash";
  }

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
  async shellFor(distro: string): Promise<string> {
    const config = this.wslConfig;
    if (config.shell.length > 0) return config.shell;
    const key = this.cacheKeyFor(distro);
    const cached = this.resolvedShells.get(key);
    if (cached !== undefined) return cached;
    const resolved = await defaultShell(key, { wslPath: config.wslPath });
    if (resolved !== undefined) this.resolvedShells.set(key, resolved);
    if (resolved === undefined) throw unusableShell(key);
    return resolved;
  }

  /**
   * The shell for the default/pinned distro: the configured one, else the
   * login shell through the shared per-distro cache.
   *
   * @returns an absolute path to the shell inside the distro.
   * @throws {Error} when neither the config nor the distro names a usable
   *   shell — the failure is not cached, so the next call re-probes.
   */
  async shell(): Promise<string> {
    const config = this.wslConfig;
    if (config.shell.length > 0) return config.shell;
    return this.shellFor(await this.distro());
  }

  /**
   * Windows directory the `wsl.exe` process is started from.
   *
   * @returns the host directory to spawn in.
   */
  hostCwd(): string {
    const config = this.wslConfig;
    return config.hostCwd.get() ?? process.env.SystemRoot ?? process.cwd();
  }

  /**
   * The shared resident agent serving this executor's distro.
   *
   * @param distro - the resolved distro name.
   * @returns the shared agent.
   */
  executionAgent(distro: string): WslAgent {
    return sharedAgent(distro, this.wslConfig.wslPath);
  }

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
  sessionRuntimeFor(
    policy: { mode: string, workspaceRoot: string, sessionId?: string } | undefined,
    resolved: WslExecSpec,
    distro: string,
    writableRoots: readonly string[] = [],
    socketMasks: readonly string[] = [],
    maskInterop = false,
    denyMasks: DenyMasks = EMPTY_DENY_MASKS,
    unshareNet = false,
    allowDevices: readonly AllowedDeviceName[] = [],
  ): SessionRuntimeEntry | undefined {
    const config = this.wslConfig;
    if (!config.sessionSandbox) return undefined;
    const mode = policy?.mode ?? "danger-full-access";
    const workspaceRoot = policy?.workspaceRoot ?? (configuredCwd(this.config) || resolved.workdir);
    const sessionId = policy?.sessionId || resolved.dshEnv?.DSH_SESSION_ID || this.sessionRuntimeOwner;
    const key = SessionRuntimes.key({ sessionId, wslPath: config.wslPath, distro, workspaceRoot, mode, maskWindowsDrive: effectiveMaskWindowsDrive(config), writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices });
    const held = this.runtimeBook.sessionRuntimeEntries.get(key);
    if (held !== undefined) {
      // A session end tears its runtimes down through every holder. One that
      // reached this runtime without this executor must not leave it handing
      // out a closed agent: the stale reference goes, and a resumed session
      // gets a fresh runtime below.
      if (this.sessionRuntimes.holds(held)) return held;
      this.runtimeBook.sessionRuntimeEntries.delete(key);
    }
    const entry = this.sessionRuntimes.acquire({
      sessionId,
      distro,
      wslPath: config.wslPath,
      workspaceRoot,
      mode,
      maskWindowsDrive: effectiveMaskWindowsDrive(config),
      writableRoots,
      socketMasks,
      maskInterop,
      denyMasks,
      unshareNet,
      allowDevices,
    });
    this.runtimeBook.sessionRuntimeEntries.set(key, entry);
    this.sessionEndWatch.ensureSweep();
    return entry;
  }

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
  async ensureSessionRuntimeUsable(distro: string): Promise<void> {
    if (this.runtimeBook.sessionRuntimePreflight.has(distro)) return;
    const config = this.wslConfig;
    const problem = await probeSessionRuntime({ wslPath: config.wslPath, distro, run: this.sessionScopeProbe });
    if (problem !== null) throw new Error(problem);
    await ensureNativeSessionAgent({ wslPath: config.wslPath, distro, setNative: setSessionNativeAgent });
    this.runtimeBook.sessionRuntimePreflight.add(distro);
  }

  /**
   * Whether this executor should use the session runtime for one distro, with
   * the `auto` downgrade and its bounded re-probe. `true` keeps the refusing
   * behavior; `false` stays off.
   *
   * @param distro - the resolved distro.
   * @returns whether to acquire the per-session scope.
   */
  async wantsSessionRuntime(distro: string): Promise<boolean> {
    const config = this.wslConfig;
    return sessionRuntimeWanted(config.sessionSandbox, distro, () => this.ensureSessionRuntimeUsable(distro), this.runtimeBook.autoSessionScope);
  }

  /**
   * Release every runtime this executor holds, stopping each scope. Called
   * when the row goes away (the preset is unregistered, the app shuts down) —
   * the sessions ended long before, each through {@link sessionEndWatch};
   * public so tests and shutdown paths can await it.
   *
   * @returns resolved once every runtime is torn down.
   */
  async disposeSessionRuntimes(): Promise<void> {
    this.sessionEndWatch.dispose();
    const entries = [...this.runtimeBook.sessionRuntimeEntries.values()];
    this.runtimeBook.sessionRuntimeEntries.clear();
    for (const entry of entries) await this.sessionRuntimes.release(entry.key);
  }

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
  distroArgv(spec: ShellExecSpec, shell: string): string[] {
    const config = this.wslConfig;
    return [shell, ...shellArgs(shell, config.loginShell), spec.command];
  }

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
  // @ts-expect-error — LocalBashExecutor declares protected argv(spec) in 0.4.1-alpha.1; WslShellExecutor overrides execute() directly and keeps this 4-arg helper for internal and test callers.
  argv(spec: ShellExecSpec, distro: string, shell: string, inner?: string[]): string[] {
    const config = this.wslConfig;
    const distroArgs = distro.length > 0 ? ["-d", distro] : [];
    return [
      config.wslPath,
      ...distroArgs,
      "--cd",
      toLinuxPath(spec.workdir),
      // `--exec` is essential, not decoration. Without it wsl.exe hands the
      // command line to the distro's DEFAULT SHELL, which expands it once before
      // our own shell ever sees it: `x=1; echo "$x"` arrives as `x=1; echo ""`,
      // `$?` becomes the outer shell's status, and `$(...)`, `${...}`, `$1` and
      // backticks are eaten the same way. With `--exec` the argv is passed
      // straight through, so the command string reaches the shell verbatim.
      //
      // Note the shell is named explicitly here even though `--exec` plus the
      // distro's default shell would look equivalent: without `--exec` we get the
      // double parse above, so the shell has to be resolved by us instead.
      "--exec",
      ...(inner ?? this.distroArgv(spec, shell)),
    ];
  }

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
  spawnSpec(spec: ShellExecSpec, argv: readonly string[], signal?: AbortSignal): SubprocessSpawnSpec {
    const config = this.wslConfig;
    const base = inheritedSpawnSpec.call(this, spec, argv, signal);
    // WSL imports only the names listed in WSLENV. The managed DSH_* facts are
    // included by prefix so every contributed variable rides along. PATH is
    // deliberately never listed: putting it here would replace the distro's
    // PATH with the Windows one instead of appending the interop entries WSL
    // adds on its own.
    const baseEnv = base.env ?? {};
    const declared = new Set(Object.keys(baseEnv));
    const forward = new Set([...SAFE_FORWARD, ...config.forwardEnv].filter((name) => ENV_NAME_PATTERN.test(name)));
    // `forwardEnv` names the spec did not declare take their values from the
    // host `process.env`, exactly as they do on the resident path. Putting
    // them in `env` (explicit strings survive the subprocess scrub) and
    // naming them in `WSLENV` on unconfined launches lets WSL import them
    // into the distro; a spec-declared value always wins.
    const hostForward: Record<string, string> = {};
    for (const name of config.forwardEnv) {
      if (!ENV_NAME_PATTERN.test(name) || declared.has(name)) continue;
      const value = process.env[name];
      if (typeof value === "string" && !value.includes("\0")) hostForward[name] = value;
    }
    const mergedBase: NodeJS.ProcessEnv = { ...baseEnv, ...hostForward };
    const forwarded = [
      ...Object.keys(baseEnv).filter(
        (name) => ENV_NAME_PATTERN.test(name) && (forward.has(name) || name.startsWith(DSH_ENV_PREFIX)),
      ),
      ...Object.keys(hostForward),
    ];
    // A per-command confinement runs `bwrap` as the distro's first program.
    // WSLENV would import the forwarded variables into the environment
    // `wsl.exe` builds BEFORE bwrap — outside the namespace, where a
    // forwarded `PATH` or `LD_PRELOAD` names the program that builds the
    // sandbox (#148). The resident path (`executeViaAgent`) already hands the
    // same variables to bwrap's own `--setenv`; the one-shot path does the
    // same here, in the same order: the spec's declared values, then the
    // configured `forwardEnv` names from the host environment, the
    // `PATH_TRANSLATED` facts translated in place of WSLENV's `/p` flag.
    // Nothing is imported through WSLENV on a confined launch any more.
    const confined = confinedLaunchCommand(argv);
    const env: NodeJS.ProcessEnv = {
      ...mergedBase,
      // wsl.exe writes its own diagnostics as UTF-16LE unless this is set, and a
      // UTF-16 message read as UTF-8 is mojibake — including the `WSL_E_*` codes
      // that say why a command could not start. The distro-missing check below
      // reads those codes, so the encoding has to be pinned here.
      WSL_UTF8: "1",
      // Always named, empty when nothing is forwarded: an inherited host
      // WSLENV would import its secrets into the distro otherwise. On a
      // confined launch it stays empty: variables ride bwrap's `--setenv`.
      WSLENV: confined === undefined
        ? forwarded.map((name) => (PATH_TRANSLATED.has(name) ? `${name}/p` : name)).join(":")
        : "",
    };
    if (confined === undefined) return { ...base, cwd: this.hostCwd(), env };
    const commandEnv: Record<string, string> = {};
    for (const name of forwarded) {
      const value = mergedBase[name];
      if (typeof value === "string") commandEnv[name] = value;
    }
    for (const name of PATH_TRANSLATED) {
      const value = commandEnv[name];
      if (typeof value === "string") {
        const mounted = windowsToLinuxMount(value);
        if (mounted !== undefined) commandEnv[name] = mounted;
      }
    }
    return {
      ...base,
      argv: [...argv.slice(0, argv.length - confined.length), ...withBwrapSetenv(confined, commandEnv)],
      cwd: this.hostCwd(),
      env,
    };
  }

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
  resolve(request: ShellExecRequest): WslExecSpec {
    const config = this.wslConfig;
    const spec = super.resolve(request);
    const sandboxPolicy = this.sandbox === undefined ? undefined : (request?.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve());
    const workdir = typeof request?.workdir === "string" ? request.workdir : undefined;
    const needsHome =
      configuredCwd(config).length === 0 && (workdir === undefined || isRelativeWorldPath(workdir));
    if (!needsHome && sandboxPolicy === undefined) return spec;
    return {
      ...spec,
      ...(needsHome ? { workdir: "", relativeWorkdir: workdir } : {}),
      ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    };
  }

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
  async withDefaultWorkdir(spec: WslExecSpec): Promise<WslExecSpec> {
    const tail = typeof spec?.relativeWorkdir === "string" ? spec.relativeWorkdir : undefined;
    if (String(spec?.workdir ?? "").trim().length > 0 && tail === undefined) return spec;
    const distro = await this.distroForRequest(spec.workdir, spec.sandboxPolicy, configuredCwd(this.config));
    const home = await distroHome(this, distro);
    if (tail === undefined || tail.length === 0) return { ...spec, workdir: home };
    return { ...spec, workdir: toLinuxPath(tail, { cwd: home }) };
  }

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
  static decorateResult<H extends { result(): Promise<unknown> }>(ex: H, map: (result: Awaited<ReturnType<H["result"]>>) => Awaited<ReturnType<H["result"]>>, mapError: (error: unknown) => Awaited<ReturnType<H["result"]>> | Promise<Awaited<ReturnType<H["result"]>>>): H {
    type R = Awaited<ReturnType<H["result"]>>;
    const handle = ex as { result: () => Promise<R> };
    const base = handle.result.bind(handle);
    let decorated: Promise<R> | undefined;
    handle.result = () => {
      decorated ??= base().then(map, mapError);
      return decorated;
    };
    return ex;
  }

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
  onProcessDone(proc: ShellExecution, stderr: string, providerRejected: boolean, providerError?: unknown): void {
    const facts = this.processFacts.get(proc);
    if (facts !== undefined) {
      this.processFacts.delete(proc);
      // A provider rejection exposes no public failure stage; attribute it to
      // the confinement runner only when the error independently names argv[0].
      const runnerFailed = providerRejected
        ? isRunnerSpawnFailure(providerError, facts.runnerProgram, facts.workdir)
        : classifyRunnerFailure(proc.exitCode, stderr, facts.runnerFailureRules) !== undefined;
      proc.sandbox = {
        mode: facts.mode,
        denied: !runnerFailed && matchesSignature(proc.exitCode, stderr, facts.denialSignatures),
        enforcement: facts.enforcement,
        ...(facts.windowsDrive ? { windowsDrive: facts.windowsDrive } : {}),
        sessionScope: facts.sessionScope,
        ...(runnerFailed ? { runnerFailed } : {}),
      } as typeof proc.sandbox;
    }
    super.onProcessDone(proc, stderr, providerRejected, providerError);
  }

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
  throwIfDistroUnavailable(result: { exitCode?: number | null, stdout?: { text?: string }, stderr?: { text?: string } } | undefined, distro: string): void {
    if (result?.exitCode === 0) return;
    const code = wslErrorCode(result?.stdout?.text, result?.stderr?.text);
    if (code === undefined) return;
    throw new Error(t("distroUnavailable", { code, distro }));
  }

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
  throwIfWorkdirMissing(result: { exitCode?: number | null, stdout?: { text?: string }, stderr?: { text?: string } } | undefined, workdir: string): void {
    // The same conversion `argv()` and the agent frame apply: the relay names
    // the directory exactly as the launch spelled it.
    const missing = workdirFailure(result?.stdout?.text, result?.stderr?.text, toLinuxPath(workdir));
    if (missing === undefined) return;
    throw new Error(t("workdirMissing", { missing }));
  }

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
  async writableRootsFor(distro: string, policy: SandboxExecutionPolicy | undefined, signal?: AbortSignal): Promise<string[]> {
    const config = this.wslConfig;
    if (!config.sandbox || policy === undefined || policy.mode !== "workspace-write") return [];
    const configured = writableRootsForDistro({ configured: config.writableRoots, configuredByDistro: config.writableRootsByDistro }, distro);
    if (configured.length === 0 && (policy.additionalWritableRoots?.length ?? 0) === 0) return [];
    // Only a `~` entry needs the distro home. Policy entries are absolute
    // execution-world paths, and absolute row entries need no probe — which
    // keeps a policy-only grant (the composition tests' case) from spawning
    // `wsl.exe` on a machine that has none.
    const needsHome = configured.some((root) => root === "~" || root.startsWith("~/"));
    const home = needsHome ? await distroHome(this, distro) : "";
    return effectiveWritableRoots({
      configured: config.writableRoots,
      configuredByDistro: config.writableRootsByDistro,
      policy,
      distro,
      home,
      wslPath: config.wslPath,
      remoteWorkspaceStore: config.remoteWorkspaceStore,
      resolveHostDistro: (host) => resolveExecHostDistro(this.ctx, host),
      signal,
      run: this.writableRootsProbe,
    });
  }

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
  async socketMasksFor(distro: string, mode: SandboxMode | undefined, signal?: AbortSignal): Promise<string[]> {
    const config = this.wslConfig;
    if (!config.sandbox || mode === undefined || mode === "danger-full-access" || config.socketIsolation === "off") return [];
    try {
      return await resolveSocketMasks({
        mode: config.socketIsolation,
        wslPath: config.wslPath,
        distro,
        run: this.socketIsolationProbe,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (error instanceof SocketIsolationError) throw new SandboxUnavailableError(mode, error.message);
      throw error;
    }
  }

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
  async denyMasksFor(distro: string, mode: SandboxMode | undefined, workspaceRoot: string | undefined, writableRoots?: readonly string[], signal?: AbortSignal): Promise<DenyMasks> {
    const config = this.wslConfig;
    return effectiveDenyMasks({
      entries: config.denyReads,
      sandbox: config.sandbox,
      mode,
      distro,
      workspaceRoot,
      writableRoots,
      wslPath: config.wslPath,
      run: this.denyReadsProbe,
      onSkipped: (skipped) => {
        const detail = skipped.map((entry) => `${entry.entry} (${entry.reason})`).join(", ");
        this.ctx.logger?.debug?.(`denyReads skipped entries for ${distro}: ${detail}`);
      },
      signal,
    });
  }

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
  async allowDevicesFor(distro: string, mode: SandboxMode | undefined, signal?: AbortSignal): Promise<AllowedDeviceName[]> {
    const config = this.wslConfig;
    if (!config.sandbox || mode === undefined || mode === "danger-full-access") return [];
    const resolution = await resolveAllowedDevices({
      devices: config.allowDevices,
      wslPath: config.wslPath,
      distro,
      run: this.allowDevicesProbe,
      signal,
      onDiagnostic: (message) => this.ctx.logger?.warn?.(message),
    });
    return [...resolution.granted];
  }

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
  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    spec.signal?.throwIfAborted();
    const config = this.wslConfig;
    const resolved = await this.withDefaultWorkdir(spec);
    const distro = await this.distroForRequest(resolved.workdir, resolved.sandboxPolicy, configuredCwd(config));
    const shell = await this.shellFor(distro);
    this.throwIfWorkdirInAnotherDistro(resolved.workdir, distro);
    this.throwIfPolicyWorkspaceInAnotherDistro(resolved.sandboxPolicy, distro);
    const writableRoots = await this.writableRootsFor(distro, resolved.sandboxPolicy, resolved.signal);
    const socketMasks = await this.socketMasksFor(distro, resolved.sandboxPolicy?.mode, resolved.signal);
    // The interop mask follows the probe: strict lists `/run/WSL` only when
    // the distro has it, so bwrap never fails a start on a missing mount point.
    const maskInterop = masksInterop(socketMasks);
    const denyMasks = await this.denyMasksFor(distro, resolved.sandboxPolicy?.mode, resolved.sandboxPolicy?.workspaceRoot, writableRoots, resolved.signal);
    const allowDevices = await this.allowDevicesFor(distro, resolved.sandboxPolicy?.mode, resolved.signal);
    const unshareNet = config.sandbox
      && config.networkIsolation === "none"
      && resolved.sandboxPolicy !== undefined
      && resolved.sandboxPolicy.mode !== "danger-full-access";
    resolved.signal?.throwIfAborted();
    if (config.agent) {
      try {
        return await this.executeViaAgent(resolved, distro, shell, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices);
      } catch (error) {
        // Caller cancellation during preparation rejects with the caller's
        // reason and never falls back to a one-shot launch.
        if (resolved.signal?.aborted === true) resolved.signal.throwIfAborted();
        // Only an out-of-service agent that never took the command falls
        // back; anything else (a cwd refusal, a sandbox refusal, a command
        // whose state is unknown) is the command's own verdict.
        // An explicit `sessionSandbox: true` must never silently drop the
        // required session scope for an unscoped one-shot run.
        if (!isFallbackCue(error) || config.sessionSandbox === true) throw error;
      }
    }
    return this.executeOneShot(resolved, distro, shell, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices);
  }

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
  throwIfWorkdirInAnotherDistro(workdir: string, distro: string): void {
    if (!isAnotherDistrosUnc(workdir, distro)) return;
    throw new Error(t("workdirAnotherDistro", { workdir, distro }));
  }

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
  throwIfPolicyWorkspaceInAnotherDistro(policy: { workspaceRoot: string } | undefined, distro: string): void {
    if (policy === undefined || !isAnotherDistrosUnc(policy.workspaceRoot, distro)) return;
    throw new Error(t("policyWorkspaceAnotherDistro", { workspace: policy.workspaceRoot, distro }));
  }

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
  async executeViaAgent(resolved: WslExecSpec, distro: string, shell: string, writableRoots: readonly string[] = [], socketMasks: readonly string[] = [], maskInterop = false, denyMasks: DenyMasks = EMPTY_DENY_MASKS, unshareNet = false, allowDevices: readonly AllowedDeviceName[] = []): Promise<ShellExecution> {
    const config = this.wslConfig;
    const policy = resolved.sandboxPolicy;
    // `sandbox: false` disables bwrap on both paths even when a retained
    // `sandboxPolicy` still rides on the spec. With `sessionSandbox` on, an
    // unconfined command uses a `danger-full-access` session runtime (the
    // systemd scope without bwrap mounts), never a bwrap-confined one.
    const sandboxEnabled = config.sandbox !== false && this.sandbox !== undefined;
    const confined = sandboxEnabled && policy !== undefined && policy.mode !== "danger-full-access"
      ? await (this.sandbox as InstanceType<typeof WslSandbox>).confine(this.distroArgv(resolved, shell), { ...policy, mode: policy.mode }, { distro, signal: resolved.signal, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices })
      : undefined;
    const mode = policy?.mode;
    const useScope = await this.wantsSessionRuntime(distro);
    const runtime = useScope ? this.sessionRuntimeFor(sandboxEnabled ? policy : undefined, resolved, distro, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices) : undefined;
    const agent = runtime !== undefined ? runtime.agent : await this.executionAgent(distro);
    resolved.signal?.throwIfAborted();
    // A session runtime's own bwrap profile applies the mounts, so the
    // command must NOT be wrapped a second time: the per-command probe still
    // runs (it is the bwrap availability check and the denial facts), but its
    // argv is discarded.
    const argv = runtime !== undefined
      ? this.distroArgv(resolved, shell)
      : confined !== undefined ? confined.argv : this.distroArgv(resolved, shell);
    // Align resident-path env with the one-shot path: forward configured
    // `forwardEnv` entries from the host environment, merge per-request `env`
    // and managed `dshEnv` (`DSH_HOME`, `DSH_SESSION_ID`, `DSH_WSL_*` facts —
    // which win over `env`), and translate `PATH_TRANSLATED` Windows paths into
    // `/mnt/<drive>/...` just as `WSLENV`'s `/p` flag does.
    const rawEnv: Record<string, string | undefined> = {};
    for (const name of config.forwardEnv) {
      if (!ENV_NAME_PATTERN.test(name)) continue;
      const value = process.env[name];
      if (typeof value === "string" && !value.includes("\0")) rawEnv[name] = value;
    }
    // The one-shot path's `wsl.exe` carries the upstream executor's
    // deterministic-output defaults over anything it inherited from this
    // process, and lists their names in `WSLENV`, so the distro command always
    // runs with `NO_COLOR=1`, `TERM=dumb` and `cat` pagers. The resident has no
    // environment of its own to inherit them from (its Windows env is
    // pinned), so they are laid over the forwarded values in the same order:
    // forwarded host values, then the defaults, then the call's own `env` and
    // the managed `DSH_*` facts last — the one-shot precedence exactly.
    Object.assign(rawEnv, ENV_OVERRIDES, resolved.env, resolved.dshEnv);
    // The one-shot path's WSLENV admits only the safe list, the configured
    // `forwardEnv` and the managed `DSH_*` names into the distro; the
    // resident forwards exactly those too, so the two paths hand a command
    // the same environment. A non-string value (an `undefined` a caller left
    // on the spec), an invalid name or a NUL-bearing value is dropped rather
    // than sent, where the agent would refuse the whole request.
    const forwardSet = new Set([...SAFE_FORWARD, ...config.forwardEnv]);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(rawEnv)) {
      if (typeof value !== "string" || !ENV_NAME_PATTERN.test(name) || value.includes("\0")) continue;
      if (!forwardSet.has(name) && !name.startsWith(DSH_ENV_PREFIX)) continue;
      env[name] = value;
    }
    for (const name of PATH_TRANSLATED) {
      const value = env[name];
      if (value !== undefined) {
        const mounted = windowsToLinuxMount(value);
        if (mounted !== undefined) env[name] = mounted;
      }
    }
    // A per-command confinement runs `bwrap` as argv[0]. The agent's `env --`
    // prefix would then run OUTSIDE the namespace, where a forwarded `PATH`
    // or `LD_PRELOAD` names the program that builds the sandbox. The
    // assignments become bwrap's own `--setenv` (applied inside, after the
    // mounts), and no env prefix is sent. A session runtime's profile wraps
    // the RESIDENT, so its commands keep the plain prefix.
    const sandboxedArgv = confined !== undefined && runtime === undefined ? withBwrapSetenv(argv, env) : argv;
    // One active-handle slot shared by every member of the returned handle
    // (`done`, `status`, `exitCode`, `signal`, `observed`, `sandbox`, `kill`,
    // `result`). `fallbackPromise` is the single shared fallback start, so
    // fallback runs at most once no matter how many surfaces observe it.
    const state: {
      fallbackHandle?: ShellExecution;
      fallbackPromise?: Promise<ShellExecution>;
      killRequested: boolean;
      settled: boolean;
      status: ShellExecution["status"];
    } = { killRequested: false, settled: false, status: "running" };
    const allowFallback = !(config.sessionSandbox === true && useScope);
    const shouldFallback = (error: unknown): boolean =>
      allowFallback && (error instanceof SpawnError || isFallbackCue(error));
    /**
     * Start (or join) the one-shot retry. Started eagerly from `onSettled`
     * when the agent fails with a fallback cue, so a background consumer that
     * only awaits `done` or polls `observed`/`status` gets the fallback run.
     */
    const startFallback = (): Promise<ShellExecution> => {
      if (state.fallbackPromise !== undefined) return state.fallbackPromise;
      state.fallbackPromise = this.executeOneShot(resolved, distro, shell, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices).then((fallback) => {
        state.fallbackHandle = fallback;
        // A kill() issued before or while the fallback was spawning also
        // kills the fallback once it exists.
        if (state.killRequested) fallback.kill();
        return fallback;
      });
      // A background consumer may never call result(): keep the shared
      // promise from becoming an unhandled rejection; result() awaits it.
      state.fallbackPromise.catch(() => {});
      return state.fallbackPromise;
    };
    const execution = agentExecutionHandle({
      agent,
      // The one-shot path converts the spec's workdir into the distro's
      // coordinate system inside argv(); the agent carries the cwd as a frame
      // field, so the SAME conversion happens here — a raw UNC must never
      // reach `chdir` (that is the bug this line fixes).
      cwd: toLinuxPath(resolved.workdir),
      argv: sandboxedArgv,
      env: confined !== undefined && runtime === undefined ? undefined : Object.keys(env).length > 0 ? env : undefined,
      timeoutMs: resolved.timeoutMs,
      onExpiry: resolved.onExpiry === "none" ? "none" : "kill",
      ...(resolved.stdin === undefined ? {} : { stdin: Buffer.from(resolved.stdin, "utf8") }),
      // The agent enforces ONE per-stream capture budget on its EXEC frame;
      // pass the resolved per-call `stdoutMaxBytes` (what `executeOneShot`
      // gives its stdout collector), defaulting to the configured cap only
      // when unset. `maxSpillBytes` stays one-shot-only by design.
      maxOutputBytes: resolved.stdoutMaxBytes ?? config.maxOutputBytes.get(),
      signal: resolved.signal,
      onStarted: confined !== undefined
        ? (proc) => {
            // The untyped guard cannot narrow the captured profile inside the
            // callback, so the confined shape is asserted once here.
            const profile = confined as ConfinedProfile;
            this.processFacts.set(proc as ShellExecution, {
              mode,
              enforcement: profile.enforcement,
              denialSignatures: profile.denialSignatures,
              runnerFailureRules: profile.runnerFailureRules,
              runnerProgram: profile.argv[0] ?? "",
              workdir: resolved.workdir,
              windowsDrive: profile.windowsDrive,
              sessionScope: useScope ? "session" : "per-command",
            });
          }
        : undefined,
      // Upstream's own handle calls `onProcessDone` as it settles; without
      // this the stamp `onStarted` left would never be applied to the handle
      // and never be released. A command falling back to one-shot never ran
      // through the agent, so its agent stamp is deleted instead and the
      // one-shot handle stamps and settles its own facts.
      onSettled: (proc, error) => {
        if (shouldFallback(error)) {
          this.processFacts.delete(proc as unknown as ShellExecution);
          startFallback();
          return;
        }
        this.onProcessDone(proc as unknown as ShellExecution, proc.observed.stderr.readFrom(0).text, error !== undefined, error);
      },
    });
    const mapAgentResult = (result: AgentSettledResult): ShellSettledResult => {
      this.throwIfDistroUnavailable(result, distro);
      this.throwIfWorkdirMissing(result, resolved.workdir);
      if (!sandboxEnabled) return result as unknown as ShellSettledResult;
      if (confined === undefined) {
        return ({ ...result, sandbox: { mode, denied: false, sessionScope: useScope ? "session" : "per-command" } }) as unknown as ShellSettledResult;
      }
      const { enforcement, denialSignatures, runnerFailureRules, windowsDrive } = confined;
      const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, runnerFailureRules);
      if (runnerFailure !== undefined) {
        // This path computes `mode` as `policy?.mode`, which the seam spells as
        // the wider union: a runner failure is only ever thrown under a
        // confinement, and there the mode is one of the two confined ones.
        throw new SandboxUnavailableError(mode as ConfinedSandboxMode, withBwrapHint(runnerFailure.detail, distro));
      }
      return ({
        ...result,
        sandbox: {
          mode,
          denied: matchesSignature(result.exitCode, result.stderr.text, denialSignatures),
          enforcement,
          windowsDrive,
          sessionScope: useScope ? "session" : "per-command",
        },
      }) as unknown as ShellSettledResult;
    };
    const activeHandle = (): ExecutionHandleView => state.fallbackHandle ?? execution;
    // `done` settles once the whole execution (including a started fallback)
    // has settled, and never rejects — the seam's background contract.
    const done: Promise<void> = (async () => {
      await execution.done;
      if (state.fallbackPromise !== undefined) {
        try {
          const fallback = await state.fallbackPromise;
          await fallback.done;
        } catch {
          // A fallback that failed to start surfaces through result(); done
          // still resolves as killed per the shell seam contract.
        }
      }
      state.settled = true;
      state.status = state.killRequested ? "killed" : activeHandle().status;
    })();
    let resultPromise: Promise<ShellSettledResult> | undefined;
    const decorated: ShellExecution = {
      get status() { return state.status; },
      get exitCode() { return activeHandle().exitCode; },
      get signal() { return activeHandle().signal as ShellExecution["signal"]; },
      get observed() { return activeHandle().observed; },
      get sandbox() { return activeHandle().sandbox; },
      done,
      readOutput() { return activeHandle().readOutput(); },
      kill() {
        if (state.settled || state.killRequested) return false;
        state.killRequested = true;
        state.status = "killed";
        execution.kill();
        if (state.fallbackHandle !== undefined) state.fallbackHandle.kill();
        return true;
      },
      result() {
        resultPromise ??= (async (): Promise<ShellSettledResult> => {
          try {
            return mapAgentResult(await execution.result());
          } catch (error) {
            if (!shouldFallback(error)) throw error;
            // The resident refused the command before running it, or the
            // native agent reported a spawn failure whose workdir warning only
            // the one-shot path prints. A fallback error is NOT re-mapped
            // through `mapAgentResult` — `executeOneShot` already decorated
            // it with its own per-command confinement facts.
            const fallback = await startFallback();
            return fallback.result();
          }
        })();
        return resultPromise;
      },
    };
    return decorated;
  }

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
  async executeOneShot(resolved: WslExecSpec, distro: string, shell: string, writableRoots: readonly string[] = [], socketMasks: readonly string[] = [], maskInterop = false, denyMasks: DenyMasks = EMPTY_DENY_MASKS, unshareNet = false, allowDevices: readonly AllowedDeviceName[] = []): Promise<ShellExecution> {
    const config = this.wslConfig;
    const policy = resolved.sandboxPolicy;
    if (config.sandbox === false || this.sandbox === undefined || policy === undefined || policy.mode === "danger-full-access") {
      // `executeArgv` resolves to the execution handle, so it has to be awaited
      // before it can be decorated — the confined branch below does the same.
      // The sync thunk is the prepare form at runtime (`executeArgv` awaits any
      // function it is given); the type spells it as the async prepare it is
      // used as, which is why the thunk rides a type-level cast.
      const execution = await this.executeArgv(
        resolved,
        (() => this.argv(resolved, distro, shell)) as unknown as (signal: AbortSignal) => Promise<readonly string[]>,
      );
      return WslShellExecutor.decorateResult(
        execution,
        (result) => {
          this.throwIfDistroUnavailable(result, distro);
          this.throwIfWorkdirMissing(result, resolved.workdir);
          if (config.sandbox === false || this.sandbox === undefined || policy === undefined) return result;
          return ({ ...result, sandbox: { mode: policy.mode, denied: false, sessionScope: "per-command" } }) as typeof result;
        },
        (error) => {
          throw error;
        },
      );
    }
    // The confined prepare closes over this slot: the argv builder assigns it,
    // the fact-stamper and the settlement mapping read it. `executeArgv` runs
    // the builder before either callback can fire, so the reads always see the
    // assigned profile (or the run never happened). The mode is captured once
    // here: the guard above narrowed it, and property narrowings do not reach
    // closures.
    const mode: ConfinedSandboxMode = policy.mode;
    const confinement: { profile: ConfinedProfile | undefined } = { profile: undefined };
    const execution = await this.executeArgv(
      resolved,
      (signal) => this.prepareConfinedArgv(resolved, distro, shell, policy, mode, confinement, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices, signal),
      (process) => this.stampConfinedFacts(resolved, mode, confinement, process),
    );
    return WslShellExecutor.decorateResult(execution, (result) => {
      return this.settleConfinedOneShot(result, distro, resolved, mode, confinement.profile);
    }, (error) => {
      // An upstream abort remains cancellation even when it prevents spawn.
      if (resolved.signal?.aborted === true) resolved.signal.throwIfAborted();
      if (confinement.profile !== undefined && isRunnerSpawnFailure(error, confinement.profile.argv[0], resolved.workdir)) {
        throw new SandboxUnavailableError(mode, withBwrapHint(String(error), distro));
      }
      throw error;
    });
  }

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
  private async prepareConfinedArgv(resolved: WslExecSpec, distro: string, shell: string, policy: SandboxExecutionPolicy, mode: ConfinedSandboxMode, slot: { profile: ConfinedProfile | undefined }, writableRoots: readonly string[], socketMasks: readonly string[], maskInterop: boolean, denyMasks: DenyMasks, unshareNet: boolean, allowDevices: readonly AllowedDeviceName[], signal: AbortSignal): Promise<readonly string[]> {
    // Preparation is async, so it runs under executeArgv's deadline and
    // cancellation handling rather than before them. A distro without a
    // usable runner throws here, before anything is spawned. The outer
    // guard narrowed the sandbox in, but narrowings do not reach closures —
    // so the confined sandbox is asserted here, type-level only.
    const profile = await (this.sandbox as InstanceType<typeof WslSandbox>).confine(this.distroArgv(resolved, shell), { ...policy, mode }, { distro, signal, writableRoots, socketMasks, maskInterop, denyMasks, unshareNet, allowDevices });
    slot.profile = profile;
    signal.throwIfAborted();
    return this.argv(resolved, distro, shell, profile.argv);
  }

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
  private stampConfinedFacts(resolved: WslExecSpec, mode: ConfinedSandboxMode, slot: { profile: ConfinedProfile | undefined }, process: ShellExecution | unknown): void {
    // The builder has run before any process callback can fire; the confined
    // shape is asserted once here, type-level only.
    const profile = slot.profile as ConfinedProfile;
    this.processFacts.set(process as ShellExecution, {
      mode,
      enforcement: profile.enforcement,
      denialSignatures: profile.denialSignatures,
      runnerFailureRules: profile.runnerFailureRules,
      runnerProgram: profile.argv[0] ?? "",
      workdir: resolved.workdir,
      windowsDrive: profile.windowsDrive,
      sessionScope: "per-command",
    });
  }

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
  private settleConfinedOneShot(result: Awaited<ReturnType<ShellExecution["result"]>>, distro: string, resolved: WslExecSpec, mode: ConfinedSandboxMode, confined: ConfinedProfile | undefined): Awaited<ReturnType<ShellExecution["result"]>> {
    this.throwIfDistroUnavailable(result, distro);
    this.throwIfWorkdirMissing(result, resolved.workdir);
    if (confined === undefined) {
      return ({ ...result, sandbox: { mode, denied: false, sessionScope: "per-command" } }) as typeof result;
    }
    const { enforcement, denialSignatures, runnerFailureRules, windowsDrive } = confined;
    // Runner failure outranks denial because the command did not run at all.
    const runnerFailure = classifyRunnerFailure(result.exitCode, result.stderr.text, runnerFailureRules);
    if (runnerFailure !== undefined) throw new SandboxUnavailableError(mode, withBwrapHint(runnerFailure.detail, distro));
    return ({
      ...result,
      sandbox: {
        mode,
        denied: matchesSignature(result.exitCode, result.stderr.text, denialSignatures),
        enforcement,
        windowsDrive,
        sessionScope: "per-command",
      },
    }) as typeof result;
  }
}
