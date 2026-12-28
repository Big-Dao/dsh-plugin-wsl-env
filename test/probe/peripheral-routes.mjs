#!/usr/bin/env node
/**
 * Real-host end-to-end probe for the plugin's three peripheral features plus
 * the functional side of `@` file references.
 *
 * `file-reference-9p.sh` measures 9p/ext4 latency; nothing exercised the
 * peripheral routes on a live host, where the differences from a stubbed
 * harness live (the host's authentication, its plugin-manager, wsl.exe). This
 * probe closes that with read-only calls only:
 *
 *   1. `GET /api/wsl-env/plugin-update` — the installed and running versions
 *      the live host reports must equal this checkout's `package.json`. The
 *      POST leg is a REAL upgrade and is never sent.
 *   2. `GET /api/wsl-env/policy?distro=<name>&detect=1` — the real toolchain
 *      cache detection through wsl.exe; the mount-level contract test's
 *      counterpart on a true host. Structure only: which caches exist on a
 *      given machine is not a contract.
 *   3. `POST /api/wsl-env/open-in-app` — ONLY the refusal branches, on the
 *      real route when it is reachable and otherwise in-process from `lib/`.
 *      The route has no dry-run form: every accepted path launches VS Code,
 *      so the probe only sends inputs the handler rejects BEFORE the launch
 *      seam. The mapping (`editorUri`) and the accepted-path branch (against a
 *      recording fake seam) are asserted in-process, so the happy path is
 *      covered without starting an editor.
 *   4. `@` file references — list a temp directory, read one file through the
 *      distro substrate (`DistroFs` over the real `agent/wsl-agent.sh`), and
 *      require a missing path to answer an error rather than hang.
 *
 * Authentication: the `/api` channel admits only the owner browser's signed
 * cookie, minted from the launch token the host prints in its `dsh web:` URL
 * (`--print-url`; the cloud gate captures it as `$webUrl`). Pass that URL as
 * `--url` (the `?token=` query is honoured) or the token alone with
 * `--token` / `DSH_WEB_TOKEN`; the probe exchanges it once (`GET /?token=…`)
 * and reuses the cookie. Without a token a reachable host answers 401: the
 * route steps then print `SKIP <name> — 401 unauthorized …`, the open-in-app
 * refusal checks fall back to the in-process handler, and the run ends with
 * `PERIPHERAL-ROUTES: SKIP <n> route(s) need host auth; <k> PASS` and exit 0.
 * That is a host security contract ("only the owner browser reaches `/api`"),
 * not a missing environment, so it is neither a failure nor a pass.
 *
 * An unreachable host (fetch refused / reset) prints
 * `PERIPHERAL-ROUTES: SKIP <reason>` and exits 0.
 *
 *   node test/probe/peripheral-routes.mjs --url <http://127.0.0.1:port[/?token=…]> --distro <name> [--token <launch token>]
 *
 * @module dsh-plugin-wsl/test/probe/peripheral-routes
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { encodeFsFrame, parseAgentLine } from "../../lib/agent-protocol.js";
import { DistroFs } from "../../lib/fsio-agent.js";
import { createOpenInAppHandler, editorUri, OPEN_IN_APP_PATH } from "../../lib/open-in-app.js";
import { PLUGIN_UPDATE_PATH } from "../../lib/plugin-update.js";
import { POLICY_PATH } from "../../lib/policy-route.js";
import { closeResident } from "../resident-close.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = fileURLToPath(new URL("../../agent/wsl-agent.sh", import.meta.url));
const AUTH_HINT = "pass the launch URL with ?token= (the cloud gate's \$webUrl from \"dsh web:\"), or --token";

/** @typedef {{ name: string, ok: boolean, detail: string, skipped?: boolean }} ProbeRow */
/** @typedef {{ installed?: unknown, running?: unknown, status?: unknown, updateSupported?: unknown, canUpdate?: unknown }} VersionView */
/** @typedef {{ distro?: unknown, detectedPresets?: unknown, detectedPaths?: unknown }} DetectReply */
/** @typedef {{ uri?: unknown }} AcceptedReply */
/** @typedef {{ method: string, headers: Record<string, string>, body?: string, want: number, name: string }} Refusal */

/**
 * Parse CLI arguments.
 * @param {string[]} argv - arguments after the script path.
 * @param {Record<string, string | undefined>} [env] - fallback environment.
 * @returns {{ origin: string, distro: string, token: string }} validated options.
 * @throws {Error} when a required option is missing or malformed.
 */
export function parseProbeArgs(argv, env = process.env) {
  let url = env.DSH_WEB_URL ?? "";
  let distro = env.DSH_WSL_ENV_DISTRO ?? env.DSH_WSL_DISTRO ?? "";
  let token = env.DSH_WEB_TOKEN ?? "";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = argv[index + 1];
    if (arg === "--url") {
      if (next === undefined) throw new Error("--url requires a URL");
      url = next;
      index += 1;
    } else if (arg === "--distro") {
      if (next === undefined) throw new Error("--distro requires a distro name");
      distro = next;
      index += 1;
    } else if (arg === "--token") {
      if (next === undefined) throw new Error("--token requires a launch token");
      token = next;
      index += 1;
    } else {
      throw new Error(`unknown argument "${arg ?? ""}"`);
    }
  }
  if (url.trim() === "") throw new Error("--url (or DSH_WEB_URL) is required");
  if (distro.trim() === "") throw new Error("--distro (or DSH_WSL_ENV_DISTRO) is required");
  const parsed = new URL(url.trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--url must be http(s), got ${parsed.protocol}`);
  }
  const fromUrl = parsed.searchParams.get("token") ?? "";
  return { origin: parsed.origin, distro: distro.trim(), token: (token.trim() || fromUrl) };
}

/**
 * Format an unknown thrown value cleanly.
 * @param {unknown} error - thrown value.
 * @returns {string} its message.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** @param {unknown} error @returns {boolean} whether the host could not be reached at all. */
const isUnreachable = (error) => error instanceof TypeError
  && /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH/u.test(messageOf(error));

/**
 * One probe run's accumulating report.
 */
class Report {
  constructor() {
    /** @type {ProbeRow[]} */
    this.rows = [];
  }
  /**
   * Print one verdict line as it settles and remember it.
   * @param {string} name - step name.
   * @param {boolean} ok - verdict.
   * @param {string} detail - evidence.
   */
  pass(name, ok, detail) {
    this.rows.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name} — ${detail}`);
  }
  /**
   * Record a step the host's auth contract kept from running.
   * @param {string} name - step name.
   * @param {string} detail - evidence.
   */
  skipAuth(name, detail) {
    this.rows.push({ name, ok: true, detail, skipped: true });
    console.log(`SKIP ${name} — ${detail}`);
  }
  /** @type {number} */
  get failed() { return this.rows.filter((row) => !row.ok).length; }
  /** @type {number} */
  get skippedAuth() { return this.rows.filter((row) => row.skipped === true).length; }
  /** @type {number} */
  get passed() { return this.rows.filter((row) => row.ok && row.skipped !== true).length; }
}

/**
 * Fetch one path on the host with the cookie, under a deadline.
 * @param {string} origin - the host origin.
 * @param {string} path - the route path (with query).
 * @param {{ cookie?: string, method?: string, headers?: Record<string, string>, body?: string }} [options]
 * @returns {Promise<Response>} the response.
 * @throws {TypeError} when the host is unreachable (the SKIP signal).
 */
async function call(origin, path, options = {}) {
  return fetch(`${origin}${path}`, {
    method: options.method ?? "GET",
    headers: { ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.headers ?? {}) },
    body: options.body,
    redirect: "manual",
    signal: AbortSignal.timeout(30_000),
  });
}

/**
 * Exchange the launch token for the host's session cookie.
 * @param {string} origin - the host origin.
 * @param {string} token - the launch token.
 * @returns {Promise<string | undefined>} the `name=value` cookie pair, or undefined.
 */
async function exchangeToken(origin, token) {
  const response = await call(origin, `/?token=${encodeURIComponent(token)}`);
  if (response.status !== 303) return undefined;
  const first = (response.headers.getSetCookie?.() ?? [])[0];
  return first?.split(";", 1)[0];
}

/**
 * Step 1: plugin-update, GET only. Never POST.
 * @param {Report} report - the accumulator.
 * @param {string} origin - the host origin.
 * @param {string} cookie - the session cookie (`name=value`), or empty for none.
 */
async function probePluginUpdate(report, origin, cookie) {
  const response = await call(origin, PLUGIN_UPDATE_PATH, { cookie });
  if (response.status === 401) {
    report.skipAuth("plugin-update", `401 unauthorized on GET ${PLUGIN_UPDATE_PATH} (${AUTH_HINT})`);
    return;
  }
  if (response.status !== 200) {
    report.pass("plugin-update", false, `GET ${PLUGIN_UPDATE_PATH} -> HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return;
  }
  const view = /** @type {VersionView} */ (await response.json());
  const expected = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  if (typeof view.installed !== "string" || typeof view.running !== "string") {
    report.pass("plugin-update", false, `reply lacks installed/running strings: ${JSON.stringify(view).slice(0, 200)}`);
  } else if (view.installed !== expected || view.running !== expected) {
    report.pass("plugin-update", false, `host reports installed=${view.installed} running=${view.running}, checkout is ${expected} (the host runs a different copy of the plugin)`);
  } else {
    report.pass("plugin-update", true, `installed=${view.installed} running=${view.running} == package.json ${expected}; status=${String(view.status)} updateSupported=${String(view.updateSupported)} canUpdate=${String(view.canUpdate)} (GET only, POST never sent)`);
  }
}

/**
 * Step 2: policy detect, read-only through wsl.exe.
 * @param {Report} report - the accumulator.
 * @param {string} origin - the host origin.
 * @param {string} cookie - the session cookie (`name=value`), or empty for none.
 * @param {string} distro - the distro to probe.
 * @returns {Promise<boolean>} whether the host admitted the request.
 */
async function probePolicyDetect(report, origin, cookie, distro) {
  const path = `${POLICY_PATH}?distro=${encodeURIComponent(distro)}&detect=1`;
  const response = await call(origin, path, { cookie });
  if (response.status === 401) {
    report.skipAuth("policy-detect", `401 unauthorized on GET ${path} (${AUTH_HINT})`);
    return false;
  }
  if (response.status !== 200) {
    report.pass("policy-detect", false, `detect -> HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    return true;
  }
  const detected = /** @type {DetectReply} */ (await response.json());
  /** @param {unknown} value @returns {boolean} */
  const strings = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string");
  const known = ["npm", "pnpm", "yarn", "cargo", "cache", "go"];
  if (detected.distro !== distro || !strings(detected.detectedPresets) || !strings(detected.detectedPaths)) {
    report.pass("policy-detect", false, `reply is not { distro, detectedPresets[], detectedPaths[] }: ${JSON.stringify(detected).slice(0, 200)}`);
  } else if (!/** @type {string[]} */ (detected.detectedPresets).every((id) => known.includes(id))) {
    report.pass("policy-detect", false, `unknown preset id(s): ${JSON.stringify(detected.detectedPresets)}`);
  } else {
    report.pass("policy-detect", true, `distro=${String(detected.distro)} detectedPresets=${JSON.stringify(detected.detectedPresets)} detectedPaths=${/** @type {string[]} */ (detected.detectedPaths).length} path(s); shape and preset ids valid`);
  }
  return true;
}

/** Every refusal the open-in-app handler issues before its launch seam. @type {Refusal[]} */
const REFUSALS = [
  { name: "method-not-allowed", method: "GET", headers: {}, body: undefined, want: 405 },
  { name: "content-type", method: "POST", headers: { "content-type": "text/plain" }, body: "{}", want: 415 },
  { name: "non-json-body", method: "POST", headers: { "content-type": "application/json" }, body: "{not json", want: 400 },
  { name: "path-not-string", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: 42 }), want: 400 },
  { name: "drive-letter", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "C:\\Users\\andy\\Projects" }), want: 400 },
  { name: "posix-path", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/home/andy/Projects" }), want: 400 },
  { name: "foreign-unc", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "\\\\server\\share\\dir" }), want: 400 },
];

/**
 * Step 3, route leg: the refusal branches on the real route. Each request is
 * one the handler rejects before `deps.launch` could be reached.
 * @param {Report} report - the accumulator.
 * @param {string} origin - the host origin.
 * @param {string} cookie - the session cookie (`name=value`), or empty for none.
 * @returns {Promise<boolean>} whether the host admitted the request.
 */
async function probeOpenInAppRoute(report, origin, cookie) {
  const first = await call(origin, OPEN_IN_APP_PATH, { cookie, method: "GET" });
  if (first.status === 401) {
    report.skipAuth("open-in-app/route", `401 unauthorized on ${OPEN_IN_APP_PATH} (${AUTH_HINT}); refusal branches run in-process below`);
    return false;
  }
  // The route is registered with `methods: ["POST"]`, so the host's exact-Fetch
  // dispatcher answers a GET with 404 before the handler's own 405 can run; the
  // handler-level 405 is asserted in-process below. On the wire, 404 is the
  // contract: a GET never reaches the launch seam either way.
  if (first.status === 404) {
    report.pass("open-in-app/route/get-not-registered", true, "GET -> HTTP 404 (the host refuses non-POST before the handler; 405 is covered in-process)");
  } else {
    report.pass("open-in-app/route/get-not-registered", false, `expected HTTP 404 for a GET on the POST-only route, got ${first.status}`);
  }
  for (const refusal of REFUSALS.slice(1)) {
    const response = await call(origin, OPEN_IN_APP_PATH, { cookie, method: refusal.method, headers: refusal.headers, ...(refusal.body === undefined ? {} : { body: refusal.body }) });
    const body = await response.text();
    if (response.status === refusal.want) {
      report.pass(`open-in-app/route/${refusal.name}`, true, `HTTP ${response.status} ${body.slice(0, 100)} (refused before the launch seam)`);
    } else {
      report.pass(`open-in-app/route/${refusal.name}`, false, `expected HTTP ${refusal.want}, got ${response.status}: ${body.slice(0, 200)}`);
    }
  }
  return true;
}

/**
 * Step 3, in-process legs: the pure mapping, and the handler (real module)
 * against a recording fake launch seam — the accepted branch without an editor.
 * @param {Report} report - the accumulator.
 */
function probeOpenInAppInProcess(report) {
  /** @type {[string, string | undefined][]} */
  const cases = [
    ["\\\\wsl.localhost\\Ubuntu\\home\\andy\\my proj", "vscode-remote://wsl%2BUbuntu/home/andy/my%20proj"],
    ["\\\\wsl$\\debian\\srv\\app", "vscode-remote://wsl%2Bdebian/srv/app"],
    ["\\\\wsl.localhost\\ubuntu", "vscode-remote://wsl%2Bubuntu/"],
    ["C:\\Users\\andy", undefined],
    ["/home/andy", undefined],
    ["\\\\server\\share\\dir", undefined],
    ["\\\\wsl.localhost\\ubuntu\\lone\ud800surrogate", undefined],
  ];
  for (const [input, expected] of cases) {
    const actual = editorUri(input);
    report.pass(`open-in-app/editorUri ${JSON.stringify(input)}`, actual === expected, actual === expected ? `-> ${actual}` : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  /** @type {string[]} */
  const launches = [];
  const handler = createOpenInAppHandler({ launch: async (uri) => { launches.push(uri); return "launched"; } });
  // Mirrors the wire: one Request per refusal with ITS OWN method and headers,
  // so the 405/415 branches are reached the same way the real route reaches them.
  /** @param {Refusal} refusal */
  const send = (refusal) => handler(new Request(`http://127.0.0.1${OPEN_IN_APP_PATH}`, {
    method: refusal.method,
    headers: refusal.headers,
    ...(refusal.body === undefined ? {} : { body: refusal.body }),
  }));
  /** @param {string | object} body */
  const post = (body) => send({ method: "POST", headers: { "content-type": "application/json" }, name: "post", want: 200, body: typeof body === "string" ? body : JSON.stringify(body) });
  return (async () => {
    for (const refusal of REFUSALS) {
      const response = await send(refusal);
      const ok = response.status === refusal.want;
      report.pass(`open-in-app/in-process/${refusal.name}`, ok, ok ? `HTTP ${response.status} ${(await response.text()).slice(0, 100)}` : `expected HTTP ${refusal.want}, got ${response.status}`);
    }
    report.pass("open-in-app/in-process/no-launch-on-refusal", launches.length === 0, launches.length === 0 ? `${REFUSALS.length} refusals, launch seam called 0 times` : `launch seam saw ${JSON.stringify(launches)}`);
    const accepted = await post({ path: "\\\\wsl.localhost\\Ubuntu\\home\\andy\\repo" });
    const payload = /** @type {AcceptedReply} */ (await accepted.json());
    const ok = accepted.status === 200 && payload.uri === "vscode-remote://wsl%2BUbuntu/home/andy/repo" && launches.length === 1;
    report.pass("open-in-app/in-process/accepted", ok, ok ? `HTTP 200 uri=${payload.uri}; fake seam received it (no editor started)` : `HTTP ${accepted.status} ${JSON.stringify(payload)}`);
  })();
}

/**
 * An agent-like transport backed by the real script. Inside a distro it is
 * `sh <script>` in a temp dir. From a Windows-side node (the hosted gate runs
 * this probe next to the Desktop, not inside the distro) `sh` on PATH is Git's
 * MSYS shell and the script sits on `/mnt/d` — the agent's startup snapshot of
 * its own script fails there ("cannot snapshot agent script"), so the script
 * is copied into the distro's /tmp first and launched through `wsl.exe --cd`.
 */
class ScriptAgent {
  /** @param {string} distro */
  constructor(distro) {
    this.windows = process.platform === "win32";
    this.distro = distro;
    if (this.windows) {
      const mk = spawnSync("wsl.exe", ["-d", distro, "--exec", "mktemp", "-d", "/tmp/wsl-peripheral-XXXXXX"], { encoding: "utf8" });
      if (mk.status !== 0) throw new Error(`cannot create a work dir in ${distro}: ${(mk.stderr ?? "").trim()}`);
      this.dir = mk.stdout.trim();
      const put = spawnSync("wsl.exe", ["-d", distro, "--exec", "sh", "-c", `cat > "${this.dir}/wsl-agent.sh"`], { input: readFileSync(SCRIPT), encoding: "utf8" });
      if (put.status !== 0) throw new Error(`cannot stage the agent script in ${distro}: ${(put.stderr ?? "").trim()}`);
      this.child = spawn("wsl.exe", ["-d", distro, "--cd", this.dir, "--exec", "sh", `${this.dir}/wsl-agent.sh`], { stdio: ["pipe", "pipe", "pipe"] });
    } else {
      this.dir = mkdtempSync(join(tmpdir(), "wsl-peripheral-"));
      this.child = spawn("sh", [SCRIPT], { stdio: ["pipe", "pipe", "pipe"], cwd: this.dir });
    }
    this.lines = createInterface({ input: this.child.stdout });
    /** @type {string[]} */
    this.queue = [];
    /** @type {Array<(line: string) => void>} */
    this.waiters = [];
    /** @type {Map<string, (line: string) => void>} */
    this.answers = new Map();
    /** @type {ReadonlySet<string>} */
    this.caps = new Set();
    this.protocolVersion = 0;
    this.n = 0;
    this.lines.on("line", (raw) => {
      // wsl.exe relays stdout with CRLF; the protocol is LF.
      const line = raw.replace(/\r$/u, "");
      const answer = this.answers.get(line.split("|")[1] ?? "");
      if (answer !== undefined && !line.startsWith("ACK|")) {
        this.answers.delete(line.split("|")[1] ?? "");
        answer(line);
        return;
      }
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queue.push(line);
    });
  }

  /** @returns {Promise<string>} the next protocol line. */
  nextLine() {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolveNext) => { this.waiters.push(resolveNext); });
  }

  async hello() {
    const message = parseAgentLine(await this.nextLine());
    if (message.type !== "hello") throw new Error(`agent did not greet: ${JSON.stringify(message)}`);
    this.protocolVersion = message.version;
  }

  /**
   * The `WslAgent.fs` shape over the script.
   * @param {{ op: string, args: string[], timeoutMs?: number }} request - the op and its wire arguments.
   * @returns {Promise<{exitCode: number, stdout: Buffer, stderr: Buffer, reason?: string}>} the settled projection.
   */
  async fs({ op, args, timeoutMs = 30_000 }) {
    const id = `p${this.n++}`;
    for (const line of encodeFsFrame({ id, op, args, timeoutMs })) this.child.stdin.write(`${line}\n`);
    const message = parseAgentLine(await new Promise((resolveAnswer) => { this.answers.set(id, resolveAnswer); }));
    if (message.type === "result") return { exitCode: message.exitCode, stdout: message.stdout, stderr: message.stderr };
    if (message.type === "fsError") return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(message.message), reason: message.reason };
    throw new Error(`unexpected answer for ${id}`);
  }

  /** @param {...string} parts @returns {string} a POSIX path under the work dir. */
  path(...parts) {
    return [this.dir, ...parts].join("/");
  }

  /**
   * Write a file under the work dir (through `wsl.exe` from a Windows host).
   * @param {...string} parts - the relative path; the last item is the content.
   * @returns {void}
   */
  write(...parts) {
    const content = /** @type {string} */ (parts.pop());
    const target = this.path(...parts);
    if (this.windows) {
      const put = spawnSync("wsl.exe", ["-d", /** @type {string} */ (this.distro ?? process.env.DSH_WSL_ENV_DISTRO), "--exec", "sh", "-c", `mkdir -p "$(dirname "${target}")" && cat > "${target}"`], { input: content, encoding: "utf8" });
      if (put.status !== 0) throw new Error(`cannot write ${target}: ${(put.stderr ?? "").trim()}`);
      return;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  async close() {
    await closeResident(this.child, this.dir);
    if (this.windows) spawnSync("wsl.exe", ["-d", /** @type {string} */ (this.distro ?? process.env.DSH_WSL_ENV_DISTRO), "--exec", "rm", "-rf", this.dir]);
  }
}

/**
 * Step 4: list, read and refuse through the distro substrate over the real
 * agent script. Scratch lives under the system temp dir and is removed.
 * @param {Report} report - the accumulator.
 * @param {string} distro - the distro name for the UNC identity.
 */
async function probeFileReferences(report, distro) {
  const agent = new ScriptAgent(distro);
  try {
    await agent.hello();
    const fs = new DistroFs({ agent: /** @type {import("../../lib/agent.js").WslAgent} */ (/** @type {unknown} */ (agent)), distro });
    const dir = agent.path("tree", "docs");
    const content = "peripheral-routes @ reference payload — 9f\n";
    agent.write("tree", "docs", "readme.txt", content);
    agent.write("tree", "top.txt", "top\n");

    const listed = (await fs.listChildren(await fs.resolveTarget(dir))).map((entry) => entry.name);
    report.pass("file-reference/list", JSON.stringify(listed) === JSON.stringify(["readme.txt"]), `list ${dir} -> ${JSON.stringify(listed)}`);

    const text = await fs.readWholeText(await fs.resolveTarget(`${dir}/readme.txt`));
    report.pass("file-reference/read", text === content, text === content ? `read ${Buffer.byteLength(text)} bytes through the agent; content identical` : `content mismatch: ${JSON.stringify(text)}`);

    const target = await fs.resolveTarget(`${dir}/missing.txt`);
    report.pass("file-reference/missing-resolve", target.targetKey.endsWith("missing.txt"), `resolveTarget on a missing path -> ${target.targetKey} (nearest real ancestor + suffix, no throw)`);

    const started = Date.now();
    const missing = await Promise.race([
      fs.stat(`${dir}/missing.txt`),
      new Promise((resolveRace) => { setTimeout(() => resolveRace("HANG"), 10_000).unref(); }),
    ]);
    report.pass("file-reference/missing-stat", missing === null, missing === null ? `stat missing.txt -> null in ${Date.now() - started} ms (error-class answer, no hang)` : `expected null, got ${JSON.stringify(missing)}`);
  } finally {
    await agent.close();
    if (!agent.windows) rmSync(agent.dir, { recursive: true, force: true });
  }
}

/**
 * Run the whole probe.
 * @param {{ origin: string, distro: string, token: string }} options - parsed options.
 * @returns {Promise<number>} the process exit code.
 */
export async function runPeripheralRoutes({ origin, distro, token }) {
  const report = new Report();
  console.log(`host:  ${origin}`);
  console.log(`distro: ${distro}`);

  let cookie;
  try {
    const probe = await call(origin, PLUGIN_UPDATE_PATH);
    if (probe.status === 401 && token.length > 0) {
      cookie = await exchangeToken(origin, token);
      console.log(`auth:  ${cookie === undefined ? "token exchange failed; routes will report 401" : "launch token exchanged for the session cookie"}`);
    } else {
      console.log(`auth:  ${probe.status === 401 ? "no launch token; routes will report 401 (SKIP)" : "none needed"}`);
    }
  } catch (error) {
    if (isUnreachable(error)) {
      console.log(`PERIPHERAL-ROUTES: SKIP host unreachable (${messageOf(error)})`);
      return 0;
    }
    throw error;
  }

  const session = cookie ?? "";
  await probePluginUpdate(report, origin, session);
  await probePolicyDetect(report, origin, session, distro);
  await probeOpenInAppRoute(report, origin, session);
  await probeOpenInAppInProcess(report);
  await probeFileReferences(report, distro);

  if (report.failed > 0) {
    console.log(`PERIPHERAL-ROUTES: FAIL ${report.failed} step(s) failed`);
    return 1;
  }
  if (report.skippedAuth > 0) {
    console.log(`PERIPHERAL-ROUTES: SKIP ${report.skippedAuth} route(s) need host auth; ${report.passed} PASS`);
    return 0;
  }
  console.log(`PERIPHERAL-ROUTES: PASS (${report.passed} steps)`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runPeripheralRoutes(parseProbeArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`peripheral-routes: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}
