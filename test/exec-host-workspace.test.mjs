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

test("legacy guard admits a matching remote placeholder host and contained cwd only", async () => {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { installWslExecHostWorkspaceGuard } = await import("../lib/exec-host-workspace-guard.js");
  const root = mkdtempSync(join(tmpdir(), "dsh-legacy-placeholder-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  try {
    const calls = [];
    /** @type {{ set: (...args: any[]) => Promise<unknown> }} */
    const service = { async set(...args) { calls.push(args); return args[1]; } };
    const restore = installWslExecHostWorkspaceGuard({
      service,
      workspaceOf: () => placeholder,
      confinedHandles: () => ["wsl-ubuntu", "wsl-test"],
      remoteWorkspaceStore: store,
    });
    const session = { id: "s" };
    assert.deepEqual(await service.set(session, { host: "wsl-ubuntu", cwd: "/home/u/project/src" }), { host: "wsl-ubuntu", cwd: "/home/u/project/src" });
    await assert.rejects(() => service.set(session, { host: "wsl-ubuntu", cwd: "/home/u/other" }), /remote-workspace root/u);
    await assert.rejects(() => service.set(session, { host: "wsl-test", cwd: "/home/u/project" }), /marker host/u);
    await assert.rejects(() => service.set(session, { host: "wsl-ubuntu", cwd: "/mnt/c/project" }), /remote-workspace root|WSL-native/u);
    assert.equal(calls.length, 1);
    restore();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Layer B store rejects binding a Layer A WSL UNC workspace to a WSL host", async () => {
  const { installWslExecHostWorkspaceGuard } = await import("../lib/exec-host-workspace-guard.js");
  let called = false;
  const service = { async set(/** @type {any} */ _session, /** @type {any} */ _target) { called = true; } };
  const restore = installWslExecHostWorkspaceGuard({
    service,
    workspaceOf: () => "\\\\wsl.localhost\\ubuntu\\home\\u\\project",
    confinedHandles: () => ["wsl-ubuntu"],
    remoteWorkspaceStore: "C:\\store-that-is-not-used-for-unc",
  });
  await assert.rejects(() => service.set({ id: "s" }, { host: "wsl-ubuntu", cwd: "/home/u/project" }), /Layer A WSL workspaces cannot also bind/u);
  assert.equal(called, false);
  restore();
});
