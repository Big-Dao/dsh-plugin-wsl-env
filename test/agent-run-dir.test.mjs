/**
 * Where the shell agent puts its private run directory when the host names
 * none (`DSH_AGENT_RUN_DIR` unset): the user's runtime dir if it is
 * writable, else the state dir, else /tmp.
 *
 * The candidate test used to be `mkdir -p -m 700 "$candidate/dsh-wsl"`, which
 * succeeds on a directory that already exists even where the filesystem is
 * read-only. A confined profile binds /run/user read-only, so a resident
 * launched without a private run dir picked the runtime dir, then died at
 * `mktemp` with EROFS — "cannot snapshot agent script" was what the hosted
 * substrate probe saw once the gate could see again (2026-12-16). The test is
 * the writability of the candidate, proven here with a mode-555 runtime dir.
 *
 *   node --test test/agent-run-dir.test.mjs
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SCRIPT = join(ROOT, "agent", "wsl-agent.sh");

/**
 * Start the script with the given environment and return its first HELLO or
 * ERR line, then shut it down.
 * @param {Record<string, string>} env - the environment, without PATH.
 * @returns {Promise<string>} the first protocol line.
 */
async function greet(env) {
  const child = spawn("sh", [SCRIPT], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  try {
    const line = await new Promise((resolveLine, reject) => {
      const lines = createInterface({ input: child.stdout });
      lines.once("line", resolveLine);
      child.once("exit", (code, signal) => reject(new Error(`exited ${code}/${signal}: ${child.stderr.read()?.toString().slice(0, 200) ?? ""}`)));
    });
    return String(line);
  } finally {
    child.stdin.write("SHUTDOWN\n");
    await new Promise((done) => {
      child.once("exit", done);
      setTimeout(done, 2000).unref();
    });
  }
}

const LINUX_ONLY = process.platform === "linux" ? false : "the shell agent needs a POSIX shell inside WSL (Windows resolves sh to Git's MSYS shell)";
test("a read-only runtime dir is skipped for the state dir, not picked and failed on", { skip: LINUX_ONLY }, async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-run-dir-"));
  try {
    const runtime = join(root, "runtime");
    const home = join(root, "home");
    mkdirSync(join(runtime, "dsh-wsl"), { recursive: true });
    mkdirSync(home, { recursive: true });
    chmodSync(join(runtime, "dsh-wsl"), 0o555);
    chmodSync(runtime, 0o555);
    const hello = await greet({ XDG_RUNTIME_DIR: runtime, HOME: home });
    assert.match(hello, /^HELLO\|wsl-agent\|/u, `the resident greeted instead of dying at mktemp: ${hello}`);
    assert.ok(readdirSync(join(home, ".local", "state", "dsh-wsl")).length === 0, "the shutdown swept the private dir it created under the state dir");
  } finally {
    chmodSync(join(root, "runtime", "dsh-wsl"), 0o755);
    chmodSync(join(root, "runtime"), 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a writable runtime dir is used", { skip: LINUX_ONLY }, async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-run-dir-"));
  try {
    const runtime = join(root, "runtime");
    const home = join(root, "home");
    mkdirSync(runtime, { recursive: true });
    mkdirSync(home, { recursive: true });
    const hello = await greet({ XDG_RUNTIME_DIR: runtime, HOME: home });
    assert.match(hello, /^HELLO\|wsl-agent\|/u);
    assert.ok(readdirSync(join(runtime, "dsh-wsl")).length === 0, "the private dir lived under the runtime dir and was swept");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
