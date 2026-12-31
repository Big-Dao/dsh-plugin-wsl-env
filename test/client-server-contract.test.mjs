/**
 * Real loopback HTTP contract tests connecting the real web client transport
 * (`client/shared.js`: `statusRequest`, `policyRequest`) with the real backend
 * route handlers (`lib/status.js` backed by real `scripts/doctor.mjs` + fakes,
 * and `lib/policy-route.js` backed by real `cordis.patch.yml` read/write).
 *
 * Ensures serialized JSON wire shapes, HTTP error mapping, status store
 * clearing, and YAML persistence never drift between server routes and client.
 *
 *   node --test test/client-server-contract.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { statusRequest, policyRequest } from "../client/shared.js";
import { createPolicyHandler, POLICY_PATH } from "../lib/policy-route.js";
import { createStatusHandler, STATUS_PATH } from "../lib/status.js";
import { bin, home, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOCTOR_SCRIPT = join(ROOT, "scripts", "doctor.mjs");
const SHIPPED_PATCH = readFileSync(join(ROOT, "cordis.patch.yml"), "utf8");

/**
 * Convert a Node IncomingMessage + URL into a Web Fetch `Request`.
 * @param {import("node:http").IncomingMessage} req
 * @param {string} baseUrl
 * @returns {Promise<Request>}
 */
async function toWebRequest(req, baseUrl) {
  /** @type {Buffer[]} */
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const method = req.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === "string") headers.set(k, v);
  }
  return new Request(`${baseUrl}${req.url ?? "/"}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

test("client statusRequest and policyRequest satisfy real loopback HTTP server routes", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "dsh-contract-"));
  const statusStorePath = join(scratch, "status.json");
  const patchPath = join(scratch, "cordis.patch.yml");
  const originalFetch = globalThis.fetch;

  const statusHandler = createStatusHandler({
    cacheMs: 15_000,
    timeoutMs: 60_000,
    statePath: statusStorePath,
    distros: async () => ["ubuntu"],
    running: async () => ["ubuntu"],
    runCli: async (argv) => {
      const res = spawnSync(
        process.execPath,
        [DOCTOR_SCRIPT, "--wsl", join(bin, "fake-wsl.mjs"), "--cmd", join(bin, "fake-cmd.mjs"), ...argv],
        {
          cwd: ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            DSH_HOME: home,
            FAKE_STATE_DIR: stateDir,
            DSH_WSL_DOCTOR_SETTLE_MS: "0",
            DSH_WSL_DOCTOR_SEAM: "1",
          },
        },
      );
      if (res.status !== 0 && res.status !== 1) {
        throw new Error(`doctor exited ${res.status}: ${res.stderr}`);
      }
      return res.stdout;
    },
  });

  const policyHandler = createPolicyHandler({
    patchPath,
    shippedPatchText: SHIPPED_PATCH,
    distros: async () => ["ubuntu"],
    detectCaches: async () => ({ detectedPresets: ["npm"], detectedPaths: ["~/.npm"] }),
  });

  let baseUrl = "";
  const server = createServer(async (req, res) => {
    try {
      const webReq = await toWebRequest(req, baseUrl);
      const url = new URL(webReq.url);
      let webRes;
      if (url.pathname === STATUS_PATH) webRes = await statusHandler(webReq);
      else if (url.pathname === POLICY_PATH) webRes = await policyHandler(webReq);
      else webRes = new Response("not found", { status: 404 });

      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await webRes.arrayBuffer()));
    } catch (error) {
      console.error("test proxy failed:", error);
      res.statusCode = 500;
      res.end("test proxy failed");
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");
  baseUrl = `http://127.0.0.1:${addr.port}`;

  globalThis.fetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const target = raw.startsWith("/") ? `${baseUrl}${raw}` : raw;
    return originalFetch(target, init);
  };

  try {
    // 1. Status list + real doctor quick diagnosis + DELETE clear over real HTTP
    const listReply = await statusRequest("");
    assert.deepEqual(listReply.distros, ["ubuntu"]);
    assert.deepEqual(listReply.cached, []);

    const diagReply = /** @type {import("../lib/status.js").DistroStatusView} */ (await statusRequest("?distro=ubuntu"));
    assert.equal(diagReply.distro, "ubuntu");
    assert.equal(diagReply.verdict, "ready");
    assert.equal(diagReply.cached, false);
    assert.ok(Array.isArray(diagReply.checks) && diagReply.checks.some((c) => c.id === "host.platform"));
    assert.ok(Array.isArray(diagReply.failures) && diagReply.failures.length === 0);
    assert.ok(Array.isArray(diagReply.warnings));
    assert.equal(typeof diagReply.counts?.ok, "number");

    const delReply = /** @type {{ cleared?: number }} */ (await statusRequest("?distro=ubuntu", "DELETE"));
    assert.equal(delReply.cleared, 1);

    // 2. Policy GET -> POST save balanced -> GET verify persisted -> POST reset -> POST invalid 400
    const initialPolicy = /** @type {import("../lib/policy-route.js").PolicyViewReply} */ (await policyRequest(""));
    assert.equal(initialPolicy.posture, "standard");
    assert.equal(initialPolicy.writable, true);
    assert.equal(initialPolicy.hasOverrides, false);
    assert.ok(initialPolicy.presets.caches.length > 0);

    const savedReply = /** @type {import("../lib/policy-route.js").PolicySaveReply} */ (await policyRequest("", "POST", undefined, {
      ...initialPolicy.policy,
      socketIsolation: "session-bus",
      writableRoots: ["~/.npm"],
      expectedRevision: initialPolicy.revision,
    }));
    assert.equal(savedReply.ok, true);
    assert.equal(savedReply.posture, "balanced");
    assert.equal(savedReply.hasOverrides, true);
    assert.equal(savedReply.restartHint, true);
    assert.notEqual(savedReply.revision, initialPolicy.revision, "the save returns the new file revision");

    const reloaded = /** @type {import("../lib/policy-route.js").PolicyViewReply} */ (await policyRequest(""));
    assert.equal(reloaded.posture, "balanced");
    assert.equal(reloaded.policy.socketIsolation, "session-bus");
    assert.deepEqual(reloaded.policy.writableRoots, ["~/.npm"]);
    assert.equal(reloaded.revision, savedReply.revision, "GET reports the revision the client must echo");

    const resetReply = /** @type {import("../lib/policy-route.js").PolicySaveReply} */ (await policyRequest("", "POST", undefined, {
      action: "reset",
      expectedRevision: reloaded.revision,
    }));
    assert.equal(resetReply.ok, true);
    assert.equal(resetReply.posture, "standard");
    assert.equal(resetReply.hasOverrides, false);

    // A stale revision is refused with 409 and leaves the file untouched.
    await assert.rejects(
      () => policyRequest("", "POST", undefined, {
        ...initialPolicy.policy,
        expectedRevision: reloaded.revision,
      }),
      /changed since it was loaded/iu,
    );
    const afterStale = /** @type {import("../lib/policy-route.js").PolicyViewReply} */ (await policyRequest(""));
    assert.equal(afterStale.revision, resetReply.revision, "a refused stale write leaves the file revision unchanged");
    assert.equal(afterStale.hasOverrides, false, "a refused stale write changes nothing");

    await assert.rejects(
      () => policyRequest("", "POST", undefined, {
        ...initialPolicy.policy,
        denyReads: ["relative/path"],
        expectedRevision: resetReply.revision,
      }),
      Error,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    rmSync(scratch, { recursive: true, force: true });
    disposeDoctorFixture();
  }
});
