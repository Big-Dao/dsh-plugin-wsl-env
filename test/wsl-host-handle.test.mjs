/** @file Tests for resolveWslHostHandle against registered handles of any shape. */
import assert from "node:assert/strict";
import test from "node:test";
import { resolveWslHostHandle } from "../lib/wsl-host-handle.js";

test("a registered custom handle resolves although it carries no wsl- prefix", () => {
  assert.deepEqual(resolveWslHostHandle("my-distro", ["wsl-ubuntu", "my-distro"]), { ok: true, handle: "my-distro" });
  assert.deepEqual(resolveWslHostHandle("My-Distro", ["my-distro"]), { ok: true, handle: "my-distro" }, "case-insensitive like the convention");
});

test("an unregistered name without the wsl- shape is still invalid", () => {
  const resolved = resolveWslHostHandle("local", ["wsl-ubuntu"]);
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.reason, "invalid");
});

test("an unregistered wsl- name is not-registered, never invalid", () => {
  const resolved = resolveWslHostHandle("wsl-debian", ["wsl-ubuntu"]);
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.reason, "not-registered");
});

