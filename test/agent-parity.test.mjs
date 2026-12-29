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
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENT_NAME,
  PROTOCOL_VERSION,
  decodeB64,
  encodeB64,
  encodeSetEnv,
} from "../lib/agent-protocol.js";
import { WslAgent } from "../lib/agent.js";
import { agentExecutionHandle } from "../lib/agent-exec.js";
import { AgentWireSession } from "./agent-wire-session.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHELL_AGENT = join(ROOT, "agent", "wsl-agent.sh");
const NATIVE_AGENT = join(ROOT, "agent", "native", "linux-x86_64", "dsh-wsl-agent");
const CAN_RUN = process.platform === "linux" && process.arch === "x64" && existsSync(NATIVE_AGENT);

/** @typedef {import("./agent-wire-session.mjs").AgentWireSession} AgentSession */
const AgentSession = AgentWireSession;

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

    // 3b. The shell agent still drops NUL from stdin, while both agents
    // preserve the trailing newline. Asserted as a difference so a change on
    // either side moves this test.
    const payload = Buffer.from("a\0b\n", "latin1");
    const [shStdin, naStdin] = await Promise.all([
      shell.exec(shellWork, ["cat"], 0, payload),
      native.exec(nativeWork, ["cat"], 0, payload),
    ]);
    assert.deepEqual([...naStdin.stdout], [0x61, 0x00, 0x62, 0x0a], "native keeps NUL and trailing newlines");
    assert.equal(shStdin.stdout.toString("latin1"), "ab\n", "shell drops the NUL but preserves trailing newline");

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

test("output capture budget parity between shell and native residents", { skip: CAN_RUN ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-agent-budget-"));
  const shellRunDir = join(root, "run-shell");
  const nativeRunDir = join(root, "run-native");
  mkdirSync(shellRunDir, { recursive: true });
  mkdirSync(nativeRunDir, { recursive: true });

  const exactPath = join(root, "exact.bin");
  const overPath = join(root, "over.bin");
  const bigOutPath = join(root, "big-out.bin");
  const bigErrPath = join(root, "big-err.bin");
  const utf8Path = join(root, "utf8.bin");
  writeFileSync(exactPath, Buffer.alloc(1024, 0x61));
  writeFileSync(overPath, Buffer.alloc(1025, 0x61));
  writeFileSync(bigOutPath, Buffer.alloc(262_144, 0x6f));
  writeFileSync(bigErrPath, Buffer.alloc(131_072, 0x65));
  writeFileSync(utf8Path, Buffer.from("测".repeat(100), "utf8")); // 300 bytes, 3-byte code points

  const shell = new AgentSession("sh", [SHELL_AGENT], { DSH_AGENT_RUN_DIR: shellRunDir });
  const native = new AgentSession(NATIVE_AGENT, [], { DSH_AGENT_RUN_DIR: nativeRunDir });

  /** @param {AgentSession} session */
  const runnerFor = (session) => ({
    exec: (/** @type {{ cwd: string, argv: string[], timeoutMs?: number, maxOutputBytes?: number }} */ request) =>
      session.startExec(request.cwd, request.argv, {
        timeoutMs: request.timeoutMs ?? 0,
        maxOutputBytes: request.maxOutputBytes ?? 0,
      }).result,
  });

  const cases = [
    {
      label: "exact cap is not marked truncated",
      script: `cat "${exactPath}"`,
      cap: 1024,
      outLength: 1024,
      errLength: 0,
      truncated: { stdout: false, stderr: false },
      lossy: false,
    },
    {
      label: "one byte over cap cuts stdout only",
      script: `cat "${overPath}"`,
      cap: 1024,
      outLength: 1024,
      errLength: 0,
      truncated: { stdout: true, stderr: false },
      lossy: false,
    },
    {
      label: "flood on both streams drains past cap and exits 0",
      script: `cat "${bigOutPath}"; cat "${bigErrPath}" >&2`,
      cap: 4096,
      outLength: 4096,
      errLength: 4096,
      truncated: { stdout: true, stderr: true },
      lossy: false,
    },
    {
      label: "stdout over cap while stderr stays under",
      script: `cat "${overPath}"; head -c 64 /dev/zero >&2`,
      cap: 1024,
      outLength: 1024,
      errLength: 64,
      truncated: { stdout: true, stderr: false },
      lossy: false,
    },
    {
      label: "stderr over cap while stdout stays under",
      script: `head -c 64 /dev/zero; cat "${bigErrPath}" >&2`,
      cap: 1024,
      outLength: 64,
      errLength: 1024,
      truncated: { stdout: false, stderr: true },
      lossy: false,
    },
    {
      label: "zero budget means unlimited",
      script: `cat "${bigOutPath}"`,
      cap: 0,
      outLength: 262_144,
      errLength: 0,
      truncated: { stdout: false, stderr: false },
      lossy: false,
    },
    {
      label: "multibyte UTF-8 cut mid-codepoint is byte-exact and lossy",
      script: `cat "${utf8Path}"`,
      cap: 64,
      outLength: 64,
      errLength: 0,
      truncated: { stdout: true, stderr: false },
      lossy: true,
    },
  ];

  try {
    await Promise.all([shell.hello, native.hello]);
    for (const item of cases) {
      // 3c-i. Wire-level capture bytes, exit code, and truncation flags agree.
      const [shRes, naRes] = await Promise.all([
        shell.startExec(root, ["sh", "-c", item.script], { maxOutputBytes: item.cap }).result,
        native.startExec(root, ["sh", "-c", item.script], { maxOutputBytes: item.cap }).result,
      ]);
      assert.equal(shRes.exitCode, 0, `${item.label}: shell exits 0`);
      assert.equal(naRes.exitCode, shRes.exitCode, `${item.label}: exit code parity`);
      assert.equal(shRes.stdout.length, item.outLength, `${item.label}: shell stdout length`);
      assert.equal(naRes.stdout.length, item.outLength, `${item.label}: native stdout length`);
      assert.equal(shRes.stderr.length, item.errLength, `${item.label}: shell stderr length`);
      assert.equal(naRes.stderr.length, item.errLength, `${item.label}: native stderr length`);
      assert.deepEqual(shRes.truncated, item.truncated, `${item.label}: shell truncated flags`);
      assert.deepEqual(naRes.truncated, item.truncated, `${item.label}: native truncated flags`);
      assert.ok(shRes.stdout.equals(naRes.stdout), `${item.label}: captured stdout bytes identical`);
      assert.ok(shRes.stderr.equals(naRes.stderr), `${item.label}: captured stderr bytes identical`);

      // 3c-ii. Host bash-handle result shape agrees, including lossy/truncated flags.
      const shHandle = agentExecutionHandle({ agent: runnerFor(shell), cwd: root, argv: ["sh", "-c", item.script], maxOutputBytes: item.cap });
      const naHandle = agentExecutionHandle({ agent: runnerFor(native), cwd: root, argv: ["sh", "-c", item.script], maxOutputBytes: item.cap });
      const [shCanonical, naCanonical] = await Promise.all([shHandle.result(), naHandle.result()]);
      assert.deepEqual(naCanonical, shCanonical, `${item.label}: canonical bash result parity`);
      assert.equal(shCanonical.exitCode, 0);
      assert.equal(shCanonical.stdout.truncated, item.truncated.stdout);
      assert.equal(shCanonical.stderr.truncated, item.truncated.stderr);
      assert.equal(shCanonical.stdout.lossy, item.lossy, `${item.label}: lossy flag`);
      await shell.ping();
      await native.ping();
    }
  } finally {
    await Promise.all([shell.close(), native.close()]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancel (KILL) exit dialect and post-cancel health parity", { skip: CAN_RUN ? false : "Linux x86_64 native binary required" }, async (t) => {
  await t.test("wire cancel pins each backend's exit dialect and keeps captures and follow-ups clean", async () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-agent-wire-cancel-"));
    const shellRunDir = join(root, "run-shell");
    const nativeRunDir = join(root, "run-native");
    mkdirSync(shellRunDir, { recursive: true });
    mkdirSync(nativeRunDir, { recursive: true });
    const shell = new AgentSession("sh", [SHELL_AGENT], { DSH_AGENT_RUN_DIR: shellRunDir }, { requestTimeoutMs: 15_000 });
    const native = new AgentSession(NATIVE_AGENT, [], { DSH_AGENT_RUN_DIR: nativeRunDir }, { requestTimeoutMs: 15_000 });

    try {
      const [shHello] = await Promise.all([shell.hello, native.hello]);
      assert.ok(shHello.pid !== undefined, "shell HELLO carries its pid for USR1");
      const cases = [
        {
          label: "TERM-obedient command",
          script: "printf 'out-start'; printf 'err-start' >&2; sleep 30",
          // Wire difference declared in LIMITATIONS/BACKEND-PARITY: the shell's
          // `wait` is interrupted by the SIGUSR1 trap (128 + SIGUSR1 = 138 on
          // Linux x86_64), while native reaps the child killed by SIGTERM
          // (128 + SIGTERM = 143). Host `agentExecutionHandle.result()`
          // normalizes both below.
          shExit: 128 + 10,
          naExit: 128 + 15,
          errText: "err-start",
        },
        {
          label: "TERM-ignoring command escalated to SIGKILL after the 3s grace",
          script: 'trap "" TERM; printf "out-start"; sleep 30',
          shExit: 128 + 10,
          naExit: 128 + 9,
          errText: "",
        },
      ];

      let round = 0;
      for (const item of cases) {
        round += 1;
        const shReq = shell.startExec(root, ["sh", "-c", item.script], { maxOutputBytes: 4096 });
        const naReq = native.startExec(root, ["sh", "-c", item.script], { maxOutputBytes: 4096 });
        await Promise.all([shReq.acked, naReq.acked]);
        await new Promise((resolve) => setTimeout(resolve, 150));
        process.kill(Number(shHello.pid), "SIGUSR1");
        native.kill(naReq.id);
        const [shRes, naRes] = await Promise.all([shReq.result, naReq.result]);

        assert.equal(shRes.exitCode, item.shExit, `${item.label}: shell wire exit dialect`);
        assert.equal(naRes.exitCode, item.naExit, `${item.label}: native wire exit dialect`);
        assert.notEqual(shRes.exitCode, 0);
        assert.notEqual(naRes.exitCode, 0);
        assert.equal(shRes.stdout.toString("utf8"), "out-start", `${item.label}: shell partial stdout`);
        assert.equal(naRes.stdout.toString("utf8"), shRes.stdout.toString("utf8"), `${item.label}: stdout parity`);
        assert.equal(shRes.stderr.toString("utf8"), item.errText, `${item.label}: shell stderr`);
        assert.equal(naRes.stderr.toString("utf8"), shRes.stderr.toString("utf8"), `${item.label}: stderr parity`);
        assert.deepEqual(shRes.truncated, { stdout: false, stderr: false });
        assert.deepEqual(naRes.truncated, shRes.truncated);

        // Both residents survive the cancel and serve an unpolluted next request.
        await Promise.all([shell.ping(), native.ping()]);
        const tag = `clean-after-cancel-${round}`;
        const [shNext, naNext] = await Promise.all([
          shell.exec(root, ["sh", "-c", `printf %s "${tag}"`]),
          native.exec(root, ["sh", "-c", `printf %s "${tag}"`]),
        ]);
        assert.equal(shNext.exitCode, 0);
        assert.equal(naNext.exitCode, 0);
        assert.equal(shNext.stdout.toString("utf8"), tag);
        assert.equal(naNext.stdout.toString("utf8"), tag);
      }
    } finally {
      await Promise.all([shell.close(), native.close()]);
      rmSync(root, { recursive: true, force: true });
    }
  });

  await t.test("host WslAgent + agentExecutionHandle normalize kill() and caller abort identically", async () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-agent-host-cancel-"));
    const shellRunDir = join(root, "run-shell");
    const nativeRunDir = join(root, "run-native");
    const work = join(root, "work");
    mkdirSync(shellRunDir, { recursive: true });
    mkdirSync(nativeRunDir, { recursive: true });
    mkdirSync(work, { recursive: true });

    const shDigest = createHash("sha256").update(readFileSync(SHELL_AGENT)).digest("hex");
    const naDigest = createHash("sha256").update(readFileSync(NATIVE_AGENT)).digest("hex");
    /** @type {string[]} */
    const shSignals = [];
    /** @type {string[]} */
    const naSignals = [];
    /** @param {string} kind @param {string} path @param {string} digest @param {string} runDir @param {string[]} signals */
    const localAgent = (kind, path, digest, runDir, signals) => new WslAgent({
      distro: "parity-local",
      scriptPath: path,
      expectedDigest: digest,
      signalable: kind === "shell",
      serialRequests: kind === "shell",
      spawnTransport: () => spawn(kind === "shell" ? "sh" : path, kind === "shell" ? [path] : [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, PATH: "/usr/bin:/bin", DSH_AGENT_RUN_DIR: runDir },
      }),
      signalTransport: (/** @type {{ pid: number, signal: NodeJS.Signals }} */ options) => {
        signals.push(options.signal);
        try { process.kill(options.pid, options.signal); } catch { /* already gone */ }
      },
    });
    const shellAgent = localAgent("shell", SHELL_AGENT, shDigest, shellRunDir, shSignals);
    const nativeAgent = localAgent("native", NATIVE_AGENT, naDigest, nativeRunDir, naSignals);

    try {
      for (const mode of ["kill", "caller-abort"]) {
        for (const command of [
          { label: "TERM-obedient", script: "printf before-stop; printf err-before-stop >&2; sleep 30", err: "err-before-stop" },
          { label: "TERM-ignoring", script: 'trap "" TERM; printf before-stop; sleep 30', err: "" },
        ]) {
          const runOne = async (/** @type {WslAgent} */ agent) => {
            const controller = new AbortController();
            const handle = agentExecutionHandle({
              agent,
              cwd: work,
              argv: ["sh", "-c", command.script],
              maxOutputBytes: 4096,
              signal: controller.signal,
              finalAnswerGraceMs: 6_000,
            });
            await new Promise((resolve) => setTimeout(resolve, 350));
            if (mode === "kill") {
              assert.equal(handle.kill(), true);
              assert.equal(handle.kill(), false, "second kill() is a no-op");
            } else {
              controller.abort(new Error("caller cancelled"));
            }
            return handle.result();
          };
          const [shResult, naResult] = await Promise.all([runOne(shellAgent), runOne(nativeAgent)]);
          assert.deepEqual(naResult, shResult, `${mode} ${command.label}: host cancel dialect parity`);
          assert.deepEqual(shResult, {
            exitCode: null,
            signal: "SIGTERM",
            timedOut: false,
            aborted: mode === "caller-abort",
            timeoutMs: 0,
            stdout: { text: "before-stop", lossy: false, truncated: false },
            stderr: { text: command.err, lossy: false, truncated: false },
          });
        }
      }

      // Native cancellation used only KILL frames (zero USR1 signals to native);
      // shell cancellation used USR1 signals.
      assert.equal(naSignals.length, 0, "native resident is never sent USR1");
      assert.ok(shSignals.length > 0 && shSignals.every((signal) => signal === "SIGUSR1"), "shell resident cancelled via SIGUSR1");
      assert.equal(shellAgent.status().state, "ready");
      assert.equal(nativeAgent.status().state, "ready");

      const [shAfter, naAfter] = await Promise.all([
        shellAgent.exec({ cwd: work, argv: ["sh", "-c", "printf still-alive"], timeoutMs: 2_000 }),
        nativeAgent.exec({ cwd: work, argv: ["sh", "-c", "printf still-alive"], timeoutMs: 2_000 }),
      ]);
      assert.equal(shAfter.exitCode, 0);
      assert.equal(naAfter.exitCode, 0);
      assert.equal(shAfter.stdout.toString("utf8"), "still-alive");
      assert.equal(naAfter.stdout.toString("utf8"), "still-alive");
    } finally {
      await Promise.all([shellAgent.close(), nativeAgent.close()]);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
