/**
 * Regression tests for issue #168 item 1: Layer B path checks compare
 * normalized Linux paths. A UNC or POSIX spelling with `..`, `.` or repeated
 * separators used to slip past the `/mnt/<drive>` refusal and the remote
 * placeholder containment check, and was normalized only later by the
 * transport.
 *
 *   node --test test/exec-host-workspace-normalize.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeWslNativeDirectoryPath } from "../lib/exec-host-workspace.js";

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
