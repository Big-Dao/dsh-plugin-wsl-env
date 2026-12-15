/**
 * P1.1 spike: boot the official environment registry and run one `define`
 * function through a staged daemon over stdio. The production transport will
 * start the same daemon through wsl.exe + bwrap + scope; this in-distro run
 * proves the registry protocol and the daemon first.
 *
 *   node test/probe/environment-wsl-spike.mjs [--confined]
 *
 * Not part of any gate: it is the go/no-go experiment for environment-wsl.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";

const require = createRequire(import.meta.url);
const envDir = dirname(require.resolve("@deepseek-ai/dsh-exec-host/package.json"));
const zodEntry = require.resolve("zod", { paths: [envDir] });
const { z } = await import(pathToFileURL(zodEntry).href);

const daemonPath = require.resolve("@deepseek-ai/dsh-exec-host/daemon.js");
const bytes = readFileSync(daemonPath);
const digest = createHash("sha256").update(bytes).digest("hex");
const dir = join("/tmp", "dsh-p11", digest);
mkdirSync(dir, { recursive: true });
const staged = join(dir, "daemon.js");
writeFileSync(staged, bytes);
chmodSync(staged, 0o755);
console.log("staged daemon:", staged, "sha256:", digest.slice(0, 12));

const confined = process.argv.includes("--confined");
const workspace = process.cwd();

/**
 * @typedef {{ text: string }} EchoArgs
 * @typedef {{ path: string }} EscapeArgs
 */

/** @type {Set<import("node:child_process").ChildProcess>} */
const children = new Set();

/**
 * Open a channel to a fresh daemon process (optionally inside bwrap).
 * @returns {import("@deepseek-ai/dsh-exec-host").ExecHostChannel} the channel.
 */
function openChannel() {
  const argv = confined
    ? ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
       "--die-with-parent", "--bind", "/tmp", "/tmp", "--bind", workspace, workspace,
       "--", process.execPath, staged, "serve", "--stdio"]
    : [process.execPath, staged, "serve", "--stdio"];
  const child = spawn(confined ? "bwrap" : process.execPath, confined ? argv.slice(1) : argv.slice(1), {
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  console.error("[spike] spawned daemon", child.pid, "confined:", confined);
  /** @type {Buffer[]} */
  const stderr = [];
  child.stderr.on("data", (chunk) => { stderr.push(chunk); process.stderr.write(chunk); });
  child.on("error", (error) => console.error("[spike] daemon spawn error:", error));
  child.on("exit", (code, signal) => console.error("[spike] daemon exit:", code, signal));
  /** @type {Promise<Error>} */
  const ended = new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      const tail = Buffer.concat(stderr).toString("utf8").trim().slice(-300);
      resolve(new Error(`daemon exited with ${signal ?? `code ${code}`}${tail.length > 0 ? `: ${tail}` : ""}`));
    });
    child.on("error", (error) => resolve(error));
  });
  return {
    input: child.stdout,
    output: child.stdin,
    security: { kind: "authenticated-transport" },
    ended,
    close: () => child.kill("SIGTERM"),
  };
}

const ctx = new Context();
console.error("[spike] booting registry");
ctx.plugin(ExecHostRegistry);
await new Promise((resolve) => setTimeout(resolve, 100));
const handle = ctx.execHosts.handle("wsl-ubuntu");
ctx.execHosts.register({ handle, displayName: "ubuntu" }, { open: async () => openChannel() });
console.error("[spike] registered:", handle, "confined:", confined, "list:", JSON.stringify(ctx.execHosts.list()));

const run = ctx.execHosts.define(async (/** @type {EchoArgs} */ { text }, env) => {
  console.error("[spike] function running in daemon");
  const result = await env.exec(["sh", "-c", `printf '%s' ${text}`]);
  const written = await env.fs.readFile("/etc/hostname", "utf8");
  return { out: result.stdout, code: result.exitCode, hostname: written.trim().length > 0 };
}, {
  result: z.object({ out: z.string(), code: z.number().nullable(), hostname: z.boolean() }),
  handlers: {},
});

try {
  console.error("[spike] calling run");
  const result = await Promise.race([
    run(handle, { text: "p1.1" }, { signal: AbortSignal.timeout(20000) }),
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error("run did not settle within 25s")), 25000)),
  ]);
  console.log("RUN RESULT:", JSON.stringify(result));
  if (confined) {
    const escape = ctx.execHosts.define(async (/** @type {EscapeArgs} */ { path }, env) => {
      await env.fs.writeFile(path, "x");
      return { wrote: true };
    }, {
      result: z.object({ wrote: z.boolean() }),
      handlers: {},
    });
    try {
      await escape(handle, { path: join(process.env.HOME ?? "/home", "p11-escape.txt") }, { signal: AbortSignal.timeout(15000) });
      console.log("CONFINEMENT: FAIL — a write outside the workspace succeeded");
      process.exitCode = 1;
    } catch (error) {
      console.log("CONFINEMENT: PASS —", error instanceof Error ? error.message.slice(0, 140) : String(error));
    }
  }
  console.log("SPIKE: PASS");
} catch (error) {
  console.error("SPIKE: FAIL —", error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  process.exitCode = 1;
} finally {
  for (const child of children) {
    try { child.kill("SIGTERM"); } catch {}
  }
  process.exit(process.exitCode ?? 0);
}
