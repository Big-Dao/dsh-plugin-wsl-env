import assert from "node:assert/strict";
import test from "node:test";
import { findExistingRemoteWorkspace, normalizeRemoteWorkspacePath, rollbackRemoteWorkspaceWizard } from "../client/remote-workspace-recovery.js";

test("remote wizard finds an existing workspace by normalized placeholder path", () => {
  const path = "C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj\\";
  assert.equal(normalizeRemoteWorkspacePath(path), "c:\\users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj");
  const existing = { workspaceId: "ws-old", path: "c:/users/you/.dsh/remote-workspaces/0123456789abcdef/proj" };
  assert.equal(findExistingRemoteWorkspace({ items: [{ workspaceId: "other", path: "C:\\other" }, existing] }, path), existing);
  assert.equal(findExistingRemoteWorkspace({ items: [] }, path), undefined);
});

test("remote wizard finds an existing workspace by its displayed native WSL cwd", () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const remote = "/home/you/proj";
  const existing = { workspaceId: "ws-old", path: remote };
  const snapshot = { items: [{ workspaceId: "other", path: "/home/you/other" }, existing] };
  assert.equal(findExistingRemoteWorkspace(snapshot, placeholder, remote + "/"), existing);
  assert.equal(findExistingRemoteWorkspace({ items: [{ workspaceId: "other", path: "/home/you/other" }] }, placeholder, remote), undefined);
});

test("remote wizard never reuses another distro's workspace with the same displayed path", () => {
  const native = "/home/andy/tests/sth";
  const fedoraPlaceholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\55739139df794530\\sth";
  const openSusePlaceholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\753228fccd3dd614\\sth";
  const fedora = { workspaceId: "ws-fedora", path: native, localPath: fedoraPlaceholder, remoteHost: "wsl-FedoraLinux-44" };
  assert.equal(findExistingRemoteWorkspace({ items: [fedora] }, openSusePlaceholder, native, "wsl-openSUSE-Tumbleweed"), undefined,
    "the Fedora workspace is not reused for openSUSE");
  const openSuse = { workspaceId: "ws-suse", path: native, localPath: openSusePlaceholder, remoteHost: "wsl-openSUSE-Tumbleweed" };
  assert.equal(findExistingRemoteWorkspace({ items: [fedora, openSuse] }, openSusePlaceholder, native, "wsl-openSUSE-Tumbleweed")?.workspaceId, "ws-suse",
    "the matching distro workspace is still reused by its placeholder path");
  assert.equal(findExistingRemoteWorkspace({ items: [fedora, openSuse, { ...openSuse, workspaceId: "ws-other", localPath: "C:\\other" }] }, "C:\\new", native, "wsl-openSUSE-Tumbleweed"), undefined,
    "ambiguous same-distro displayed paths fall back to creating");
  assert.equal(findExistingRemoteWorkspace({ items: [{ workspaceId: "legacy", path: native }] }, openSusePlaceholder, native, "wsl-openSUSE-Tumbleweed"), undefined,
    "a displayed path without remoteHost is not assumed to be this distro");
  assert.equal(findExistingRemoteWorkspace({ items: [{ workspaceId: "legacy", path: openSusePlaceholder }] }, openSusePlaceholder, native, "wsl-openSUSE-Tumbleweed")?.workspaceId, "legacy",
    "an exact placeholder path still matches without display metadata");
});

test("failed wizard attempt deletes only a newly created workspace and reports rollback result", async () => {
  /** @type {string[]} */
  const calls = [];
  const workspaces = { delete: async (/** @type {string} */ id) => { calls.push(`delete:${id}`); return true; }, archiveSession: async (/** @type {string} */ id) => { calls.push(`archive:${id}`); } };
  assert.equal(await rollbackRemoteWorkspaceWizard({ workspaces, createdWorkspace: true, workspaceId: "ws-new", createdSession: "s1" }), true);
  assert.deepEqual(calls, ["delete:ws-new"]);
  assert.equal(await rollbackRemoteWorkspaceWizard({ workspaces: { delete: async () => false }, createdWorkspace: true, workspaceId: "ws-new" }), false);
});

test("failed wizard attempt with an existing workspace archives only its new session", async () => {
  /** @type {string[]} */
  const calls = [];
  const workspaces = { delete: async (/** @type {string} */ id) => { calls.push(`delete:${id}`); return true; }, archiveSession: async (/** @type {string} */ id) => { calls.push(`archive:${id}`); } };
  assert.equal(await rollbackRemoteWorkspaceWizard({ workspaces, createdWorkspace: false, workspaceId: "ws-old", createdSession: "s-new" }), true);
  assert.deepEqual(calls, ["archive:s-new"]);
  assert.equal(await rollbackRemoteWorkspaceWizard({ workspaces: { archiveSession: async () => { throw new Error("offline"); } }, createdWorkspace: false, createdSession: "s-new" }), false);
});
