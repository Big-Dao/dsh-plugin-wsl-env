/** @file Tests for resolveExecHostDistro: the one distro resolver every provider shares. */
import assert from "node:assert/strict";
import test from "node:test";
import { registerWslHost } from "../lib/environment-watch.js";
import { resolveExecHostDistro } from "../lib/provider-common.js";

test("resolveExecHostDistro prefers the registry over displayName and the handle convention", () => {
  const execHosts = {
    list: () => [
      { handle: "my-distro", displayName: "UbuntuDev" },
      { handle: "wsl-debian", displayName: "Debian" },
      { handle: "wsl-arch" },
    ],
  };
  /** @type {{ get: (name: string) => unknown }} */
  const ctx = { get: (name) => name === "execHosts" ? execHosts : undefined };
  assert.equal(resolveExecHostDistro(ctx, "my-distro"), "UbuntuDev", "without a registry the displayName heuristic stands in — a label, not a distro");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(resolveExecHostDistro(ctx, "my-distro"), "ubuntu", "the registry names the distro exactly");
  assert.equal(resolveExecHostDistro(ctx, "wsl-debian"), "Debian", "unregistered handles keep the displayName chain");
  assert.equal(resolveExecHostDistro(ctx, "wsl-arch"), "arch", "and the convention");
  assert.equal(resolveExecHostDistro({}, "local"), "", "a non-WSL host resolves to nothing");
});

