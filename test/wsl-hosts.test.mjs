/** @file Tests for the WSL execution-host registry and its shared queries. */
import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";
import { isConfinedWslHandle, registerWslHost, WSL_HOSTS_SYMBOL } from "../lib/environment-watch.js";
import { unwrapCordisTarget } from "../lib/facade-method-stack.js";
import { isWslHost, wslHostDistro, wslHostHandles } from "../lib/wsl-hosts.js";

/** A bare `execHosts` object listing `handles`, as the route filters read it. */
function fakeExecHosts(handles = ["wsl-ubuntu", "local"]) {
  return { list: () => handles.map((handle) => ({ handle })) };
}
const faceOf = (/** @type {object} */ execHosts) => ({ get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined });

test("registerWslHost refcounts a handle and the record leaves with its last release", () => {
  const execHosts = fakeExecHosts();
  const releaseA = registerWslHost(execHosts, "my-distro", "ubuntu");
  const releaseB = registerWslHost(execHosts, "my-distro", "debian");
  assert.ok(releaseA && releaseB);
  const ctx = faceOf(execHosts);
  assert.equal(wslHostDistro(ctx, "my-distro"), "debian", "the later registration names the distro");
  releaseA();
  assert.equal(wslHostDistro(ctx, "my-distro"), "debian", "one release leaves the other registration");
  releaseB();
  assert.equal(wslHostDistro(ctx, "my-distro"), undefined, "the last release removes the record");
  assert.equal(WSL_HOSTS_SYMBOL in unwrapCordisTarget(execHosts), false, "an empty registry deletes itself");
});

test("registerWslHost answers undefined for an object that cannot carry the registry", () => {
  assert.equal(registerWslHost(Object.freeze(fakeExecHosts()), "my-distro", "ubuntu"), undefined);
});

test("isWslHost recognises a registered custom handle and keeps the wsl- convention and confined marks as fallbacks", () => {
  const execHosts = fakeExecHosts();
  const ctx = faceOf(execHosts);
  assert.equal(isWslHost(ctx, "wsl-ubuntu"), true, "convention spelling without a registry");
  assert.equal(isWslHost(ctx, "my-distro"), false, "an unregistered custom handle is foreign");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(isWslHost(ctx, "my-distro"), true, "a registered custom handle");
  assert.equal(isWslHost(ctx, "local"), false, "a non-WSL host stays foreign");
});

test("a broken or absent context degrades to the convention, never to a throw", () => {
  assert.equal(wslHostDistro(undefined, "wsl-ubuntu"), undefined);
  assert.equal(wslHostDistro({}, "wsl-ubuntu"), undefined);
  assert.equal(wslHostDistro({ get() { throw new Error("no ctx"); } }, "wsl-ubuntu"), undefined);
  assert.equal(isWslHost({ get() { throw new Error("no ctx"); } }, "wsl-ubuntu"), true, "the convention fallback survives a broken context");
  assert.equal(isWslHost({ get() { throw new Error("no ctx"); } }, "my-distro"), false);
});

test("wslHostHandles unions the registry with the wsl- entries of list()", () => {
  const execHosts = fakeExecHosts();
  const ctx = faceOf(execHosts);
  assert.deepEqual(wslHostHandles(ctx), ["wsl-ubuntu"], "a listed non-WSL host is not a WSL handle");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.deepEqual(wslHostHandles(ctx), ["my-distro", "wsl-ubuntu"]);
  assert.deepEqual(wslHostHandles({ get() { throw new Error("no ctx"); } }), []);
});

test("the registry works through a cordis-wrapped execHosts service", async () => {
  const ctx = new Context();
  ctx.plugin(ExecHostRegistry);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const release = registerWslHost(ctx.execHosts, "my-distro", "ubuntu");
  assert.ok(release);
  try {
    assert.equal(isConfinedWslHandle(ctx.execHosts, "my-distro"), false, "registration is not confinement");
    assert.equal(isWslHost(ctx, "my-distro"), true);
    assert.equal(wslHostDistro(ctx, "my-distro"), "ubuntu");
  } finally {
    release();
    await ctx.fiber.dispose();
  }
});
