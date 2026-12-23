/**
 * Shared protocol differential suite between the shell agent (`agent/wsl-agent.sh`)
 * and the committed Rust native agent (`agent/native/linux-x86_64/dsh-wsl-agent`).
 *
 * Drives both residents through identical wire frames (`HELLO`, `PING`, `SETENV`,
 * `EXEC`, `FS`, and `FSB`) over separate temporary trees and compares results,
 * structured `FSERR` codes, and boundary behavior side by side.
 *
 * Skips cleanly off Linux x86_64 so Windows CI and ARM hosts stay green while
 * Ubuntu CI and local WSL enforce cross-implementation parity on every `pnpm test`.
 *
 *   node --test test/agent-parity.test.mjs
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENT_NAME,
  PROTOCOL_VERSION,
  decodeB64,
  encodeB64,
  encodeExecFrame,
  encodeFsFrame,
  encodeFsbFrame,
  encodeSetEnv,
  parseAgentLine,
} from "../lib/agent-protocol.js";
import { shutdownChild, swallowStdinErrors } from "./child-lifecycle.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHELL_AGENT = join(ROOT, "agent", "wsl-agent.sh");
const NATIVE_AGENT = join(ROOT, "agent", "native", "linux-x86_64", "dsh-wsl-agent");
const CAN_RUN = process.platform === "linux" && process.arch === "x64" && existsSync(NATIVE_AGENT);

/** @typedef {import("../lib/agent-protocol.js").HelloMessage} HelloMessage */
/** @typedef {{ exitCode: number, stdout: Buffer, stderr: Buffer, truncated: { stdout: boolean, stderr: boolean }, reason?: string }} AgentResult */

/** Minimal protocol driver over stdio for comparing both resident binaries. */
class AgentSession {
  /**
   * @param {string} command - executable path.
   * @param {string[]} args - command arguments.
   * @param {Record<string, string>} env - isolated environment.
   */
  constructor(command, args, env) {
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    swallowStdinErrors(this.child);
    this.stderrChunks = /** @type {Buffer[]} */ ([]);
    this.child.stderr.on("data", (chunk) => this.stderrChunks.push(chunk));
    this.nextId = 0;
    /** @type {Map<string, { resolve: (r: AgentResult) => void, reject: (e: Error) => void }>} */
    this.pending = new Map();
    /** @type {Array<() => void>} */
    this.pongWaiters = [];
    this.lines = createInterface({ input: this.child.stdout });
    this.hello = /** @type {Promise<HelloMessage>} */ (new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`agent did not emit HELLO within 5s: ${Buffer.concat(this.stderrChunks).toString("utf8")}`));
      }, 5_000);
      timer.unref();
      this.lines.on("line", (line) => {
        if (line.startsWith("FSERR|")) {
          const [, id = "", reason = "", msgB64 = ""] = line.split("|");
          const entry = this.pending.get(id);
          if (entry === undefined) return;
          this.pending.delete(id);
          entry.resolve({
            exitCode: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from(`dsh-fs|${reason}|${msgB64}\n`),
            truncated: { stdout: false, stderr: false },
            reason,
          });
          return;
        }
        const msg = parseAgentLine(line);
        if (msg === undefined) return;
        if (msg.type === "hello") {
          clearTimeout(timer);
          resolve(msg);
        } else if (msg.type === "pong") {
          const waiter = this.pongWaiters.shift();
          waiter?.();
        } else if (msg.type === "result") {
          const entry = this.pending.get(msg.id);
          if (entry === undefined) return;
          this.pending.delete(msg.id);
          entry.resolve({
            exitCode: msg.exitCode,
            stdout: msg.stdout,
            stderr: msg.stderr,
            truncated: msg.truncated,
          });
        } else if (msg.type === "agentError") {
          const entry = this.pending.get(msg.id);
          if (entry === undefined) return;
          this.pending.delete(msg.id);
          entry.reject(new Error(`${msg.reason}: ${msg.message}`));
        }
      });
      this.child.once("error", (err) => { clearTimeout(timer); reject(err); });
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`agent exited (${code}) before HELLO`));
      });
    }));
  }

  /**
   * Wait until one unsolicited `ERR||protocol|...` frame is observed or timeout passes.
   * @param {string} line - frame line to send.
   * @returns {Promise<string | undefined>} raw stderr/protocol line message when emitted.
   */
  sendProtocolExpectError(line) {
    return new Promise((resolve) => {
      /** @param {string} raw */
      const onLine = (raw) => {
        const msg = parseAgentLine(raw);
        if (msg?.type === "agentError" && msg.id === "") {
          clearTimeout(timer);
          this.lines.off("line", onLine);
          resolve(msg.reason);
        }
      };
      const timer = setTimeout(() => {
        this.lines.off("line", onLine);
        resolve(undefined);
      }, 1_000);
      timer.unref();
      this.lines.on("line", onLine);
      this.child.stdin.write(`${line}\n`);
    });
  }

  /** @returns {Promise<void>} */
  ping() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("PING timed out")), 3_000);
      timer.unref();
      this.pongWaiters.push(() => { clearTimeout(timer); resolve(); });
      this.child.stdin.write("PING\n");
    });
  }

  /** @param {string[]} lines @param {string} id @returns {Promise<AgentResult>} */
  sendRequest(lines, id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${id} timed out`));
      }, 10_000);
      timer.unref();
      this.pending.set(id, {
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.child.stdin.write(`${lines.join("\n")}\n`);
    });
  }

  /**
   * @param {string} cwd
   * @param {string[]} argv
   * @param {number} [timeoutMs]
   * @param {Uint8Array} [stdin]
   * @returns {Promise<AgentResult>}
   */
  exec(cwd, argv, timeoutMs = 0, stdin) {
    const id = `r${++this.nextId}`;
    return this.sendRequest(encodeExecFrame({ id, cwd, argv, timeoutMs, stdin }), id);
  }

  /**
   * @param {string} op
   * @param {Array<string | Uint8Array>} args
   * @returns {Promise<AgentResult>}
   */
  fs(op, args) {
    const id = `r${++this.nextId}`;
    return this.sendRequest(encodeFsFrame({ id, op, args }), id);
  }

  /**
   * @param {Array<{ op: string, args: string[] }>} ops
   * @returns {Promise<AgentResult>}
   */
  fsb(ops) {
    const id = `r${++this.nextId}`;
    return this.sendRequest(encodeFsbFrame({ id, ops }), id);
  }

  /** @param {string} key @param {string} value */
  setEnv(key, value) {
    this.child.stdin.write(`${encodeSetEnv(key, value)}\n`);
  }

  /** @returns {Promise<void>} */
  async close() {
    await shutdownChild(this.child, "SHUTDOWN\n", { end: true });
    this.lines.close();
  }
}

/**
 * Pad a decimal timestamp string to integer nanoseconds (removing the dot), matching `fs_version`.
 * @param {string} time
 * @returns {string}
 */
function nsNoDot(time) {
  const [seconds = "0", fraction = ""] = time.split(".");
  return `${seconds}${(fraction + "000000000").slice(0, 9)}`;
}

/**
 * Parse a shell/native `stat` output line (`type\tmode\tsize\tdev\tino\tmtime\tctime`).
 * @param {string} text
 * @returns {{ type: string, mode: string, size: string, dev: string, ino: string, version: string }}
 */
function parseStatFields(text) {
  const parts = text.trim().split("\t");
  const type = parts[0] ?? "";
  const mode = parts[1] ?? "";
  const size = parts[2] ?? "";
  const dev = parts[3] ?? "";
  const ino = parts[4] ?? "";
  const mtime = parts[5] ?? "";
  const ctime = parts[6] ?? "";
  return { type, mode, size, dev, ino, version: `${dev}:${ino}:${size}:${nsNoDot(mtime)}:${nsNoDot(ctime)}` };
}

/**
 * Parse a `list` NUL-separated payload into sorted `[type, name]` pairs so FS ordering never causes noise.
 * @param {string} text
 * @returns {Array<[string, string]>}
 */
function parseListEntries(text) {
  return text
    .split("\0")
    .filter((record) => record.length > 0)
    .map((record) => {
      const fields = record.split("\t");
      const type = fields[0] ?? "";
      const fullPath = fields[6] ?? "";
      const name = fullPath.split("/").at(-1) ?? fullPath;
      return /** @type {[string, string]} */ ([type, name]);
    })
    .sort((a, b) => a[1].localeCompare(b[1]));
}

/**
 * Parse `FSB` batch output lines (`OK <i>|<b64>` / `BAD <i>|<reason>|<b64>`).
 * @param {string} text
 * @returns {Array<{ ok: boolean, reason?: string, body: string }>}
 */
function parseBatchOutput(text) {
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parts = line.split("|");
      const head = parts[0] ?? "";
      if (head.startsWith("OK ")) {
        return { ok: true, body: decodeB64(parts[1] ?? "").toString("utf8") };
      }
      return { ok: false, reason: parts[1] ?? "", body: decodeB64(parts[2] ?? "").toString("utf8") };
    });
}

test("shell and native residents agree across wire protocol and filesystem corpus", { skip: CAN_RUN ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-agent-parity-"));
  const shellRunDir = join(root, "run-shell");
  const nativeRunDir = join(root, "run-native");
  const shellWork = join(root, "work-shell");
  const nativeWork = join(root, "work-native");
  mkdirSync(shellRunDir, { recursive: true });
  mkdirSync(nativeRunDir, { recursive: true });
  mkdirSync(shellWork, { recursive: true });
  mkdirSync(nativeWork, { recursive: true });

  const shell = new AgentSession("sh", [SHELL_AGENT], { DSH_AGENT_RUN_DIR: shellRunDir });
  const native = new AgentSession(NATIVE_AGENT, [], { DSH_AGENT_RUN_DIR: nativeRunDir });

  try {
    // 1. Handshake & PING
    const [shHello, naHello] = await Promise.all([shell.hello, native.hello]);
    assert.equal(shHello.name, AGENT_NAME);
    assert.equal(naHello.name, AGENT_NAME);
    assert.equal(shHello.version, PROTOCOL_VERSION);
    assert.equal(naHello.version, PROTOCOL_VERSION);
    assert.equal(shHello.digest, createHash("sha256").update(readFileSync(SHELL_AGENT)).digest("hex"));
    assert.equal(naHello.digest, createHash("sha256").update(readFileSync(NATIVE_AGENT)).digest("hex"));
    assert.ok((shHello.caps ?? []).includes("batch"));
    assert.ok((naHello.caps ?? []).includes("batch"));

    await Promise.all([shell.ping(), native.ping()]);

    // 2. SETENV validation & propagation
    for (const badKey of ["1BAD", "A=B"]) {
      const [shErr, naErr] = await Promise.all([
        shell.sendProtocolExpectError(encodeSetEnv(badKey, "x")),
        native.sendProtocolExpectError(encodeSetEnv(badKey, "x")),
      ]);
      assert.equal(shErr, "protocol", `shell rejects invalid SETENV key ${badKey}`);
      assert.equal(naErr, "protocol", `native rejects invalid SETENV key ${badKey}`);
    }
    // A value that is not base64 at all is refused by the strict decode on
    // both agents — exporting an empty string would silently lie.
    const [shBadB64, naBadB64] = await Promise.all([
      shell.sendProtocolExpectError("SETENV|PARITY_BAD|@@@not-base64@@@"),
      native.sendProtocolExpectError("SETENV|PARITY_BAD|@@@not-base64@@@"),
    ]);
    assert.equal(shBadB64, "protocol", "shell rejects an undecodable SETENV value");
    assert.equal(naBadB64, "protocol", "native rejects an undecodable SETENV value");
    shell.setEnv("PARITY_TOKEN", "val-123");
    native.setEnv("PARITY_TOKEN", "val-123");

    // 3. EXEC parity (stdout, stderr, exit code, UTF-8, missing cwd, timeout)
    const [shExec, naExec] = await Promise.all([
      shell.exec(shellWork, ["sh", "-c", 'printf "%s:%s" "$PARITY_TOKEN" "你好"; printf "err" >&2; exit 9']),
      native.exec(nativeWork, ["sh", "-c", 'printf "%s:%s" "$PARITY_TOKEN" "你好"; printf "err" >&2; exit 9']),
    ]);
    assert.equal(shExec.exitCode, naExec.exitCode);
    assert.equal(shExec.stdout.toString("utf8"), "val-123:你好");
    assert.equal(naExec.stdout.toString("utf8"), shExec.stdout.toString("utf8"));
    assert.equal(shExec.stderr.toString("utf8"), "err");
    assert.equal(naExec.stderr.toString("utf8"), shExec.stderr.toString("utf8"));

    await assert.rejects(() => shell.exec(join(shellWork, "missing-cwd"), ["true"]), /^Error: (?:cwd|spawn):/u);
    await assert.rejects(() => native.exec(join(nativeWork, "missing-cwd"), ["true"]), /^Error: (?:cwd|spawn):/u);

    const [shTimeout, naTimeout] = await Promise.all([
      shell.exec(shellWork, ["sh", "-c", "sleep 5"], 1_000),
      native.exec(nativeWork, ["sh", "-c", "sleep 5"], 1_000),
    ]);
    assert.notEqual(shTimeout.exitCode, 0);
    assert.notEqual(naTimeout.exitCode, 0);

    // 3b. The declared stdin difference (LIMITATIONS): the native agent
    // delivers the bytes verbatim; the shell agent decodes through command
    // substitution, so a NUL is dropped and trailing newlines are stripped.
    // Asserted as a difference so a change on either side moves this test.
    const payload = Buffer.from("a\0b\n", "latin1");
    const [shStdin, naStdin] = await Promise.all([
      shell.exec(shellWork, ["cat"], 0, payload),
      native.exec(nativeWork, ["cat"], 0, payload),
    ]);
    assert.deepEqual([...naStdin.stdout], [0x61, 0x00, 0x62, 0x0a], "native keeps NUL and trailing newlines");
    assert.equal(shStdin.stdout.toString("latin1"), "ab", "shell drops the NUL and trailing newlines");

    // 4. FS write, UTF-8 64-byte boundary filename, stat, read, move, delete & structured FSERR parity
    const boundaryName = `${"测".repeat(21)}a.txt`; // 64+ bytes UTF-8 boundary
    for (const [label, sess, work] of /** @type {Array<[string, AgentSession, string]>} */ ([["shell", shell, shellWork], ["native", native, nativeWork]])) {
      const target = join(work, boundaryName);
      const created = await sess.fs("write", [target, "644", "no-replace", "-", "alpha-beta"]);
      assert.equal(created.exitCode, 0, `${label} create failed: ${created.stderr.toString("utf8")}`);

      const noReplace = await sess.fs("write", [target, "644", "no-replace", "-", "dup"]);
      assert.equal(noReplace.reason, "exists", `${label} duplicate no-replace`);

      const missingParent = await sess.fs("write", [join(work, "nope", "grand", "child.txt"), "644", "no-replace", "-", "x"]);
      assert.equal(missingParent.reason, "notfound", `${label} missing parent chain`);

      const st = parseStatFields((await sess.fs("stat", [target])).stdout.toString("utf8"));
      assert.equal(st.type, "f", `${label} stat type`);
      assert.equal(st.mode, "644", `${label} stat mode`);
      assert.equal(st.size, "10", `${label} stat size`);

      const winRead = await sess.fs("read", [target, "6", "4"]);
      assert.equal(winRead.stdout.toString("utf8"), "beta", `${label} read window`);

      const movedDst = join(work, "moved.txt");
      const mv = await sess.fs("move", [target, movedDst, "640", "no-replace", st.version, "-"]);
      assert.equal(mv.exitCode, 0, `${label} move failed: ${mv.stderr.toString("utf8")}`);
      const mvStat = parseStatFields(mv.stdout.toString("utf8"));
      assert.equal(mvStat.mode, "640", `${label} moved mode`);

      const missingStat = await sess.fs("stat", [target]);
      assert.equal(missingStat.reason, "notfound", `${label} moved source gone`);

      // Move preserves a symlink's own identity (rename semantics, not a
      // copy of the target's bytes) and replaces a destination that is a
      // symlink to a directory instead of descending into it.
      const linkSrc = join(work, "move-link.txt");
      writeFileSync(linkSrc, "link-target");
      const linkPath = join(work, "move-link");
      symlinkSync("move-link.txt", linkPath);
      const linkSt = parseStatFields((await sess.fs("lstat", [linkPath])).stdout.toString("utf8"));
      const linkMv = await sess.fs("move", [linkPath, join(work, "move-link-2"), "-", "replace", linkSt.version, "-"]);
      assert.equal(linkMv.exitCode, 0, `${label} symlink move failed: ${linkMv.stderr.toString("utf8")}`);
      assert.equal((await sess.fs("lstat", [join(work, "move-link-2")])).stdout.toString("utf8").trim().split("\t")[0], "l", `${label} moved entry stays a symlink`);

      const dirTarget = join(work, "dir-target");
      mkdirSync(dirTarget);
      const dirLink = join(work, "dir-link");
      symlinkSync(dirTarget, dirLink);
      const payload = join(work, "payload.txt");
      writeFileSync(payload, "P");
      const payloadSt = parseStatFields((await sess.fs("lstat", [payload])).stdout.toString("utf8"));
      const dirMv = await sess.fs("move", [payload, dirLink, "-", "replace", payloadSt.version, "-"]);
      assert.equal(dirMv.exitCode, 0, `${label} move onto link-to-dir failed: ${dirMv.stderr.toString("utf8")}`);
      assert.equal(existsSync(join(dirTarget, "payload.txt")), false, `${label} mv must not descend into the linked directory`);
      assert.equal((await sess.fs("lstat", [dirLink])).stdout.toString("utf8").trim().split("\t")[0], "f", `${label} the link name was replaced by the file`);

      // A real directory as the move SOURCE is refused identically on both
      // agents — the peer's moveFile never sends one (requireFile's dialect),
      // and `mv`'s recursive copy must never get the chance to run.
      const dirSrc = join(work, "move-src-dir");
      mkdirSync(dirSrc);
      const dirSrcMv = await sess.fs("move", [dirSrc, join(work, "move-src-dst"), "-", "replace", "-", "-"]);
      assert.equal(dirSrcMv.reason, "notdir", `${label} move directory source`);
      assert.equal(existsSync(join(work, "move-src-dst")), false, `${label} refused directory move publishes nothing`);

      // Delete directory refused as notdir, missing file refused as stale, real file deletes cleanly
      mkdirSync(join(work, "subdir"));
      const delDir = await sess.fs("delete", [join(work, "subdir"), "-"]);
      assert.equal(delDir.reason, "notdir", `${label} delete dir reason`);

      const delMissing = await sess.fs("delete", [join(work, "gone.txt"), "-"]);
      assert.equal(delMissing.reason, "stale", `${label} delete missing reason`);

      const delOk = await sess.fs("delete", [movedDst, mvStat.version]);
      assert.equal(delOk.exitCode, 0, `${label} delete ok`);

      // FIFO regular-only refusal
      const fifo = join(work, "pipe.fifo");
      assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
      const fifoRes = await sess.fs("read", [fifo, "0", "8", "regular"]);
      assert.equal(fifoRes.exitCode, 1, `${label} FIFO rejected`);
      assert.equal(fifoRes.reason, "io", `${label} FIFO reason`);

      // Symlink list + realpath + dangling link + unknown FS op
      const linkSource = join(work, "real.txt");
      writeFileSync(linkSource, "ok");
      symlinkSync(linkSource, join(work, "sym.txt"));
      symlinkSync(join(work, "dangling-target"), join(work, "dangling.txt"));

      const entries = parseListEntries((await sess.fs("list", [work])).stdout.toString("utf8"));
      assert.deepEqual(
        entries,
        [
          ["l", "dangling.txt"],
          ["f", "dir-link"],
          ["d", "dir-target"],
          ["l", "move-link-2"],
          ["f", "move-link.txt"],
          ["d", "move-src-dir"],
          ["p", "pipe.fifo"],
          ["f", "real.txt"],
          ["d", "subdir"],
          ["l", "sym.txt"],
        ],
        `${label} list entries`,
      );
      const rp = await sess.fs("realpath", [join(work, "sym.txt")]);
      assert.equal(rp.stdout.toString("utf8").trim(), linkSource, `${label} realpath`);

      // FSB batch: stat valid + read valid + stat missing inside one batch
      const batchRes = await sess.fsb([
        { op: "stat", args: [linkSource] },
        { op: "read", args: [linkSource, "0", "16"] },
        { op: "stat", args: [join(work, "missing-in-batch")] },
      ]);
      assert.equal(batchRes.exitCode, 0, `${label} fsb exited 0`);
      const rows = parseBatchOutput(batchRes.stdout.toString("utf8"));
      assert.equal(rows.length, 3);
      assert.equal(rows[0]?.ok, true);
      assert.equal(rows[1]?.ok, true);
      assert.equal(rows[1]?.body, "ok");
      assert.equal(rows[2]?.ok, false);
      assert.equal(rows[2]?.reason, "notfound", `${label} fsb missing item`);

      const badMode = await sess.fs("write", [join(work, "bad-mode.txt"), "xyz", "no-replace", "-", "x"]);
      assert.equal(badMode.reason, "io", `${label} write with an unparseable mode`);
      assert.equal(existsSync(join(work, "bad-mode.txt")), false, `${label} refused write publishes nothing`);

      // Binary content rides the same base64 field as text: NUL and high
      // bytes must reach the file and come back byte-identical. The shell
      // agent keeps the payload encoded precisely so it never becomes a
      // shell variable of raw bytes — this pins that promise.
      const blob = Buffer.from([0x00, 0xff, 0x61, 0x00, 0xc3, 0x28, 0x0a, 0x80]);
      const blobPath = join(work, "blob.bin");
      const blobWrite = await sess.fs("write", [blobPath, "-", "no-replace", "-", blob]);
      assert.equal(blobWrite.exitCode, 0, `${label} binary write: ${blobWrite.stderr.toString("utf8")}`);
      const blobRead = await sess.fs("read", [blobPath, "0", String(blob.length)]);
      assert.deepEqual([...blobRead.stdout], [...blob], `${label} binary read returns the same bytes`);

      // A permission refusal classifies identically on both agents: the
      // shell matches coreutils' English stderr, the native maps errno —
      // `perm` is the token the host's FS_* dialect expects either way.
      const locked = join(work, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        const deniedList = await sess.fs("list", [locked]);
        const deniedStat = await sess.fs("stat", [join(locked, "inner")]);
        if (typeof process.getuid === "function" && process.getuid() === 0) {
          // Root bypasses permission bits, so there is nothing to classify;
          // the fs-script suite's stubbed-diagnostic case covers `perm` there.
        } else {
          assert.equal(deniedList.reason, "perm", `${label} list of an unreadable directory`);
          assert.equal(deniedStat.reason, "perm", `${label} stat through an unreadable directory`);
        }
      } finally {
        chmodSync(locked, 0o755);
      }

      const unknown = await sess.fs("bogus-op", [work]);
      assert.equal(unknown.reason, "protocol", `${label} unknown fs op`);
    }

    // 4b. Issue #171 item 4 dual-end parity: SETENV hygiene, strict cwd base64,
    // directory/symlink-safe write replace, non-following move lstat and mode,
    // and fail-closed realpath errors (EACCES/ENOTDIR/ELOOP vs ENOENT walk).
    for (const [label, sess, work] of /** @type {Array<[string, AgentSession, string]>} */ ([["shell", shell, shellWork], ["native", native, nativeWork]])) {
      for (const badKey of ["IFS", "PWD", "OLDPWD", "SHELLOPTS", "BASHOPTS"]) {
        const refusedKey = await sess.sendProtocolExpectError(`SETENV|${badKey}|${encodeB64("x")}`);
        assert.equal(refusedKey, "protocol", `${label} SETENV refuses shell-reserved key ${badKey}`);
      }
      const nulValueRefusal = await sess.sendProtocolExpectError(`SETENV|PARITY_NUL|${encodeB64(Buffer.from([0x61, 0x00, 0x62]))}`);
      assert.equal(nulValueRefusal, "protocol", `${label} SETENV refuses a NUL-bearing value`);

      // Internal-looking names are stored as child env only: they must not
      // clobber the resident's own TMPDIR_AGENT/IFS or later requests.
      sess.setEnv("TMPDIR_AGENT", join(work, "child-sentinel-tmpdir"));
      sess.setEnv("PARITY_TOKEN", "second-value");
      sess.setEnv("PARITY_SPACED", "a b\t*c=d'\"$HOME -n");
      const envProbe = await sess.exec(work, ["sh", "-c", 'printf "%s|%s|%s" "$PARITY_TOKEN" "$TMPDIR_AGENT" "$PARITY_SPACED"']);
      assert.equal(envProbe.exitCode, 0, `${label} env probe exec exit`);
      assert.equal(envProbe.stdout.toString("utf8"), `second-value|${join(work, "child-sentinel-tmpdir")}|a b\t*c=d'"$HOME -n`, `${label} SETENV overrides for child only with exact value bytes`);

      // Malformed and NUL-bearing cwd base64 refuse as `cwd` without running,
      // and still consume argv + stdin lines (stdin payload spells SHUTDOWN).
      for (const [tag, badCwdB64] of [["b64", "!!!not-base64!!!"], ["nul", encodeB64(Buffer.from("/tmp\0evil", "latin1"))]]) {
        const badCwdId = `cwdbad-${tag}-${label}`;
        const marker = join(work, `must-not-run-${tag}-${label}`);
        const rawFrame = [
          `EXEC|${badCwdId}|${badCwdB64}|0|3|0|1`,
          encodeB64("sh"),
          encodeB64("-c"),
          encodeB64(`touch "${marker}"`),
          encodeB64("SHUTDOWN\n"),
        ];
        await assert.rejects(sess.sendRequest(rawFrame, badCwdId), /^Error: cwd:/u, `${label} ${tag} cwd refused as cwd error`);
        await sess.ping();
        assert.equal(existsSync(marker), false, `${label} ${tag} bad cwd never ran the command`);
      }

      // fs_write replace onto a real directory refuses `io` (FS_IO_ERROR) and
      // moves nothing inside it; onto a symlink-to-dir replaces the link itself.
      const realDir = join(work, `replace-dir-${label}`);
      mkdirSync(realDir);
      writeFileSync(join(realDir, "keep.txt"), "keep");
      const dirWrite = await sess.fs("write", [realDir, "644", "replace", "-", "intruder"]);
      assert.equal(dirWrite.exitCode, 1, `${label} write replace directory fails`);
      assert.equal(dirWrite.reason, "io", `${label} write replace directory reason`);
      assert.deepEqual(readdirSync(realDir), ["keep.txt"], `${label} nothing moved into the target directory`);
      assert.equal(readFileSync(join(realDir, "keep.txt"), "utf8"), "keep");
      assert.equal(readdirSync(work).filter((name) => name.includes(".tmpdir")).length, 0, `${label} no leftover staging dirs`);

      const dirLinkWrite = join(work, `replace-dir-link-${label}`);
      symlinkSync(realDir, dirLinkWrite);
      const linkWrite = await sess.fs("write", [dirLinkWrite, "644", "replace", "-", "replaced-link"]);
      assert.equal(linkWrite.exitCode, 0, `${label} write replace onto symlink-to-dir replaces the link: ${linkWrite.stderr.toString("utf8")}`);
      assert.equal(parseStatFields((await sess.fs("lstat", [dirLinkWrite])).stdout.toString("utf8")).type, "f");
      assert.equal(readFileSync(dirLinkWrite, "utf8"), "replaced-link");
      assert.deepEqual(readdirSync(realDir), ["keep.txt"], `${label} linked directory target was never descended into`);

      // fs_move on symlinks: no chmod following onto the target, and post-move
      // record is lstat (`l`) even for a dangling symlink.
      const modeTarget = join(work, `mode-target-${label}.txt`);
      writeFileSync(modeTarget, "body");
      chmodSync(modeTarget, 0o644);
      const fileLink = join(work, `mode-link-${label}`);
      symlinkSync(modeTarget, fileLink);
      const fileLinkV = parseStatFields((await sess.fs("lstat", [fileLink])).stdout.toString("utf8")).version;
      const movedFileLinkDst = join(work, `mode-link-moved-${label}`);
      const mvLink = await sess.fs("move", [fileLink, movedFileLinkDst, "600", "replace", fileLinkV, "-"]);
      assert.equal(mvLink.exitCode, 0, `${label} move symlink failed: ${mvLink.stderr.toString("utf8")}`);
      assert.equal(parseStatFields(mvLink.stdout.toString("utf8")).type, "l", `${label} move returns lstat link row`);
      assert.equal(parseStatFields((await sess.fs("stat", [modeTarget])).stdout.toString("utf8")).mode, "644", `${label} move mode never chmodded the link target`);

      const dangLink = join(work, `dang-link-${label}`);
      symlinkSync("missing-target-171", dangLink);
      const dangV = parseStatFields((await sess.fs("lstat", [dangLink])).stdout.toString("utf8")).version;
      const movedDangDst = join(work, `dang-link-moved-${label}`);
      const mvDang = await sess.fs("move", [dangLink, movedDangDst, "600", "replace", dangV, "-"]);
      assert.equal(mvDang.exitCode, 0, `${label} dangling symlink move must succeed once committed: ${mvDang.stderr.toString("utf8")}`);
      assert.equal(parseStatFields(mvDang.stdout.toString("utf8")).type, "l");
      assert.equal(readlinkSync(movedDangDst), "missing-target-171");

      const dangBatchSrc = join(work, `dang-batch-src-${label}`);
      symlinkSync("also-missing-171", dangBatchSrc);
      const dangBatchDst = join(work, `dang-batch-dst-${label}`);
      const batchMv = parseBatchOutput((await sess.fsb([{ op: "move", args: [dangBatchSrc, dangBatchDst, "600", "replace", "-", "-"] }])).stdout.toString("utf8"));
      assert.equal(batchMv[0]?.ok, true, `${label} FSB dangling symlink move ok`);
      assert.equal(parseStatFields(batchMv[0]?.body ?? "").type, "l", `${label} FSB move lstat row`);

      // fs_realpath: ENOTDIR/ELOOP (and EACCES when non-root) fail closed, ENOENT walks.
      const plainFile = join(work, `plain-realpath-${label}.txt`);
      writeFileSync(plainFile, "x");
      const rpNotDir = await sess.fs("realpath", [join(plainFile, "child")]);
      assert.equal(rpNotDir.exitCode, 1, `${label} realpath through a file fails`);
      assert.equal(rpNotDir.reason, "notdir", `${label} realpath ENOTDIR reason`);

      const loopA = join(work, `loop-a-${label}`);
      const loopB = join(work, `loop-b-${label}`);
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      const rpLoop = await sess.fs("realpath", [loopA]);
      assert.equal(rpLoop.exitCode, 1, `${label} realpath loop fails`);
      assert.equal(rpLoop.reason, "loop", `${label} realpath ELOOP reason`);

      const lockedDir = join(work, `locked-rp-${label}`);
      mkdirSync(lockedDir);
      chmodSync(lockedDir, 0o000);
      try {
        if (typeof process.getuid !== "function" || process.getuid() !== 0) {
          const rpPerm = await sess.fs("realpath", [join(lockedDir, "inner")]);
          assert.equal(rpPerm.exitCode, 1, `${label} realpath EACCES fails`);
          assert.equal(rpPerm.reason, "perm", `${label} realpath EACCES reason`);
        }
      } finally {
        chmodSync(lockedDir, 0o755);
      }

      const rpMissingDeep = await sess.fs("realpath", [join(work, "no-such-dir-171", "child.txt")]);
      assert.equal(rpMissingDeep.exitCode, 0, `${label} ENOENT realpath still walks`);
      assert.equal(rpMissingDeep.stdout.toString("utf8"), join(realpathSync(work), "no-such-dir-171", "child.txt"));

      const batchRp = parseBatchOutput((await sess.fsb([{ op: "realpath", args: [join(plainFile, "child")] }])).stdout.toString("utf8"));
      assert.deepEqual([batchRp[0]?.ok, batchRp[0]?.reason], [false, "notdir"], `${label} FSB realpath notdir parity`);
    }

    // 5. A frame declaring more items than the protocol cap is a breach: both
    // agents answer protocol and terminate rather than parse it. This kills
    // the residents, so it runs last.
    for (const [label, sess, work] of /** @type {Array<[string, AgentSession, string]>} */ ([["shell", shell, shellWork], ["native", native, nativeWork]])) {
      const oversize = Array.from({ length: 4097 }, () => "x");
      await assert.rejects(
        sess.exec(work, oversize),
        /too many|agent exited/,
        `${label} EXEC over the item cap is refused`,
      );
    }
  } finally {
    await Promise.all([shell.close(), native.close()]);
    rmSync(root, { recursive: true, force: true });
  }
});
