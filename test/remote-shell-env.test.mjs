/** @file Pure remote-placeholder distro resolution for shell environment facts. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workspaceWslDistro } from "../lib/shell-env.js";

test("workspaceWslDistro handles UNC, remote markers and ordinary paths", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-shell-env-remote-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-Ubuntu-24.04", cwd: "/home/u/project", directory: "project" }));
  try {
    assert.equal(workspaceWslDistro("\\\\wsl.localhost\\Debian\\home\\u", store), "Debian");
    assert.equal(workspaceWslDistro(placeholder, store), "Ubuntu-24.04");
    assert.equal(workspaceWslDistro(placeholder, store, () => "Custom Distro"), "Custom Distro");
    assert.equal(workspaceWslDistro(root, store), undefined);
    assert.equal(workspaceWslDistro(placeholder, ""), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
