/** @file Tests for the remote-workspace run_code fail-closed guard. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply, remoteRunCodeDenial } from "../lib/run-code-guard.js";

test("run_code is denied only for remote workspace placeholders", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-guard-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    const config = { remoteWorkspaceStore: store };
    for (const tool of ["run_code", "lsp", "document_render", "document_convert", "document_recalculate", "load_workspace_dependencies"]) {
      assert.match(remoteRunCodeDenial(config, tool, placeholder) ?? "", new RegExp(`${tool} is disabled for remote WSL workspace`, "u"));
    }
    assert.equal(remoteRunCodeDenial(config, "read", placeholder), undefined);
    assert.equal(remoteRunCodeDenial(config, "present", placeholder), undefined);
    assert.equal(remoteRunCodeDenial(config, "present", root), undefined);
    assert.equal(remoteRunCodeDenial(config, "run_code", root), undefined);
    assert.equal(remoteRunCodeDenial({ remoteWorkspaceStore: "" }, "run_code", placeholder), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-execute hook returns deny for Host-only tools on remote sessions only", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-hook-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-test", cwd: "/home/u/project", directory: "project" }));
  try {
    /** @type {Function | undefined} */
    let hook;
    apply(/** @type {any} */ ({ on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; } }), { remoteWorkspaceStore: store });
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const call = (/** @type {string} */ name, /** @type {string} */ cwd) => ({ name, agent: { session: { header: { cwd } } } });
    let forwarded = 0;
    const next = async () => { forwarded += 1; return { kind: "allow" }; };
    assert.equal((await hook(call("present", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("lsp", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("document_render", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("load_workspace_dependencies", placeholder), next)).kind, "deny");
    assert.equal((await hook(call("read", placeholder), next)).kind, "allow");
    assert.equal((await hook(call("present", root), next)).kind, "allow");
    assert.equal(forwarded, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
