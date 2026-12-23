/**
 * Regression tests for issue #168 item 1: every Layer B workspace check must
 * compare normalized Linux paths. A UNC or POSIX spelling with `..`, `.` or
 * repeated separators used to slip past the `/mnt/<drive>` refusal and the
 * remote placeholder containment check, and was normalized only later by the
 * transport.
 *
 *   node --test test/exec-host-workspace-normalize.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { checkLegacyWslExecHostWorkspace, checkLegacyWslRemotePlaceholderWorkspace, normalizeWslNativeDirectoryPath } from "../lib/exec-host-workspace.js";

/** Spellings of a Windows drive mount that only normalize onto `/mnt/<drive>`. */
const DRIVE_MOUNT_SPELLINGS = [
  "\\\\wsl.localhost\\ubuntu\\home\\u\\..\\..\\mnt\\c\\project",
  "//wsl.localhost/ubuntu/home/u/../../../mnt/c/project",
  "\\\\wsl.localhost\\ubuntu\\mnt\\\\c\\project",
  "\\\\wsl.localhost\\ubuntu\\mnt\\/./c/project",
  "/home/u/../../mnt/c/project",
  "/mnt//c/project",
  "/mnt/./c/project",
];

test("normalizeWslNativeDirectoryPath refuses drive mounts hidden behind traversal", () => {
  for (const value of DRIVE_MOUNT_SPELLINGS) {
    assert.throws(() => normalizeWslNativeDirectoryPath(value, "ubuntu", "cwd"), /WSL-native/u, value);
  }
});

test("normalizeWslNativeDirectoryPath folds UNC traversal and duplicate separators", () => {
  assert.equal(normalizeWslNativeDirectoryPath("\\\\wsl.localhost\\ubuntu\\home\\u\\..\\project\\", "ubuntu", "cwd"), "/home/project/");
  assert.equal(normalizeWslNativeDirectoryPath("//wsl.localhost/ubuntu/home//u/./project", "ubuntu", "cwd"), "/home/u/project");
  assert.equal(normalizeWslNativeDirectoryPath("\\\\wsl.localhost\\Ubuntu\\home\\u\\..\\..\\", "ubuntu", "cwd"), "/");
});

test("normalizeWslNativeDirectoryPath refuses NUL in every spelling", () => {
  for (const value of ["/home/u\0/project", "\\\\wsl.localhost\\ubuntu\\home\\u\0", "C:\\x\0"]) {
    assert.throws(() => normalizeWslNativeDirectoryPath(value, "ubuntu", "cwd"), /NUL/u, JSON.stringify(value));
  }
});

test("legacy workspace check refuses a drive mount reached through UNC traversal", () => {
  for (const localWorkspace of DRIVE_MOUNT_SPELLINGS.filter((value) => value.includes("wsl.localhost"))) {
    const verdict = checkLegacyWslExecHostWorkspace({ host: "wsl-ubuntu", localWorkspace, remoteCwd: "/home/u/project" });
    assert.equal(verdict.ok, false, localWorkspace);
    assert.equal(verdict.code, "WSL_WORKSPACE_WINDOWS_DRIVE", localWorkspace);
  }
  const ok = checkLegacyWslExecHostWorkspace({
    host: "wsl-ubuntu",
    localWorkspace: "\\\\wsl.localhost\\ubuntu\\home\\u\\..\\project\\",
    remoteCwd: "/home/u/project/../project/src",
  });
  assert.deepEqual(ok, { ok: true, distro: "ubuntu", workspaceLinuxPath: "/home/project" });
});

test("legacy workspace check refuses a drive-mount, relative or NUL remote cwd", () => {
  for (const remoteCwd of ["/home/u/../../mnt/c/project", "/mnt//c/project", "/mnt/./c/project", "/home/u\0/project"]) {
    const verdict = checkLegacyWslExecHostWorkspace({ host: "wsl-ubuntu", localWorkspace: "\\\\wsl.localhost\\ubuntu\\home\\u\\project", remoteCwd });
    assert.equal(verdict.ok, false, remoteCwd);
    assert.equal(verdict.code, "WSL_WORKSPACE_REMOTE_CWD_INVALID", remoteCwd);
  }
  const ok = checkLegacyWslExecHostWorkspace({ host: "wsl-ubuntu", localWorkspace: "\\\\wsl.localhost\\ubuntu\\home\\u\\project", remoteCwd: "/home/u/project//src/" });
  assert.equal(ok.ok, true);
});

test("placeholder check normalizes the chosen cwd and refuses a malformed marker root", () => {
  const marker = { host: "wsl-ubuntu", cwd: "/home/u/project" };
  const escaping = checkLegacyWslRemotePlaceholderWorkspace({ host: "wsl-ubuntu", marker, remoteCwd: "/home/u/project/../other" });
  assert.equal(escaping.ok, false);
  assert.equal(escaping.code, "WSL_WORKSPACE_REMOTE_CWD_INVALID");
  const inside = checkLegacyWslRemotePlaceholderWorkspace({ host: "wsl-ubuntu", marker, remoteCwd: "/home/u/project/./src/" });
  assert.equal(inside.ok, true);
  const prefixed = checkLegacyWslRemotePlaceholderWorkspace({ host: "wsl-ubuntu", marker, remoteCwd: "/home/u/project-other/../project/src" });
  assert.equal(prefixed.ok, true);
  for (const cwd of ["C:\\Users\\u\\project", "/home/u\0/project", "relative"]) {
    const verdict = checkLegacyWslRemotePlaceholderWorkspace({ host: "wsl-ubuntu", marker: { host: "wsl-ubuntu", cwd } });
    assert.equal(verdict.ok, false, cwd);
    assert.equal(verdict.code, "WSL_WORKSPACE_REMOTE_CWD_INVALID", cwd);
  }
});
