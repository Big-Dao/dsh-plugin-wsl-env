/**
 * Layer B workspace invariant checks for the legacy host-selection shape.
 *
 * Until upstream's remote-workspace model is in the supported release line,
 * `client-ui-exec-host` can move tool calls onto a WSL execution host while
 * the Session keeps a Windows working directory. A confined WSL host must
 * never run that Windows directory: the workspace has to be a WSL UNC path
 * of the same distro, not a Windows drive-backed `/mnt/<drive>` path.
 *
 * @module dsh-plugin-wsl-env/exec-host-workspace
 */
/** A Layer B WSL workspace binding failure. */
export type WslExecHostWorkspaceIssueCode = "WSL_WORKSPACE_REQUIRED" | "WSL_WORKSPACE_DISTRO_MISMATCH" | "WSL_WORKSPACE_WINDOWS_DRIVE" | "WSL_WORKSPACE_REMOTE_CWD_INVALID";
/** One rejected legacy WSL execution-host workspace binding. */
export interface WslExecHostWorkspaceIssue {
    readonly ok: false;
    readonly code: WslExecHostWorkspaceIssueCode;
    readonly detail: string;
    readonly remedy: string;
}
/** A valid legacy WSL execution-host workspace binding. */
export interface WslExecHostWorkspaceOk {
    readonly ok: true;
    readonly distro: string;
    readonly workspaceLinuxPath: string;
}
/**
 * Validate and normalize one configured Layer B execution directory. A Linux
 * absolute path or a WSL UNC path of the same distro is accepted; Windows
 * drive paths, foreign UNC shares and `/mnt/<drive>` are rejected because
 * they represent a Windows filesystem, not a WSL-native workspace.
 *
 * @param value - configured cwd or workspaceRoot; empty/undefined is unset.
 * @param distro - target WSL distro (empty means the default distro).
 * @param field - configuration key named in the error.
 * @returns Linux absolute path, or undefined when the input is empty.
 */
export declare function normalizeWslNativeDirectoryPath(value: string | undefined, distro: string, field: string): string | undefined;
/**
 * Check the legacy `toolExecHosts` combination: a Session stays in its local
 * workspace while tool calls run on an execution host and its remote cwd.
 * The workspace must be the selected WSL distro's own UNC directory, and the
 * remote cwd must be a POSIX-absolute WSL directory not backed by a Windows
 * drive mount.
 *
 * @param input - selected confined WSL host, Session workspace and remote cwd.
 * @returns the normalized workspace or a stable failure explaining the fix.
 */
export declare function checkLegacyWslExecHostWorkspace(input: {
    readonly host: string;
    readonly hostDistro?: string;
    readonly localWorkspace: string;
    readonly remoteCwd?: string;
}): WslExecHostWorkspaceOk | WslExecHostWorkspaceIssue;
/**
 * Validate an rc.4 legacy host selection whose Session workspace is an
 * official remote-workspace placeholder. The marker must name the selected
 * execution host and the chosen remote cwd must be inside the marker's cwd.
 *
 * @param input - selected host, validated marker and chosen remote cwd.
 * @returns success with marker root, or a stable refusal.
 */
export declare function checkLegacyWslRemotePlaceholderWorkspace(input: {
    readonly host: string;
    readonly hostDistro?: string;
    readonly marker: {
        readonly host: string;
        readonly cwd: string;
    };
    readonly remoteCwd?: string;
}): WslExecHostWorkspaceOk | WslExecHostWorkspaceIssue;
