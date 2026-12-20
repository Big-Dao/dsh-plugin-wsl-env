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

import { isPosixAbsolute, isWslUnc, uncToPosix } from "./paths.js";

/** A Layer B WSL workspace binding failure. */
export type WslExecHostWorkspaceIssueCode =
  | "WSL_WORKSPACE_REQUIRED"
  | "WSL_WORKSPACE_DISTRO_MISMATCH"
  | "WSL_WORKSPACE_WINDOWS_DRIVE"
  | "WSL_WORKSPACE_REMOTE_CWD_INVALID";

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

/** Whether path is a WSL UNC path backed by a Windows drive mount. */
function isWindowsDriveBackedLinuxPath(path: string): boolean {
  return /^\/mnt\/[a-zA-Z](?:\/|$)/u.test(path);
}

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
export function checkLegacyWslExecHostWorkspace(input: {
  readonly host: string;
  readonly hostDistro?: string;
  readonly localWorkspace: string;
  readonly remoteCwd?: string;
}): WslExecHostWorkspaceOk | WslExecHostWorkspaceIssue {
  const workspace = input.localWorkspace.trim();
  if (!isWslUnc(workspace)) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_REQUIRED",
      detail: `execution host "${input.host}" is a WSL host, but this Session's workspace is ${JSON.stringify(workspace)}; Layer B requires a WSL workspace, not a Windows directory`,
      remedy: "open a \\\\wsl.localhost\\<distro>\\... workspace (same distro as the selected host) or use preset-wsl (Layer A) for Windows workspaces; Layer B must not run tool calls on a Windows-side workspace",
    };
  }
  const parsed = uncToPosix(workspace);
  if (parsed === undefined) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_REQUIRED",
      detail: `execution host "${input.host}" cannot parse its WSL workspace ${JSON.stringify(workspace)}`,
      remedy: "open the workspace through \\\\wsl.localhost\\<distro>\\... and rerun the doctor",
    };
  }
  if (isWindowsDriveBackedLinuxPath(parsed.linuxPath)) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_WINDOWS_DRIVE",
      detail: `execution host "${input.host}" is bound to ${JSON.stringify(workspace)}, which resolves to ${parsed.linuxPath} on a Windows drive mount; that is not a WSL-native workspace`,
      remedy: "move the project into the distro's native filesystem (for example /home/<user>/projects) and open its \\\\wsl.localhost\\<distro>\\... workspace; use preset-wsl (Layer A) when deliberately working on /mnt/<drive>",
    };
  }
  const hostDistro = input.hostDistro?.trim() || (input.host.startsWith("wsl-") ? input.host.slice("wsl-".length) : "");
  if (hostDistro.length > 0 && hostDistro.toLowerCase() !== parsed.distro.toLowerCase()) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_DISTRO_MISMATCH",
      detail: `execution host "${input.host}" targets distro ${JSON.stringify(hostDistro)}, but the Session workspace is in distro ${JSON.stringify(parsed.distro)}`,
      remedy: `open a \\\\wsl.localhost\\${hostDistro}\\... workspace or select the WSL host for ${parsed.distro}; Layer B never mixes two distros`,
    };
  }
  const remoteCwd = input.remoteCwd?.trim();
  if (remoteCwd !== undefined && remoteCwd.length > 0 && (!isPosixAbsolute(remoteCwd) || isWindowsDriveBackedLinuxPath(remoteCwd))) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_REMOTE_CWD_INVALID",
      detail: `execution host "${input.host}" selected remote cwd ${JSON.stringify(remoteCwd)}, which is not a WSL-native POSIX directory`,
      remedy: "choose the project directory inside the same WSL distro's native filesystem (for example /home/<user>/projects/...); do not select a Windows or /mnt/<drive> path",
    };
  }
  return { ok: true, distro: parsed.distro, workspaceLinuxPath: parsed.linuxPath };
}
