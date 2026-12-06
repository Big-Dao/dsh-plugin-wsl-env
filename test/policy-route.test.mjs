/**
 * Tests for `lib/policy-route.js`: GET policy, GET distro cache detection,
 * POST save/reset, validation & format error mapping, and Cordis route wiring.
 *
 *   node --test test/policy-route.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_POLICY,
  SECURITY_POSTURES,
  TOOLCHAIN_CACHE_PRESETS,
} from "../lib/policy-config.js";
import { POLICY_PATH, apply, createPolicyHandler } from "../lib/policy-route.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

test("createPolicyHandler serves GET policy, GET detect, and error codes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-policy-route-"));
  try {
    const patchPath = join(dir, "cordis.patch.yml");
    const handler = createPolicyHandler({
      patchPath,
      shippedPatchText: SHIPPED,
      distros: async () => ["Ubuntu", "Debian"],
      detectCaches: async (distro) => {
        if (distro === "Debian") throw new Error("distro offline");
        return { detectedPresets: ["npm", "pnpm"], detectedPaths: ["~/.npm", "~/.local/share/pnpm"] };
      },
    });

    const getRes = await handler(new Request(`http://harness${POLICY_PATH}`, { method: "GET" }));
    assert.equal(getRes.status, 200);
    const getBody = /** @type {import("../lib/policy-route.js").PolicyViewReply} */ (await getRes.json());
    assert.deepEqual(getBody.policy, DEFAULT_POLICY);
    assert.equal(getBody.posture, "standard");
    assert.equal(getBody.writable, true);
    assert.equal(getBody.hasOverrides, false);
    assert.equal(getBody.presets.caches.length, TOOLCHAIN_CACHE_PRESETS.length);
    assert.deepEqual(getBody.presets.postures, SECURITY_POSTURES);

    const detectOk = await handler(new Request(`http://harness${POLICY_PATH}?distro=Ubuntu&detect=1`, { method: "GET" }));
    assert.equal(detectOk.status, 200);
    assert.deepEqual(await detectOk.json(), {
      distro: "Ubuntu",
      detectedPresets: ["npm", "pnpm"],
      detectedPaths: ["~/.npm", "~/.local/share/pnpm"],
    });

    const detectMissingDistro = await handler(new Request(`http://harness${POLICY_PATH}?detect=1`, { method: "GET" }));
    assert.equal(detectMissingDistro.status, 400);

    const detectUnknown = await handler(new Request(`http://harness${POLICY_PATH}?distro=Arch&detect=1`, { method: "GET" }));
    assert.equal(detectUnknown.status, 400);

    const detectFail = await handler(new Request(`http://harness${POLICY_PATH}?distro=Debian&detect=1`, { method: "GET" }));
    assert.equal(detectFail.status, 502);

    const badMethod = await handler(new Request(`http://harness${POLICY_PATH}`, { method: "DELETE" }));
    assert.equal(badMethod.status, 405);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createPolicyHandler reports 502 when listing distros fails during detect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-policy-route-listfail-"));
  try {
    const handler = createPolicyHandler({
      patchPath: join(dir, "cordis.patch.yml"),
      shippedPatchText: SHIPPED,
      distros: async () => { throw new Error("wsl.exe missing"); },
      detectCaches: async () => ({ detectedPresets: [], detectedPaths: [] }),
    });
    const res = await handler(new Request(`http://harness${POLICY_PATH}?distro=Ubuntu&detect=1`, { method: "GET" }));
    assert.equal(res.status, 502);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createPolicyHandler validates POST writes, resets, oversized bodies, and JSON/YAML conflicts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-policy-post-"));
  try {
    const patchPath = join(dir, "cordis.patch.yml");
    writeFileSync(patchPath, "- id: ui-theme\n  config:\n    terminalFontFamily: Consolas\n", "utf8");
    const handler = createPolicyHandler({
      patchPath,
      shippedPatchText: SHIPPED,
      distros: async () => ["Ubuntu"],
      detectCaches: async () => ({ detectedPresets: [], detectedPaths: [] }),
    });

    const wrongType = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    }));
    assert.equal(wrongType.status, 415);

    const tooLarge = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(70_000) }),
    }));
    assert.equal(tooLarge.status, 413);

    const badJson = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad",
    }));
    assert.equal(badJson.status, 400);

    const nonObject = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "[]",
    }));
    assert.equal(nonObject.status, 400);

    const conflict = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ writableRoots: ["~/.ssh"], denyReads: ["~/.ssh"] }),
    }));
    assert.equal(conflict.status, 400);

    const saved = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        distro: "Ubuntu",
        sessionSandbox: "false",
        agentBackend: "shell",
        writableRoots: ["~/.npm"],
        denyReads: ["~/.ssh"],
        socketIsolation: "strict",
        interopVisibility: "masked",
        maskWindowsDrive: true,
        networkIsolation: "none",
      }),
    }));
    assert.equal(saved.status, 200);
    const savedBody = /** @type {import("../lib/policy-route.js").PolicySaveReply} */ (await saved.json());
    assert.equal(savedBody.ok, true);
    assert.equal(savedBody.restartHint, true);
    assert.equal(savedBody.posture, "custom");
    assert.equal(savedBody.policy.distro, "Ubuntu");
    assert.equal(savedBody.policy.sessionSandbox, "false");
    assert.equal(savedBody.policy.agentBackend, "shell");
    assert.deepEqual(savedBody.drifts, []);

    const onDisk = readFileSync(patchPath, "utf8");
    assert.match(onDisk, /terminalFontFamily: Consolas/);
    assert.match(onDisk, /networkIsolation: none/);
    assert.match(onDisk, /distro: Ubuntu/);
    assert.match(onDisk, /agentBackend: shell/);

    const mkdirOk = await createPolicyHandler({
      patchPath,
      shippedPatchText: SHIPPED,
      distros: async () => ["Ubuntu"],
      detectCaches: async () => ({ detectedPresets: [], detectedPaths: [] }),
      ensureWritableRoots: async (distro, paths) => {
        assert.equal(distro, "Ubuntu");
        assert.deepEqual(paths, ["~/.npm", "~/.cache"]);
        return { created: ["~/.npm"], existing: ["~/.cache"], rejected: [] };
      },
    })(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "mkdir", distro: "Ubuntu", paths: ["~/.npm", "~/.cache"] }),
    }));
    assert.equal(mkdirOk.status, 200);
    assert.deepEqual(await mkdirOk.json(), {
      ok: true,
      distro: "Ubuntu",
      created: ["~/.npm"],
      existing: ["~/.cache"],
      rejected: [],
    });

    const mkdirUnknown = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "mkdir", distro: "Arch", paths: ["~/.npm"] }),
    }));
    assert.equal(mkdirUnknown.status, 400);

    const mkdirEmpty = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "mkdir", distro: "Ubuntu", paths: [] }),
    }));
    assert.equal(mkdirEmpty.status, 400);

    const reset = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "reset" }),
    }));
    assert.equal(reset.status, 200);
    const resetBody = /** @type {import("../lib/policy-route.js").PolicySaveReply} */ (await reset.json());
    assert.deepEqual(resetBody.policy, DEFAULT_POLICY);
    assert.match(readFileSync(patchPath, "utf8"), /terminalFontFamily: Consolas/);

    writeFileSync(patchPath, '[{"id":"ui-theme"}]', "utf8");
    const badFormat = await handler(new Request(`http://harness${POLICY_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ writableRoots: ["~/.npm"] }),
    }));
    assert.equal(badFormat.status, 409);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apply registers /api/wsl-env/policy on ctx.connection.fetch using profileContext.patchPath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-policy-apply-"));
  try {
    const patchPath = join(dir, "cordis.patch.yml");
    /** @type {Array<{ path: string, methods: readonly string[], fetch: (req: Request) => Promise<Response> }>} */
    const registered = [];
    let disposed = false;
    /** @type {Array<() => void>} */
    const cleanups = [];
    /** @type {import("../lib/policy-route.js").PolicyRouteContext} */
    const ctx = {
      get: (/** @type {string} */ name) => (name === "profileContext" ? { patchPath } : undefined),
      inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: import("../lib/policy-route.js").PolicyRouteContext) => void} */ cb) => {
        if (!deps.includes("connection")) return;
        cb({
          connection: {
            fetch: {
              register: (/** @type {{ path: string, methods: readonly string[], requestBody: "buffered" | "streaming", fetch: (req: Request) => Promise<Response> }} */ route) => {
                registered.push(route);
                return () => { disposed = true; };
              },
            },
          },
          effect: (/** @type {() => () => void} */ fn) => { cleanups.push(fn()); },
        });
      },
    };
    apply(ctx, { wslPath: "wsl.exe" });
    assert.equal(registered.length, 1);
    assert.equal(registered[0]?.path, POLICY_PATH);
    assert.deepEqual(registered[0]?.methods, ["GET", "POST"]);
    const res = await registered[0]?.fetch(new Request(`http://harness${POLICY_PATH}`, { method: "GET" }));
    assert.equal(res?.status, 200);
    const applyBody = /** @type {import("../lib/policy-route.js").PolicyViewReply} */ (await res?.json());
    assert.equal(applyBody.patchPath, patchPath);
    for (const c of cleanups) c();
    assert.equal(disposed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
