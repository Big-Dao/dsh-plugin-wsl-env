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

test("a placeholder whose marker cannot be read fails closed instead of throwing", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-marker-"));
  const store = join(root, "store");
  const broken = join(store, "0123456789abcdef", "project");
  mkdirSync(broken, { recursive: true });
  try {
    const config = { remoteWorkspaceStore: store };
    const reason = remoteRunCodeDenial(config, "run_code", broken);
    assert.match(reason ?? "", /run_code is disabled for remote WSL workspace/u);
    assert.match(reason ?? "", /marker could not be read/u, "the marker failure is named, not thrown");
    assert.equal(remoteRunCodeDenial(config, "read", broken), undefined, "non-Host-only tools are unaffected");

    /** @type {Function | undefined} */
    let hook;
    apply(/** @type {any} */ ({ on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; } }), config);
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const response = await hook({ name: "run_code", agent: { session: { header: { cwd: broken } } } }, async () => ({ kind: "allow" }));
    assert.equal(response.kind, "deny", "the hook denies instead of rejecting a broken marker");
    assert.match(response.reason, /marker could not be read/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-execute checks workingDirectory.host and local bindings in addition to the header cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-run-code-host-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  const sessions = {
    remote: { id: "remote" },
    local: { id: "local" },
    moved: { id: "moved" },
  };
  /** @type {Function | undefined} */
  let hook;
  const ctx = {
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => name === "workingDirectory" ? {
      host: (/** @type {{ id?: string }} */ session) => session.id === "remote" ? { id: "wsl-ubuntu", cwd: "/home/u/project" } : undefined,
      get: (/** @type {{ id?: string }} */ session) => session.id === "moved" ? placeholder : "C:\\Users\\you\\proj",
    } : undefined,
  };
  try {
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const call = (/** @type {string} */ name, /** @type {{ id?: string }} */ session) => ({
      name,
      agent: { session: { header: { cwd: "C:\\Users\\you\\proj" }, ...session } },
    });
    const next = async () => ({ kind: "allow" });
    const remote = await hook(call("run_code", sessions.remote), next);
    assert.equal(remote.kind, "deny", "a WSL execution-host binding denies even when the header cwd looks local");
    assert.match(remote.reason, /wsl-ubuntu/u);
    assert.equal((await hook(call("read", sessions.remote), next)).kind, "allow");
    assert.equal((await hook(call("run_code", sessions.local), next)).kind, "allow", "a Host session stays allowed");
    const moved = await hook(call("run_code", sessions.moved), next);
    assert.equal(moved.kind, "deny", "a placeholder in workingDirectory.get is also covered");
    assert.match(moved.reason, /run_code is disabled for remote WSL workspace/u);

    const failing = {
      on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
      get: () => ({ host: () => { throw new Error("directory service unavailable"); } }),
    };
    apply(/** @type {any} */ (failing), { remoteWorkspaceStore: store });
    if (hook === undefined) throw new Error("pre-execute hook was not registered");
    const denied = await hook(call("run_code", sessions.local), next);
    assert.equal(denied.kind, "deny", "an unreadable binding fails closed for Host-only tools");
    assert.match(denied.reason, /binding could not be read/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
