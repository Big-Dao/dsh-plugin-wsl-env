/** @file Remote placeholder distro resolution reused by wsl-preflight. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workspaceWslDistro } from "../lib/shell-env.js";

test("preflight remote placeholder resolves through the shared distro helper", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-preflight-remote-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    assert.equal(workspaceWslDistro(placeholder, store), "test");
    assert.equal(workspaceWslDistro(placeholder, store, () => "Displayed Distro"), "Displayed Distro");
    assert.equal(workspaceWslDistro(root, store), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
