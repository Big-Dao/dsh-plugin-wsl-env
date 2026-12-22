/** Pure recovery decisions for the experimental remote-workspace wizard. */

/** Normalize a Windows placeholder path for same-workspace lookup.
 * @param {string} path - workspace path from the wizard or workspace snapshot.
 * @returns {string} comparison key.
 */
export function normalizeRemoteWorkspacePath(path) {
  return path.trim().replace(/[\\/]+$/u, "").replace(/\//gu, "\\").toLowerCase();
}

/** Find an already registered workspace for the same placeholder or displayed native path.
 * Native paths are not unique across distros (both Fedora and openSUSE can show
 * `/home/you/proj`), so a displayed-path match also requires the same WSL host;
 * an ambiguous or host-less displayed row is never reused.
 * @param {{ items?: Array<{workspaceId: string, path: string, localPath?: string, remoteHost?: string}> } | undefined} snapshot - workspace list snapshot.
 * @param {string} path - placeholder path returned by the creation route.
 * @param {string} [remotePath] - native WSL cwd shown for this workspace after display mapping.
 * @param {string} [host] - execution host that owns this placeholder.
 * @returns {{workspaceId: string, path: string} | undefined} existing registration.
 */
export function findExistingRemoteWorkspace(snapshot, path, remotePath, host) {
  const items = snapshot?.items ?? [];
  const placeholder = normalizeRemoteWorkspacePath(path);
  const exact = items.find((item) => {
    const local = typeof item?.localPath === "string" ? item.localPath : item?.path;
    return typeof local === "string" && normalizeRemoteWorkspacePath(local) === placeholder;
  });
  if (exact !== undefined) return exact;
  if (typeof remotePath !== "string" || remotePath.length === 0) return undefined;
  const remote = normalizeRemoteWorkspacePath(remotePath);
  const expectedHost = typeof host === "string" && host.length > 0 ? host.toLowerCase() : undefined;
  const candidates = items.filter((item) => {
    if (typeof item?.path !== "string" || normalizeRemoteWorkspacePath(item.path) !== remote) return false;
    if (expectedHost === undefined) return true;
    return typeof item.remoteHost === "string" && item.remoteHost.toLowerCase() === expectedHost;
  });
  return candidates.length === 1 ? candidates[0] : undefined;
}

/**
 * Roll back registrations created by a failed wizard attempt. A workspace new
 * in this attempt is deleted; for a pre-existing workspace the newly created
 * session is only archived. Storage deletion of arbitrary session logs is
 * deliberately outside this recovery.
 * @param {{ workspaces: { delete?: (id: string) => Promise<unknown>, archiveSession?: (id: string) => Promise<unknown> } | undefined, createdWorkspace: boolean, workspaceId?: string, createdSession?: string }} input - services and created ids.
 * @returns {Promise<boolean>} true when the created registration was rolled back.
 */
export async function rollbackRemoteWorkspaceWizard({ workspaces, createdWorkspace, workspaceId, createdSession }) {
  try {
    if (createdWorkspace) {
      if (workspaceId === undefined || typeof workspaces?.delete !== "function") return false;
      return Boolean(await workspaces.delete(workspaceId));
    }
    if (createdSession === undefined || typeof workspaces?.archiveSession !== "function") return false;
    await workspaces.archiveSession(createdSession);
    return true;
  } catch {
    return false;
  }
}
