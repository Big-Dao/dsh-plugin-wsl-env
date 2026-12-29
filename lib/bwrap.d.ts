/**
 * The distro-side `bwrap` command line, shared by every confinement site.
 *
 * Two callers compose a confined command and they must agree on it exactly:
 * `lib/sandbox.js` wraps a *single* command (`confine()`, and the usability
 * probe), and `lib/agent-confined.js` wraps a *resident* whose whole lifetime
 * runs inside the profile — it hands the prefix to the transport, which inserts
 * it between `wsl.exe --exec` and the `sh <script>` pair.
 *
 * That split is why this module exists. The two sites used to assemble the argv
 * themselves, and only one of them prepended the program: the confined resident's
 * prefix began at `--ro-bind`, so `wsl.exe --exec` tried to run a `--ro-bind`
 * executable, the agent exited 1 during its handshake, and every confined
 * mutation failed with `FS_IO_ERROR: … agent exited during handshake`. The
 * verified probe could not see it because it inlined its own copy of the argv.
 *
 * This module imports nothing, so a bare checkout can assert the argv both sites
 * actually produce.
 *
 * This is a TypeScript source built to `lib/bwrap.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/bwrap
 */
/**
 * Paths to hide from the confined process: a directory becomes an empty
 * read-only tmpfs, a file is shadowed by the `/dev/null` bind. Structurally
 * the resolver's own `DenyMasks` table (`lib/deny-reads.js`), defined here
 * because this module imports nothing.
 */
export interface BwrapDenyMasks {
    readonly dirs: readonly string[];
    readonly files: readonly string[];
}
/**
 * The confined resident's private run directory, inside its profile a tmpfs
 * nothing else can see (see {@link BwrapProfileOptions.privateRunDir}). It
 * sits under `/tmp` on purpose: bwrap must create the mount point on the
 * host before mounting over it, and `/tmp` is the one directory every
 * profile that runs a resident binds writable — a mount point under a
 * read-only root fails the start (`Can't mkdir …: Read-only file system`).
 * The host-side directory stays empty; the resident's files live in the
 * tmpfs, which dies with the namespace.
 */
export declare const AGENT_PRIVATE_RUN_DIR = "/tmp/.dsh-wsl-agent";
/**
 * The `read-only` session runtime's private run directory. Under `--ro-bind /
 * /` bwrap cannot mkdir a new directory on `/tmp` (`Can't mkdir ...: Read-only
 * file system`), so mounting `--tmpfs /tmp/...` fails on a clean distro unless
 * a writable `/tmp` run happened to create it first. `/dev/shm` already exists
 * as a directory inside bwrap's OWN fresh `/dev` tmpfs (`--dev /dev`), so a
 * tmpfs mounted here needs no host directory, shadows no user files, and is
 * private to this runtime's namespace.
 */
export declare const AGENT_READONLY_PRIVATE_RUN_DIR = "/dev/shm/.dsh-wsl-agent";
/**
 * The fixed device passthrough allowlist. Entries are names, never paths: the
 * operator opts into one of these and the plugin maps it to the device nodes
 * it knows. `"gpu"` (the display/compute nodes `/dev/dxg` and `/dev/dri`) is
 * deliberately not enabled yet; only KVM is offered, default off.
 */
export declare const ALLOWED_DEVICE_NAMES: readonly ["kvm"];
/** One allowlisted device name accepted in `allowDevices`. */
export type AllowedDeviceName = (typeof ALLOWED_DEVICE_NAMES)[number];
/** Device nodes each allowlisted name passes through from the distro. */
export declare const ALLOWED_DEVICE_PATHS: Readonly<Record<AllowedDeviceName, readonly string[]>>;
/**
 * Expand validated allowlist names into the deduplicated device paths the
 * profile binds. Unknown names are refused rather than silently ignored: the
 * caller validates raw configuration first, and a name that slipped here must
 * never widen the profile.
 *
 * @param devices - allowlisted names, or undefined for none.
 * @returns physical device paths in first-seen order.
 */
export declare function allowDevicePaths(devices: readonly string[] | undefined): string[];
/** Profile options shared by the two confinement sites. */
export interface BwrapProfileOptions {
    /**
     * Mount a private tmpfs at this path for a RESIDENT's run directory (the
     * script snapshot its filesystem workers execute, their argv files, the
     * staging pointer) under `workspace-write`. Inert under `read-only` (see
     * {@link readOnlyPrivateRunDir}); unused under `danger-full-access`. The
     * caller forwards the same path to the script as `DSH_AGENT_RUN_DIR`.
     */
    privateRunDir?: string;
    /**
     * Mount a private tmpfs at this path under `read-only` for a session
     * resident's run directory. Must sit under a directory bwrap itself mounts
     * writable (such as `/dev/shm` inside its own `/dev` tmpfs), because the
     * read-only root cannot create mount points on `/tmp`.
     */
    readOnlyPrivateRunDir?: string;
    /**
     * Bind the shell agent's package directory into its private run dir before
     * `/mnt` is hidden, so the resident can start when its package lives on a
     * Windows drive.
     */
    agentScriptDir?: {
        source: string;
        destination: string;
    };
    /**
     * Shadow the Windows drives under `/mnt` with an empty tmpfs while keeping
     * WSL's generated `/mnt/wsl/resolv.conf` readable inside the profile.
     */
    maskWindowsDrive?: boolean;
    /**
     * Workspace-write binds the real `/tmp` read-write instead of mounting an
     * ephemeral tmpfs over it.
     */
    realTmp?: boolean;
    /**
     * Bind the real `/dev/shm` instead of a private tmpfs. Defaults to
     * {@link realTmp}: the file-write resident must land a granted temp-area
     * write where the plain reader sees it, while a per-command profile keeps
     * both temp areas private.
     */
    realShm?: boolean;
    /**
     * Create a PID namespace (`--unshare-pid`). Defaults to true: a COMMAND's
     * background descendants die with it, which is the per-command shape. A
     * session runtime sets this to false so a background dev server survives the
     * command that started it — the systemd scope's cgroup, not the namespace,
     * is then the cleanup boundary (ADR 0001).
     */
    pidNamespace?: boolean;
    /**
     * Extra Linux directories to bind read-write under `workspace-write` — the
     * toolchain caches and linked-worktree grants the operator configured. The
     * caller has already resolved, filtered and physically checked them
     * (`lib/writable-roots.js`); this module only turns them into mounts.
     * Inert under `read-only`: the mode grants no write outside `/`.
     */
    writableRoots?: readonly string[];
    /**
     * Existing socket paths to shadow with `/dev/null`: the user systemd
     * manager's sockets (`session-bus`) and, for `strict`, the system bus and
     * the container sockets the distro user can reach. The caller resolves and
     * filters the paths (`lib/socket-isolation.js`); binding a missing or
     * symlinked path fails in bwrap, so this module never invents one. A socket
     * already covered by a masked ancestor directory (`/mnt` or `/run/WSL`) is
     * skipped: that tmpfs already hides it and has no mount point to bind onto.
     */
    socketMasks?: readonly string[];
    /**
     * Shadow `/run/WSL` with an empty tmpfs: the WSL interop transport. `/init`
     * stays executable and the kernel keeps its binfmt handler, but the host
     * bridge socket is gone, so a PE executed inside the profile fails at
     * `connect`. The complete distro-wide closure is still `[interop]
     * enabled=false`; this is the command-profile narrowing.
     */
    maskInterop?: boolean;
    /**
     * Paths to hide from the confined process: each directory under an empty
     * read-only tmpfs, each file shadowed by the `/dev/null` bind. The
     * operator's `denyReads` entries, resolved by `lib/deny-reads.js` into
     * physical paths that exist; the resolver also drops nested entries, since
     * bwrap refuses a mount over another of its own mounts. A path already
     * covered by a masked ancestor directory (`/mnt`, `/run/WSL`, or an
     * enclosing denied directory) is skipped as well, because the ancestor is
     * an empty read-only tmpfs with no mount point to create below it. An
     * empty table adds no arguments.
     */
    denyMasks?: BwrapDenyMasks;
    /**
     * Create a fresh network namespace (`--unshare-net`), leaving only the
     * loopback interface inside the profile. Defaults to false (inherit host/WSL
     * networking). Does not sever Windows interop when `/mnt` or `/run/WSL`
     * remain reachable, so `enforcement` stays `partial`.
     */
    unshareNet?: boolean;
    /**
     * Existing physical paths inside `workspaceRoot` or a writable root to
     * re-bind read-only (`--ro-bind`) after the writable binds (for example,
     * read-only `.git` hooks or config files inside a writable workspace).
     * Inert under `read-only` because `/` is already bound read-only.
     */
    readonlySubpaths?: readonly string[];
    /**
     * Physical device nodes to pass through from the distro with `--dev-bind`
     * after `--dev /dev`. Entries are names from the fixed
     * {@link ALLOWED_DEVICE_NAMES} allowlist, default none. The caller must
     * already have verified inside the distro that every mapped path exists as
     * a non-symlink character device (`lib/allowed-devices.js` does): bwrap
     * refuses a missing bind source, and this module only expands the allowlist
     * into mounts. Opening a device node adds its kernel attack surface to the
     * confined process, which is why the profile keeps reporting `enforcement:
     * "partial"` and the feature is opt-in.
     */
    allowDevices?: readonly AllowedDeviceName[];
}
/**
 * Build the bwrap profile arguments for one file-effect policy, exactly as
 * upstream's `bwrapProfileArgs` does.
 *
 * `--ro-bind / /` makes the whole distro read-only, `--dev /dev` supplies the
 * `/dev/null` sink a shell needs, `--unshare-pid` keeps the sandbox's process
 * view its own, and `--proc /proc` gives it a matching `/proc`. Under
 * `workspace-write` the workspace is bound read-write, and the temp areas the
 * mode's write fence grants are made writable: `/tmp`, `/var/tmp` and `/dev/shm`
 * become ephemeral tmpfses, or the real directories under `realTmp` / `realShm`.
 *
 * `options.maskWindowsDrive` mounts an empty tmpfs over `/mnt` AFTER the
 * read-only root, shadowing the Windows drive: the drive's files disappear
 * from the command's view, which severs interop as a side effect — a Windows
 * executable on the drive can no longer be reached to launch, and the drive's
 * data cannot be read or exfiltrated. Only WSL's generated
 * `/mnt/wsl/resolv.conf` is re-bound read-only, because the default
 * `/etc/resolv.conf` symlink points at it and a bare tmpfs over `/mnt` made
 * every confined command lose DNS (#161); the rest of `/mnt` stays hidden. It
 * is a narrowing, not a closure: a
 * command may still WRITE an executable into the workspace and run it
 * (binfmt interop dispatches on file content, not location), so `enforcement`
 * stays `partial` — see `lib/sandbox.js`.
 *
 * `options.realTmp` changes what workspace-write does at `/tmp`. The default
 * (`--tmpfs /tmp`) gives the sandbox an ephemeral, empty temp area — the right
 * shape for a COMMAND: fresh per run, cannot touch the distro's real `/tmp`,
 * cannot be poisoned by a previous run. `realTmp: true` binds the REAL `/tmp`
 * read-write instead — the right shape for the FILE-WRITES resident: the
 * fence grants `/tmp` as a writable root, so a write the fence approved must
 * land where every reader (the plain agent, the user's own shell) reads — not
 * inside a private tmpfs that reads cannot see and that dies with the
 * resident. Read-only mode mounts no `/tmp` at all, so the option is inert
 * there.
 *
 * `options.realShm` does the same for `/dev/shm`, defaulting to `realTmp`: the
 * file-write resident's `/dev/shm` grant must land where the plain agent's
 * stat and reads see it. A per-command profile leaves it private.
 *
 * `options.writableRoots` adds the operator's toolchain grants after the
 * workspace bind. The caller owns their resolution, filtering and physical
 * check (`lib/writable-roots.js`); binding a raw configured string here would
 * let a model-written symlink redirect the grant, so this module never does
 * that itself.
 *
 * @param policy - the policy to express as bwrap mounts.
 * @param options - profile options.
 * @returns profile arguments, before the `--` separator and the command argv.
 */
export declare function bwrapProfileArgs(policy: {
    mode: string;
    workspaceRoot: string;
}, options?: BwrapProfileOptions): string[];
/**
 * The argv prefix that runs one command (or one resident) inside the profile.
 *
 * The prefix is a complete command from the distro's point of view: it names the
 * program (`bwrap`), the profile, and the `--` separator that ends bwrap's own
 * options. `workspaceRoot` must already be spelled as a Linux path inside the
 * distro; the callers own that translation.
 *
 * @param policy - the resolved policy: `mode`, plus the Linux `workspaceRoot`.
 * @param options - profile options, passed through to {@link bwrapProfileArgs}.
 * @returns argv to insert before the command, as the transport receives it.
 */
export declare function bwrapArgvPrefix(policy: {
    mode: string;
    workspaceRoot: string;
}, options?: BwrapProfileOptions): string[];
/**
 * Whether an argv prefix built by {@link bwrapArgvPrefix} confines a
 * resident with a private run directory — the transport then names that
 * directory for the script.
 *
 * @param argvPrefix - the transport's prefix (`bwrap … --`), possibly empty.
 * @returns the private run directory, or undefined.
 */
export declare function prefixPrivateRunDir(argvPrefix: readonly string[]): string | undefined;
/**
 * Move one confined command's environment into bwrap's own `--setenv`
 * options, before the `--` separator, so the variables are applied INSIDE
 * the namespace. The alternative — the agent's `env -- K=V … bwrap …` —
 * runs `env` on the plain distro, where a forwarded `PATH` or `LD_PRELOAD`
 * would name the program that builds the sandbox (#148). An invalid name or
 * a NUL-bearing value is dropped, as the agent would have refused it.
 *
 * @param argv - the confined argv: `bwrap`, the profile, `--`, the command.
 * @param env - the command's environment.
 * @returns the argv with `--setenv` pairs ahead of the separator.
 */
export declare function withBwrapSetenv(argv: readonly string[], env: Record<string, string>): string[];
/**
 * The distro command a host launch argv carries when that command is a
 * confined `bwrap … -- …` profile (`wsl.exe … --exec bwrap …`); undefined for
 * a plain launch, whose first distro word is the shell or the program itself.
 *
 * @param hostArgv - the argv handed to `wsl.exe`.
 * @returns the confined command, when there is one.
 */
export declare function confinedLaunchCommand(hostArgv: readonly string[]): string[] | undefined;
