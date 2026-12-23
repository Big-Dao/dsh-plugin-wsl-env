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

import { isPosixAbsolute, isWslUnc, linuxPathContains, normalizeLinuxPath, toLinuxPath, uncToPosix } from "./paths.js";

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
export function normalizeWslNativeDirectoryPath(
  value: string | undefined,
  distro: string,
  field: string,
): string | undefined {
  const raw = value?.trim() ?? "";
  if (raw.length === 0) return undefined;
  if (raw.includes("\0")) throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} contains a NUL byte`);
  let linuxPath: string;
  if (isWslUnc(raw)) {
    const parsed = uncToPosix(raw);
    if (parsed === undefined) throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} is not a valid WSL directory`);
    const targetDistro = distro.trim();
    if (targetDistro.length > 0 && targetDistro.toLowerCase() !== parsed.distro.toLowerCase()) {
      throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} belongs to distro "${parsed.distro}", not "${targetDistro}"`);
    }
    // Fold `..`, `.` and repeated separators BEFORE the drive-mount refusal:
    // `\\wsl.localhost\<d>\home\u\..\..\mnt\c` names `/mnt/c` but does not
    // match the `/mnt/<drive>` pattern until normalized.
    linuxPath = toLinuxPath(parsed.linuxPath);
  } else if (/^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith("\\\\") || raw.startsWith("//")) {
    throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} is a Windows path, not a WSL-native directory`);
  } else {
    if (!isPosixAbsolute(raw)) {
      throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} is not a WSL-native absolute directory`);
    }
    linuxPath = toLinuxPath(raw);
  }
  if (!isPosixAbsolute(linuxPath) || isWindowsDriveBackedLinuxPath(linuxPath)) {
    throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} resolves to ${JSON.stringify(linuxPath)}, which is not a WSL-native directory (Windows drive mounts under /mnt/<drive> are refused)`);
  }
  return linuxPath;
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
  if (workspace.includes("\0") || !isWslUnc(workspace)) {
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
  const workspaceLinuxPath = normalizeLinuxPath(parsed.linuxPath);
  if (isWindowsDriveBackedLinuxPath(workspaceLinuxPath)) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_WINDOWS_DRIVE",
      detail: `execution host "${input.host}" is bound to ${JSON.stringify(workspace)}, which resolves to ${workspaceLinuxPath} on a Windows drive mount; that is not a WSL-native workspace`,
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
  const remoteCwdInvalid = remoteCwd === undefined || remoteCwd.length === 0
    ? false
    : remoteCwd.includes("\0") || !isPosixAbsolute(remoteCwd) || isWindowsDriveBackedLinuxPath(toLinuxPath(remoteCwd));
  if (remoteCwdInvalid) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_REMOTE_CWD_INVALID",
      detail: `execution host "${input.host}" selected remote cwd ${JSON.stringify(remoteCwd)}, which is not a WSL-native POSIX directory`,
      remedy: "choose the project directory inside the same WSL distro's native filesystem (for example /home/<user>/projects/...); do not select a Windows or /mnt/<drive> path",
    };
  }
  return { ok: true, distro: parsed.distro, workspaceLinuxPath };
}


/**
 * Validate an rc.4 legacy host selection whose Session workspace is an
 * official remote-workspace placeholder. The marker must name the selected
 * execution host and the chosen remote cwd must be inside the marker's cwd.
 *
 * @param input - selected host, validated marker and chosen remote cwd.
 * @returns success with marker root, or a stable refusal.
 */
export function checkLegacyWslRemotePlaceholderWorkspace(input: {
  readonly host: string;
  readonly hostDistro?: string;
  readonly marker: { readonly host: string; readonly cwd: string };
  readonly remoteCwd?: string;
}): WslExecHostWorkspaceOk | WslExecHostWorkspaceIssue {
  if (input.marker.host !== input.host) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_DISTRO_MISMATCH",
      detail: `execution host "${input.host}" does not match remote-workspace marker host ${JSON.stringify(input.marker.host)}`,
      remedy: "select the WSL host recorded by this remote-workspace placeholder",
    };
  }
  const markerHostDistro = input.marker.host.startsWith("wsl-") ? input.marker.host.slice(4) : "";
  if (markerHostDistro.length > 0 && input.hostDistro !== undefined && input.hostDistro.length > 0
    && markerHostDistro.toLowerCase() !== input.hostDistro.toLowerCase()) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_DISTRO_MISMATCH",
      detail: `execution host "${input.host}" is distro ${JSON.stringify(input.hostDistro)}, but its marker records ${JSON.stringify(markerHostDistro)}`,
      remedy: "select the WSL host for the marker's distro",
    };
  }
  const remoteCwd = input.remoteCwd?.trim() ?? "";
  // The marker root is compared in the same normalized coordinate system as
  // the chosen cwd, whatever spelling the marker on disk uses.
  const markerCwd = input.marker.cwd;
  if (markerCwd.includes("\0") || !isPosixAbsolute(markerCwd) || isWindowsDriveBackedLinuxPath(toLinuxPath(markerCwd))) {
    return {
      ok: false,
      code: "WSL_WORKSPACE_REMOTE_CWD_INVALID",
      detail: `execution host "${input.host}" has a remote-workspace marker root ${JSON.stringify(markerCwd)}, which is not a WSL-native POSIX directory`,
      remedy: "recreate the remote-workspace placeholder from a directory inside the distro's native filesystem",
    };
  }
  if (remoteCwd.length > 0) {
    let normalized: string | undefined;
    try { normalized = normalizeWslNativeDirectoryPath(remoteCwd, input.hostDistro ?? "", "remoteCwd"); } catch { normalized = undefined; }
    if (normalized === undefined || !linuxPathContains(normalizeLinuxPath(normalized), normalizeLinuxPath(markerCwd))) {
      return {
        ok: false,
        code: "WSL_WORKSPACE_REMOTE_CWD_INVALID",
      detail: `execution host "${input.host}" selected remote cwd ${JSON.stringify(remoteCwd)}, which is not inside remote-workspace root ${JSON.stringify(markerCwd)}`,
        remedy: "choose a directory inside the remote-workspace marker's root on the same WSL host",
      };
    }
  }
  return { ok: true, distro: input.hostDistro ?? markerHostDistro ?? "", workspaceLinuxPath: normalizeLinuxPath(markerCwd) };
}
