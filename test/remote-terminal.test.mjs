/**
 * Tests for mapping remote-workspace placeholder cwds to WSL terminal routes.
 *
 *   node --test test/remote-terminal.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { distroFromWslHandle, remoteTerminalRoute } from "../lib/remote-terminal.js";
import { WslSubprocessRuntime } from "../lib/subprocess.js";

test("remote terminal maps placeholder cwd to WSL distro and remote path", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-remote-terminal-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(join(placeholder, "src"), { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-Ubuntu-24.04", cwd: "/home/u/project", directory: "project",
  }));
  try {
    assert.deepEqual(remoteTerminalRoute(store, join(placeholder, "src"), distroFromWslHandle), {
      distro: "Ubuntu-24.04", linuxCwd: "/home/u/project/src",
    });
    assert.deepEqual(remoteTerminalRoute(store, placeholder, (host) => {
      assert.equal(host, "wsl-Ubuntu-24.04");
      return "Custom Distro";
    }), { distro: "Custom Distro", linuxCwd: "/home/u/project" });
    assert.equal(remoteTerminalRoute(store, root, distroFromWslHandle), undefined);
    assert.equal(remoteTerminalRoute("", placeholder, distroFromWslHandle), undefined);
    assert.throws(() => remoteTerminalRoute(store, placeholder, () => ""), /cannot determine a WSL distro/u);
    const runtime = /** @type {any} */ (Object.create(WslSubprocessRuntime.prototype));
    runtime.config = { remoteWorkspaceStore: store };
    runtime.ctx = { get: (/** @type {string} */ name) => name === "execHosts" ? { handle: (/** @type {string} */ h) => h, get: () => ({ displayName: "Ubuntu-24.04" }) } : undefined };
    assert.deepEqual(runtime.remoteTerminalTarget(join(placeholder, "src")), { distro: "Ubuntu-24.04", linuxCwd: "/home/u/project/src" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
