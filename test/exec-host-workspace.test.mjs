/**
 * Pure checks for the legacy Layer B workspace invariant.
 *
 *   node --test test/exec-host-workspace.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { checkLegacyWslExecHostWorkspace, normalizeWslNativeDirectoryPath } from "../lib/exec-host-workspace.js";
import { installWslExecHostWorkspaceGuard, WslExecHostWorkspaceError } from "../lib/exec-host-workspace-guard.js";

test("accepts a WSL-native workspace of the selected host's distro", () => {
  assert.deepEqual(checkLegacyWslExecHostWorkspace({
    host: "wsl-Ubuntu",
    hostDistro: "Ubuntu",
    localWorkspace: "\\\\wsl.localhost\\Ubuntu\\home\\u\\project",
    remoteCwd: "/home/u/project",
  }), {
    ok: true,
    distro: "Ubuntu",
    workspaceLinuxPath: "/home/u/project",
  });
});

test("rejects a Windows project directory paired with a WSL execution host", () => {
  const result = checkLegacyWslExecHostWorkspace({
    host: "wsl-Ubuntu",
    hostDistro: "Ubuntu",
    localWorkspace: "C:\\Users\\u\\project",
    remoteCwd: "/home/u/project",
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "WSL_WORKSPACE_REQUIRED");
  assert.match(result.detail, /requires a WSL workspace/);
  assert.match(result.remedy, /preset-wsl/);
});

test("rejects cross-distro and Windows-drive-backed workspaces", () => {
  const mismatch = checkLegacyWslExecHostWorkspace({
    host: "wsl-Ubuntu",
    hostDistro: "Ubuntu",
    localWorkspace: "\\\\wsl.localhost\\Debian\\home\\u\\project",
  });
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.equal(mismatch.code, "WSL_WORKSPACE_DISTRO_MISMATCH");

  const drive = checkLegacyWslExecHostWorkspace({
    host: "wsl-Ubuntu",
    hostDistro: "Ubuntu",
    localWorkspace: "\\\\wsl.localhost\\Ubuntu\\mnt\\c\\project",
    remoteCwd: "/mnt/c/project",
  });
  assert.equal(drive.ok, false);
  if (!drive.ok) assert.equal(drive.code, "WSL_WORKSPACE_WINDOWS_DRIVE");
});

test("rejects a remote cwd outside WSL-native POSIX paths", () => {
  for (const remoteCwd of ["C:\\Users\\u\\project", "/mnt/d/project", "relative/project"]) {
    const result = checkLegacyWslExecHostWorkspace({
      host: "wsl-Ubuntu",
      hostDistro: "Ubuntu",
      localWorkspace: "\\\\wsl.localhost\\Ubuntu\\home\\u\\project",
      remoteCwd,
    });
    assert.equal(result.ok, false, remoteCwd);
    if (!result.ok) assert.equal(result.code, "WSL_WORKSPACE_REMOTE_CWD_INVALID");
  }
});

test("normalizes WSL-native configured directories and rejects Windows-backed paths", () => {
  assert.equal(normalizeWslNativeDirectoryPath("", "ubuntu", "cwd"), undefined);
  assert.equal(normalizeWslNativeDirectoryPath("/home/u/project", "ubuntu", "cwd"), "/home/u/project");
  assert.equal(normalizeWslNativeDirectoryPath("\\\\wsl.localhost\\Ubuntu\\home\\u\\project", "ubuntu", "workspaceRoot"), "/home/u/project");
  assert.throws(() => normalizeWslNativeDirectoryPath("C:\\Users\\u\\project", "ubuntu", "cwd"), /Windows path/u);
  assert.throws(() => normalizeWslNativeDirectoryPath("/mnt/d/project", "ubuntu", "workspaceRoot"), /WSL-native/u);
  assert.throws(() => normalizeWslNativeDirectoryPath("\\\\wsl.localhost\\Debian\\home\\u\\project", "ubuntu", "cwd"), /belongs to distro/u);
  assert.throws(() => normalizeWslNativeDirectoryPath("relative/project", "ubuntu", "cwd"), /WSL-native/u);
});

test("legacy host selection guard rejects bad WSL bindings before recording them", async () => {
  let recorded = 0;
  const service = {
    /** @param {unknown} _session @param {{ host: string, cwd: string } | undefined} target */
    async set(_session, target) {
      recorded += 1;
      return target;
    },
  };
  const original = service.set;
  const dispose = installWslExecHostWorkspaceGuard({
    service,
    workspaceOf: () => "C:\\Users\\u\\project",
    confinedHandles: () => ["wsl-Ubuntu"],
    hostEntries: () => [{ handle: "wsl-Ubuntu", displayName: "Ubuntu" }],
  });
  await assert.rejects(
    () => service.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/project" }),
    (error) => error instanceof WslExecHostWorkspaceError && error.code === "WSL_WORKSPACE_REQUIRED",
  );
  assert.equal(recorded, 0, "the legacy selection service did not record the rejected write");
  await service.set({}, undefined);
  assert.equal(recorded, 1, "returning to the local host is allowed");
  await service.set({}, { host: "ssh-build", cwd: "/srv/project" });
  assert.equal(recorded, 2, "non-WSL execution hosts are not guarded");
  dispose();
  dispose();
  assert.equal(service.set, original, "disposal restores the original method");
});

test("legacy host selection guard accepts the aligned WSL workspace and honors custom handles", async () => {
  let recorded = 0;
  const service = {
    /** @param {unknown} _session @param {{ host: string, cwd: string } | undefined} target */
    async set(_session, target) {
      recorded += 1;
      return target;
    },
  };
  let workspace = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";
  const dispose = installWslExecHostWorkspaceGuard({
    service,
    workspaceOf: () => workspace,
    confinedHandles: () => ["wsl-Ubuntu", "custom-ubuntu"],
    hostEntries: () => [{ handle: "custom-ubuntu", displayName: "Ubuntu" }],
  });
  await service.set({}, { host: "wsl-Ubuntu", cwd: "/home/u/project" });
  await service.set({}, { host: "custom-ubuntu", cwd: "/home/u/project" });
  assert.equal(recorded, 2);
  workspace = "\\\\wsl.localhost\\Ubuntu\\mnt\\c\\project";
  await assert.rejects(
    () => service.set({}, { host: "wsl-Ubuntu", cwd: "/mnt/c/project" }),
    (error) => error instanceof WslExecHostWorkspaceError && error.code === "WSL_WORKSPACE_WINDOWS_DRIVE",
  );
  assert.equal(recorded, 2);
  dispose();
});
