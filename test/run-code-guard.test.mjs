/** @file Tests for the remote-workspace run_code fail-closed guard. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { remoteRunCodeDenial } from "../lib/run-code-guard.js";

test("run_code is denied only for remote workspace placeholders", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-guard-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    const config = { remoteWorkspaceStore: store };
    for (const tool of ["run_code", "present", "lsp", "document_render", "document_convert", "document_recalculate"]) {
      assert.match(remoteRunCodeDenial(config, tool, placeholder) ?? "", new RegExp(`${tool} is disabled for remote WSL workspace`, "u"));
    }
    assert.equal(remoteRunCodeDenial(config, "read", placeholder), undefined);
    assert.equal(remoteRunCodeDenial(config, "present", root), undefined);
    assert.equal(remoteRunCodeDenial(config, "run_code", root), undefined);
    assert.equal(remoteRunCodeDenial({ remoteWorkspaceStore: "" }, "run_code", placeholder), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
