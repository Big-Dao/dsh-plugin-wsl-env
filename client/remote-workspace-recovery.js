/** Pure recovery decisions for the experimental remote-workspace wizard. */

/** Normalize a Windows placeholder path for same-workspace lookup.
 * @param {string} path - workspace path from the wizard or workspace snapshot.
 * @returns {string} comparison key.
 */
export function normalizeRemoteWorkspacePath(path) {
  return path.trim().replace(/[\\/]+$/u, "").replace(/\//gu, "\\").toLowerCase();
}

/** Find an already registered workspace for the same placeholder path.
 * @param {{ items?: Array<{workspaceId: string, path: string}> } | undefined} snapshot - workspace list snapshot.
 * @param {string} path - placeholder path returned by the creation route.
 * @returns {{workspaceId: string, path: string} | undefined} existing registration.
 */
export function findExistingRemoteWorkspace(snapshot, path) {
  const wanted = normalizeRemoteWorkspacePath(path);
  return (snapshot?.items ?? []).find((item) => normalizeRemoteWorkspacePath(item.path) === wanted);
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
