/**
 * Regression suite for issue #174 (P2/P3) hardening:
 *
 *  - shell agent defense in depth: find operand injection, strict octal modes,
 *    private mktemp EXEC stdin, strict FSB validation, separate worker stderr,
 *    EXIT trap status preservation, short staging temp names, FIFO hinted-read
 *    refusal, portable output capture without GNU dd byte flags and physical
 *    list canonicalization matching the native agent;
 *  - WslAgent lifecycle edges: cancelled queued requests never arm the
 *    watchdog or fire onAck, SHUTDOWN waits at a frame boundary, and the tail
 *    of an overlong frame is discarded;
 *  - native-verdict clears an outage suspicion when both entries fail;
 *  - agent-confined refuses symlinked roots before mkdir and re-checks every
 *    (re)start.
 *
 *   node --test test/agent-hardening-174.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AGENT_NAME, PROTOCOL_VERSION, encodeExecFrame, encodeFsbFrame, encodeFsFrame, parseAgentLine } from "../lib/agent-protocol.js";
import { freshNativeVerdict, NATIVE_DEMOTION_MS, nativeEntryAllowed, recordStart } from "../lib/native-verdict.js";
import { confinedAgent, resetConfinedAgents, spawnChecklistScript } from "../lib/agent-confined.js";
import { configureAgentBackend } from "../lib/native-agent.js";
import { closeResident } from "./resident-close.mjs";
import { swallowStdinErrors } from "./child-lifecycle.mjs";

const SCRIPT = fileURLToPath(new URL("../agent/wsl-agent.sh", import.meta.url));
const POSIX = process.platform !== "win32";
const SKIP_POSIX = POSIX ? false : "a POSIX shell host is required";

/** @typedef {import("../lib/agent-protocol.js").AgentMessage} AgentMessage */

/** One live shell agent over the real protocol, optionally in a chosen cwd. */
class ShellAgent {
  /**
   * @param {{ env?: Record<string, string>, cwd?: string }} [options] - process knobs.
   */
  constructor({ env = {}, cwd } = {}) {
    this.dir = mkdtempSync(join(tmpdir(), "wsl-agent-174-"));
    this.child = spawn("sh", [SCRIPT], {
      cwd: cwd ?? this.dir,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });
    swallowStdinErrors(this.child);
    this.lines = createInterface({ input: this.child.stdout });
    /** @type {string[]} */
    this.queue = [];
    /** @type {Array<(line: string) => void>} */
    this.waiters = [];
    this.n = 0;
    this.lines.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queue.push(line);
    });
  }

  /**
   * @param {number} [ms] - wait bound.
   * @returns {Promise<string>} the next protocol line.
   */
  nextLine(ms = 5000) {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(new Error("timed out waiting for a protocol line"));
      }, ms);
      timer.unref();
      /** @param {string} line */
      const waiter = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
      this.waiters.push(waiter);
    });
  }

  /** @returns {Promise<string>} the HELLO line after asserting its shape. */
  async hello() {
    const line = await this.nextLine();
    const message = /** @type {import("../lib/agent-protocol.js").HelloMessage} */ (parseAgentLine(line));
    assert.equal(message.type, "hello");
    assert.equal(message.name, AGENT_NAME);
    assert.equal(message.version, PROTOCOL_VERSION);
    const expected = createHash("sha256").update(readFileSync(SCRIPT)).digest("hex");
    assert.equal(message.digest, expected);
    return line;
  }

  /** @param {string[]} lines - raw protocol lines without terminators. */
  sendRaw(lines) {
    this.child.stdin.write(`${lines.join("\n")}\n`);
  }

  /**
   * @param {string} op - FS op.
   * @param {string[]} args - raw wire arguments.
   * @returns {Promise<AgentMessage>} the matching result or structured refusal.
   */
  async call(op, args) {
    const id = `t${this.n++}`;
    this.sendRaw(encodeFsFrame({ id, op, args, timeoutMs: 30000 }));
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await this.nextLine()));
      if ((message.type === "result" || message.type === "fsError") && message.id === id) return message;
    }
  }

  /**
   * @param {string[]} argv - command argv.
   * @param {{ maxOutputBytes?: number }} [options] - capture knobs.
   * @returns {Promise<import("../lib/agent-protocol.js").ResultMessage>} the RES.
   */
  async exec(argv, { maxOutputBytes = 0 } = {}) {
    const id = `x${this.n++}`;
    this.sendRaw(encodeExecFrame({ id, cwd: this.dir, argv, timeoutMs: 30000, maxOutputBytes }));
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await this.nextLine()));
      if (message.type === "result" && message.id === id) return message;
      if (message.type === "agentError" && message.id === id) throw new Error(message.message);
    }
  }

  async close() {
    await closeResident(this.child, this.dir);
  }
}

/**
 * @param {AgentMessage} message - result or FSERR.
 * @returns {void}
 */
const assertFsOk = (message) => {
  if (message.type === "fsError") assert.fail(`FS refused (${message.reason}): ${message.message}`);
  assert.equal(message.type, "result");
  assert.equal(message.exitCode, 0, `FS op failed: ${message.stderr.toString("utf8")}`);
};

/**
 * @param {AgentMessage} message - expected FSERR.
 * @param {string} reason - expected reason token.
 * @returns {string} the decoded message.
 */
const assertFsError = (message, reason) => {
  assert.equal(message.type, "fsError", `expected FSERR ${reason}, got ${message.type}`);
  assert.equal(message.reason, reason);
  return message.message;
};

test("native verdict clears an outage suspicion and resets a stale demotion", () => {
  const outage = freshNativeVerdict();
  recordStart(outage, { ok: false, native: true }, 1_000);
  assert.equal(nativeEntryAllowed(outage, 1_000), false, "a native failure is suspected first");
  recordStart(outage, { ok: false, native: false }, 2_000);
  assert.deepEqual(outage, { suspect: false, demotedUntil: 0 }, "both entries failing is an outage, not a native verdict");
  assert.equal(nativeEntryAllowed(outage, 2_000), true, "native is tried again as soon as the distro recovers");

  const broken = freshNativeVerdict();
  recordStart(broken, { ok: false, native: true }, 3_000);
  recordStart(broken, { ok: true, native: false }, 4_000);
  assert.deepEqual(broken, { suspect: false, demotedUntil: 4_000 + NATIVE_DEMOTION_MS });
  assert.equal(nativeEntryAllowed(broken, 4_000 + NATIVE_DEMOTION_MS - 1), false);
  recordStart(broken, { ok: true, native: true }, 5_000);
  assert.deepEqual(broken, { suspect: false, demotedUntil: 0 }, "a working native start clears the demotion window too");
  assert.equal(nativeEntryAllowed(broken, 5_000), true);

  const shellOnly = freshNativeVerdict();
  recordStart(shellOnly, { ok: false, native: false }, 6_000);
  assert.deepEqual(shellOnly, { suspect: false, demotedUntil: 0 });
});

test("confined checklist refuses symlinks before mkdir and re-verifies each start", { skip: SKIP_POSIX }, async (t) => {
  const script = spawnChecklistScript("/home/u/ws");
  const preCheck = script.indexOf('[ ! -L "$1" ]');
  const mkdir = script.indexOf('mkdir -p -- "$1"');
  assert.ok(preCheck >= 0 && preCheck < mkdir, "the symlink guard runs before mkdir -p");
  assert.ok(script.indexOf('[ ! -L "$1" ]', mkdir) > mkdir, "and again after mkdir -p");

  const root = mkdtempSync(join(tmpdir(), "wsl-confined-174-"));
  try {
    const real = join(root, "real");
    mkdirSync(real);
    const ok = spawnSync("sh", ["-c", script, "sh", real], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);

    const link = join(root, "link");
    symlinkSync(real, link);
    const linked = spawnSync("sh", ["-c", script, "sh", link], { encoding: "utf8" });
    assert.equal(linked.status, 1);
    assert.equal(linked.stderr.trim(), "workspace-symlink");

    const danglingTarget = join(root, "missing-target");
    const dangling = join(root, "dangling");
    symlinkSync(danglingTarget, dangling);
    const refused = spawnSync("sh", ["-c", script, "sh", dangling], { encoding: "utf8" });
    assert.equal(refused.status, 1);
    assert.equal(refused.stderr.trim(), "workspace-symlink", "a dangling symlink is named as a symlink, not workspace-root");
    assert.equal(existsSync(danglingTarget), false, "mkdir never followed the link");

    await t.test("prepare runs the checklist again on a later start", async () => {
      const fakeWsl = join(root, "fake-wsl");
      const log = join(root, "wsl.log");
      writeFileSync(fakeWsl, `#!/bin/sh\nprintf 'CALL\\n' >> '${log}'\nexit 0\n`, { mode: 0o755 });
      chmodSync(fakeWsl, 0o755);
      resetConfinedAgents();
      configureAgentBackend("shell");
      try {
        const agent = confinedAgent({
          distro: "ubuntu",
          wslPath: fakeWsl,
          policy: { mode: "workspace-write", workspaceRoot: join(root, "ws") },
        });
        assert.equal(typeof agent.prepare, "function");
        await agent.prepare?.();
        await agent.prepare?.();
        const lines = readFileSync(log, "utf8").trim().split("\n").filter((line) => line.length > 0);
        assert.equal(lines.length, 2, "each start re-verifies the workspace instead of reusing the first success");
      } finally {
        configureAgentBackend("auto");
        resetConfinedAgents();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("shell agent keeps hostile relative find operands as paths", { skip: SKIP_POSIX }, async () => {
  const agent = new ShellAgent();
  try {
    await agent.hello();
    for (const name of ["-delete", "!", "-o", "-printf"]) {
      writeFileSync(join(agent.dir, name), `body-${name}`);
    }
    mkdirSync(join(agent.dir, "("));
    writeFileSync(join(agent.dir, "(", "inside.txt"), "inside");
    for (const name of ["-delete", "!", "-o", "-printf"]) {
      const stat = await agent.call("lstat", [name]);
      assertFsOk(stat);
      assert.equal(stat.type === "result" ? stat.stdout.toString("utf8").split("\t")[0] : "", "f", `${name} stats as a file`);
      const read = await agent.call("read", [name, "0", "64"]);
      assertFsOk(read);
      assert.equal(read.type === "result" ? read.stdout.toString("utf8") : "", `body-${name}`, `${name} read stays on its own file`);
    }
    const list = await agent.call("list", ["("]);
    assertFsOk(list);
    const listed = list.type === "result" ? list.stdout.toString("utf8").split("\0").filter((record) => record.length > 0) : [];
    assert.equal(listed.length, 1, "the directory named ( is listed through the physical path");
    assert.match(listed[0] ?? "", /\/inside\.txt$/);
    assert.equal(existsSync(join(agent.dir, "-printf")), true, "find never interpreted a hostile name as an expression");
  } finally {
    await agent.close();
  }
});

test("shell agent validates chmod-style modes strictly", { skip: SKIP_POSIX }, async () => {
  const agent = new ShellAgent();
  try {
    await agent.hello();
    const target = join(agent.dir, "bad-mode.txt");
    for (const mode of ["07777", "77777", "644; rm -rf /", "+x", "888"]) {
      const refused = await agent.call("write", [target, mode, "no-replace", "-", "x"]);
      assert.match(assertFsError(refused, "io"), /invalid mode/);
      assert.equal(existsSync(target), false, `mode ${mode} published nothing`);
    }
    const good = await agent.call("write", [target, "0755", "no-replace", "-", "ok"]);
    assertFsOk(good);
    const stat = await agent.call("stat", [target]);
    assertFsOk(stat);
    assert.equal(stat.type === "result" ? stat.stdout.toString("utf8").split("\t")[1] : "", "755");

    const source = join(agent.dir, "mode-src.txt");
    writeFileSync(source, "body");
    const destination = join(agent.dir, "mode-dst.txt");
    const refused = await agent.call("move", [source, destination, "07777", "replace", "-", "-"]);
    assert.match(assertFsError(refused, "io"), /invalid mode/);
    assert.equal(readFileSync(source, "utf8"), "body");
    assert.equal(existsSync(destination), false);
    const moved = await agent.call("move", [source, destination, "0644", "replace", "-", "-"]);
    assertFsOk(moved);
    const statMoved = await agent.call("stat", [destination]);
    assertFsOk(statMoved);
    assert.equal(statMoved.type === "result" ? statMoved.stdout.toString("utf8").split("\t")[1] : "", "644");
  } finally {
    await agent.close();
  }
});

test("EXEC stdin is staged in a private mktemp file independent of the request id", { skip: SKIP_POSIX }, async () => {
  const agent = new ShellAgent();
  try {
    await agent.hello();
    const weirdId = "../escape/req id";
    const payload = Buffer.from("stdin-through-mktemp");
    agent.sendRaw(encodeExecFrame({ id: weirdId, cwd: agent.dir, argv: ["cat"], timeoutMs: 30000, stdin: payload }));
    /** @type {import("../lib/agent-protocol.js").ResultMessage | undefined} */
    let result;
    for (;;) {
      const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
      if (message.type === "result" && message.id === weirdId) {
        result = message;
        break;
      }
    }
    assert.equal(result.stdout.toString("utf8"), payload.toString("utf8"));
    assert.equal(result.exitCode, 0);
    const ping = await agent.call("stat", [agent.dir]);
    assertFsOk(ping);
  } finally {
    await agent.close();
  }
});

test("shell agent refuses malformed FSB records without executing a partial batch", { skip: SKIP_POSIX }, async () => {
  /** @type {Array<{ label: string, build: (id: string, target: string) => string[] }>} */
  const cases = [
    {
      label: "non-OP record",
      build: (/** @type {string} */ id, /** @type {string} */ target) => {
        const lines = encodeFsbFrame({
          id,
          ops: [
            { op: "write", args: [target, "-", "replace", "-", "replacement"] },
            { op: "stat", args: ["/"] },
          ],
        });
        const index = lines.findIndex((line) => line.startsWith("OP|stat|"));
        lines[index] = "BAD|stat|1";
        return lines;
      },
    },
    {
      label: "non-numeric nargs",
      build: (id, target) => {
        const lines = encodeFsbFrame({
          id,
          ops: [
            { op: "write", args: [target, "-", "replace", "-", "replacement"] },
            { op: "stat", args: ["/"] },
          ],
        });
        const index = lines.findIndex((line) => line.startsWith("OP|stat|"));
        lines[index] = "OP|stat|many";
        return lines;
      },
    },
    {
      label: "per-op nargs over 4096",
      build: (id) => [`FSB|${id}|0|1`, "OP|stat|4097"],
    },
    {
      label: "invalid base64 argument",
      build: (id) => [`FSB|${id}|0|1`, "OP|stat|1", "not-base64!!!"],
    },
  ];
  let serial = 0;
  for (const item of cases) {
    const agent = new ShellAgent();
    try {
      await agent.hello();
      serial += 1;
      const id = `bad${serial}`;
      const target = join(agent.dir, `partial-${serial}.txt`);
      agent.sendRaw(item.build(id, target));
      /** @type {AgentMessage | undefined} */
      let refusal;
      for (;;) {
        const message = /** @type {AgentMessage} */ (parseAgentLine(await agent.nextLine()));
        if ((message.type === "fsError" || message.type === "result") && message.id === id) {
          refusal = message;
          break;
        }
      }
      assertFsError(refusal, "protocol");
      assert.equal(existsSync(target), false, `${item.label}: no earlier write in the batch ran`);
      if (agent.child.exitCode === null) await new Promise((resolve) => agent.child.once("exit", resolve));
    } finally {
      await agent.close();
    }
  }
});

test("shell agent writes maximum-length file names through a short staging temp", { skip: SKIP_POSIX }, async () => {
  const agent = new ShellAgent();
  try {
    await agent.hello();
    const name = "a".repeat(255);
    const target = join(agent.dir, name);
    const written = await agent.call("write", [target, "0644", "replace", "-", "long-name\n"]);
    assertFsOk(written);
    assert.equal(readFileSync(target, "utf8"), "long-name\n");
    assert.equal(readdirSync(agent.dir).filter((entry) => entry.includes(".tmpdir")).length, 0, "no staging dir left behind");
  } finally {
    await agent.close();
  }
});

test("shell hinted read fails closed when a regular file is swapped for a writerless FIFO", { skip: SKIP_POSIX }, async () => {
  const shim = mkdtempSync(join(tmpdir(), "wsl-agent-dd-174-"));
  writeFileSync(join(shim, "dd"), [
    "#!/bin/sh",
    "for arg in \"$@\"; do",
    "  case $arg in if=*) p=${arg#if=};; esac",
    "done",
    "[ -n \"$p\" ] || exit 0",
    "rm -f -- \"$p\"",
    "mkfifo -- \"$p\"",
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 });
  const agent = new ShellAgent({ env: { PATH: `${shim}:${process.env.PATH ?? ""}` } });
  try {
    await agent.hello();
    const target = join(agent.dir, "race.txt");
    writeFileSync(target, "regular-before-swap");
    const refused = await agent.call("read", [target, "0", "8", "regular"]);
    assert.match(assertFsError(refused, "io"), /not a regular file/);
  } finally {
    await agent.close();
    rmSync(shim, { recursive: true, force: true });
  }
});

test("bounded EXEC capture does not depend on GNU dd iflag=count_bytes", { skip: SKIP_POSIX }, async () => {
  const shim = mkdtempSync(join(tmpdir(), "wsl-agent-dd-cap-"));
  const log = join(shim, "dd.log");
  writeFileSync(join(shim, "dd"), `#!/bin/sh\nprintf invoked >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const agent = new ShellAgent({ env: { PATH: `${shim}:${process.env.PATH ?? ""}` } });
  try {
    await agent.hello();
    const result = await agent.exec(["sh", "-c", "i=0; while [ $i -lt 500 ]; do printf 0123456789abcdef; i=$((i + 1)); done"], { maxOutputBytes: 128 });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.length, 128, "the byte cap is honoured through the portable reader");
    assert.equal(result.stdout.toString(), "0123456789abcdef".repeat(8));
    assert.equal(result.truncated.stdout, true);
    assert.equal(existsSync(log), false, "the output-cap path never invokes dd");
  } finally {
    await agent.close();
    rmSync(shim, { recursive: true, force: true });
  }
});

test("shell agent separates worker stderr from capture files and preserves the trap status", () => {
  const script = readFileSync(SCRIPT, "utf8");
  const runCapture = script.slice(script.indexOf("run_capture() {"), script.indexOf("# --- filesystem substrate"));
  assert.equal(runCapture.includes("iflag=count_bytes"), false, "the bounded reader has no GNU-only byte flag");
  assert.match(runCapture, /head -c/, "the bounded reader uses portable head -c plus drain");
  const handlers = script.slice(script.indexOf("fs_stat() {"), script.indexOf('if [ "$AGENT_FS_WORKER" = 1 ]; then\n  set --'));
  assert.equal(handlers.includes('"$ERR_FILE"'), false, "FS handlers never write into the captured command stderr file");
  assert.match(script, /trap 'exit_rc=\$\?;/, "the EXIT trap captures the exiting status first");
  assert.match(script, /exit "\$exit_rc"' EXIT/, "and re-exits with it after cleanup");
});

test("shell list uses physical canonicalization like the native agent", { skip: SKIP_POSIX }, async () => {
  const agent = new ShellAgent();
  try {
    await agent.hello();
    const x = join(agent.dir, "x");
    const y = join(agent.dir, "y");
    mkdirSync(join(x, "marker"), { recursive: true });
    mkdirSync(join(y, "z"), { recursive: true });
    mkdirSync(join(y, "marker"), { recursive: true });
    writeFileSync(join(x, "marker", "logical.txt"), "logical");
    writeFileSync(join(y, "marker", "physical.txt"), "physical");
    symlinkSync(join(y, "z"), join(x, "link"));
    const listed = await agent.call("list", [`${x}/link/../marker`]);
    assertFsOk(listed);
    const records = listed.type === "result" ? listed.stdout.toString("utf8").split("\0").filter((record) => record.length > 0) : [];
    const names = records.map((record) => record.split("\t").slice(6).join("\t").split("/").at(-1));
    assert.deepEqual(names, ["physical.txt"], "physical realpath resolves link then .. (Rust canonicalize semantics)");
  } finally {
    await agent.close();
  }
});
