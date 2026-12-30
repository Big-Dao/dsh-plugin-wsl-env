/**
 * Peer-free binary framing protocol and self-contained Linux launcher for
 * running DSH's PTC child worker (`@deepseek-ai/dsh-ptc-runtime-node/process`)
 * inside a WSL distro with inherited fd 7 control traffic multiplexed over
 * `wsl.exe` stdin/stdout.
 *
 * `wsl.exe` forwards only fd 0/1/2, not fd 7 (`DSH_SUBPROCESS_CONTROL=pipe`).
 * The launcher executes INSIDE WSL, opens fd 7 on the child process (directly
 * or through `bwrap`), and frames stdout, stderr, fd 7 control traffic, exit
 * status, and spawn errors over the single stdio pipe.
 *
 * This is a TypeScript source built to `lib/ptc-wsl-launcher.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-wsl-launcher
 */

import { createHash } from "node:crypto";
import { posix } from "node:path";

/** Leading 8-byte protocol banner emitted on launcher stdout before any frame. */
export const PTC_BRIDGE_MAGIC = "DSHPTC1\n";

/** Inherited control descriptor expected by `@deepseek-ai/dsh-subprocess/control`. */
export const PTC_CONTROL_FD = 7;

/** Environment marker telling `openInheritedControlChannel()` to adopt fd 7. */
export const PTC_CONTROL_ENV = "DSH_SUBPROCESS_CONTROL";

/** Fixed header size: 1 byte frame type + 4 byte big-endian payload length. */
export const PTC_FRAME_HEADER_BYTES = 5;

/** Hard upper bound on a single framed payload. */
export const MAX_PTC_FRAME_BYTES = 16 * 1024 * 1024;

/** Maximum payload bytes per Host -> Child control frame write. */
export const PTC_WRITE_CHUNK_BYTES = 64 * 1024;

/** Child -> Host frame types. */
export const FRAME_STDOUT = 0x01;
export const FRAME_STDERR = 0x02;
export const FRAME_CONTROL = 0x03;
export const FRAME_CONTROL_EOF = 0x04;
export const FRAME_EXIT = 0x05;
export const FRAME_SPAWN_ERROR = 0x06;

/** Host -> Child frame types. */
export const FRAME_HOST_CONTROL = 0x10;
export const FRAME_HOST_CONTROL_END = 0x11;
export const FRAME_HOST_TERMINATE = 0x12;

/**
 * Encode one binary frame (`[type: uint8][length: uint32BE][payload]`).
 *
 * @param type - frame type byte.
 * @param payload - optional frame body bytes.
 * @param maxFrameBytes - payload byte limit (defaults to {@link MAX_PTC_FRAME_BYTES}).
 * @returns contiguous frame buffer.
 */
export function encodePtcFrame(
  type: number,
  payload: Uint8Array = Buffer.alloc(0),
  maxFrameBytes: number = MAX_PTC_FRAME_BYTES,
): Buffer {
  if (!Number.isInteger(type) || type < 0 || type > 0xff) {
    throw new RangeError(`ptc-wsl-launcher: invalid frame type ${String(type)}`);
  }
  if (payload.byteLength > maxFrameBytes) {
    throw new RangeError(`ptc-wsl-launcher: frame payload (${payload.byteLength} bytes) exceeds limit (${maxFrameBytes})`);
  }
  const frame = Buffer.allocUnsafe(PTC_FRAME_HEADER_BYTES + payload.byteLength);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(payload.byteLength, 1);
  if (payload.byteLength > 0) frame.set(payload, PTC_FRAME_HEADER_BYTES);
  return frame;
}

/** Options for {@link createPtcFrameDecoder}. */
export interface PtcFrameDecoderOptions {
  /** Called synchronously for each complete validated frame. */
  onFrame: (type: number, payload: Buffer) => void;
  /** Called once on malformed length or truncated EOF. */
  onError: (error: Error) => void;
  /** Upper bound for payload size (defaults to {@link MAX_PTC_FRAME_BYTES}). */
  maxFrameBytes?: number;
}

/** Stateful streaming decoder for `[type: u8][len: u32be][payload]` frames. */
export interface PtcFrameDecoder {
  /** Feed an arbitrary chunk of bytes into the decoder. */
  push: (chunk: Uint8Array) => void;
  /** Signal stream end; reports an error if partial header or payload bytes remain. */
  end: () => void;
}

/**
 * Build a streaming frame decoder tolerant of arbitrary chunk splits.
 *
 * @param options - frame handler, error handler, and optional size ceiling.
 * @returns decoder accepting `push(chunk)` and `end()`.
 */
export function createPtcFrameDecoder(options: PtcFrameDecoderOptions): PtcFrameDecoder {
  const maxFrameBytes = options.maxFrameBytes ?? MAX_PTC_FRAME_BYTES;
  let pending: Buffer = Buffer.alloc(0);
  let failed = false;
  const fail = (message: string): void => {
    if (failed) return;
    failed = true;
    pending = Buffer.alloc(0);
    options.onError(new Error(message));
  };
  return {
    push(chunk: Uint8Array): void {
      if (failed || chunk.byteLength === 0) return;
      const incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      pending = pending.length === 0 ? incoming : Buffer.concat([pending, incoming]);
      while (!failed && pending.length >= PTC_FRAME_HEADER_BYTES) {
        const type = pending.readUInt8(0);
        const length = pending.readUInt32BE(1);
        if (length > maxFrameBytes) {
          fail(`ptc-wsl-launcher: frame payload (${length} bytes) exceeds limit (${maxFrameBytes})`);
          return;
        }
        const total = PTC_FRAME_HEADER_BYTES + length;
        if (pending.length < total) return;
        const payload = Buffer.from(pending.subarray(PTC_FRAME_HEADER_BYTES, total));
        pending = pending.length === total ? Buffer.alloc(0) : pending.subarray(total);
        options.onFrame(type, payload);
      }
    },
    end(): void {
      if (failed) return;
      if (pending.length > 0) {
        fail(`ptc-wsl-launcher: stream ended with ${pending.length} incomplete frame byte(s)`);
      }
    },
  };
}

/**
 * Ensure a `bwrap ... -- <program>` argv sets `DSH_SUBPROCESS_CONTROL=pipe`
 * inside the sandbox namespace so the child worker adopts fd 7 even when
 * `bwrap` runs with cleared/minimal environment options.
 *
 * Non-`bwrap` argv arrays and argv arrays that already declare `--setenv
 * DSH_SUBPROCESS_CONTROL ...` before `--` are returned as shallow copies.
 *
 * @param argv - candidate child argv executed inside WSL.
 * @returns normalized argv copy.
 */
export function injectBwrapControlEnv(argv: readonly string[]): string[] {
  const program = argv[0];
  if (typeof program !== "string" || posix.basename(program) !== "bwrap") return [...argv];
  const sep = argv.indexOf("--");
  if (sep <= 0) return [...argv];
  for (let i = 1; i < sep; i += 1) {
    if (argv[i] === "--setenv" && argv[i + 1] === PTC_CONTROL_ENV && i + 2 < sep) {
      return [...argv];
    }
  }
  return [
    ...argv.slice(0, sep),
    "--setenv",
    PTC_CONTROL_ENV,
    "pipe",
    ...argv.slice(sep),
  ];
}

/**
 * Self-contained zero-dependency Linux ESM launcher staged into
 * `$HOME/.cache/dsh-wsl/ptc/launcher/<sha256>/launcher.mjs`.
 *
 * Uses only `node:child_process`, `node:buffer`, and `node:path`.
 */
export const WSL_PTC_LAUNCHER_SOURCE: string = [
  'import { Buffer } from "node:buffer";',
  'import { spawn } from "node:child_process";',
  'import { basename, dirname } from "node:path";',
  "",
  `const MAGIC = ${JSON.stringify(PTC_BRIDGE_MAGIC)};`,
  `const CONTROL_FD = ${PTC_CONTROL_FD};`,
  `const CONTROL_ENV = ${JSON.stringify(PTC_CONTROL_ENV)};`,
  `const HEADER_BYTES = ${PTC_FRAME_HEADER_BYTES};`,
  `const MAX_FRAME_BYTES = ${MAX_PTC_FRAME_BYTES};`,
  `const FRAME_STDOUT = ${FRAME_STDOUT};`,
  `const FRAME_STDERR = ${FRAME_STDERR};`,
  `const FRAME_CONTROL = ${FRAME_CONTROL};`,
  `const FRAME_CONTROL_EOF = ${FRAME_CONTROL_EOF};`,
  `const FRAME_EXIT = ${FRAME_EXIT};`,
  `const FRAME_SPAWN_ERROR = ${FRAME_SPAWN_ERROR};`,
  `const FRAME_HOST_CONTROL = ${FRAME_HOST_CONTROL};`,
  `const FRAME_HOST_CONTROL_END = ${FRAME_HOST_CONTROL_END};`,
  `const FRAME_HOST_TERMINATE = ${FRAME_HOST_TERMINATE};`,
  "",
  "let outClosed = false;",
  "function writeFrame(type, payload = Buffer.alloc(0)) {",
  "  if (outClosed || process.stdout.destroyed) return;",
  "  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);",
  "  const frame = Buffer.allocUnsafe(HEADER_BYTES + buf.length);",
  "  frame.writeUInt8(type, 0);",
  "  frame.writeUInt32BE(buf.length, 1);",
  "  if (buf.length > 0) buf.copy(frame, HEADER_BYTES);",
  "  try { process.stdout.write(frame); } catch { outClosed = true; }",
  "}",
  "function writeJsonFrame(type, value) {",
  '  writeFrame(type, Buffer.from(JSON.stringify(value), "utf8"));',
  "}",
  "function flushAndExit(code) {",
  "  if (outClosed || process.stdout.destroyed) { process.exit(code); return; }",
  "  outClosed = true;",
  "  process.stdout.end(() => process.exit(code));",
  "}",
  "function emitSpawnError(error) {",
  "  const err = error && typeof error === \"object\" ? error : {};",
  "  writeJsonFrame(FRAME_SPAWN_ERROR, {",
  '    message: typeof err.message === "string" ? err.message : String(error),',
  '    ...(typeof err.code === "string" ? { code: err.code } : {}),',
  '    ...(typeof err.errno === "number" ? { errno: err.errno } : {}),',
  '    ...(typeof err.syscall === "string" ? { syscall: err.syscall } : {}),',
  '    ...(typeof err.path === "string" ? { path: err.path } : {}),',
  "  });",
  "  flushAndExit(1);",
  "}",
  "function injectControlEnv(argv) {",
  '  if (typeof argv[0] !== "string" || basename(argv[0]) !== "bwrap") return argv;',
  '  const sep = argv.indexOf("--");',
  "  if (sep <= 0) return argv;",
  "  for (let i = 1; i < sep; i += 1) {",
  '    if (argv[i] === "--setenv" && argv[i + 1] === CONTROL_ENV && i + 2 < sep) return argv;',
  "  }",
  '  return [...argv.slice(0, sep), "--setenv", CONTROL_ENV, "pipe", ...argv.slice(sep)];',
  "}",
  "",
  "process.stdout.on(\"error\", () => { outClosed = true; });",
  "process.stdout.write(MAGIC);",
  "",
  "const rawArgs = process.argv.slice(2);",
  "let graceMs = 3000;",
  "let sep = -1;",
  "for (let i = 0; i < rawArgs.length; i += 1) {",
  '  if (rawArgs[i] === "--") { sep = i; break; }',
  '  if (rawArgs[i] === "--grace-ms") {',
  "    const parsed = Number(rawArgs[i + 1]);",
  "    if (Number.isFinite(parsed) && parsed > 0) graceMs = Math.floor(parsed);",
  "    i += 1;",
  "  }",
  "}",
  "const childArgv = sep >= 0 ? injectControlEnv(rawArgs.slice(sep + 1)) : [];",
  "if (childArgv.length === 0) {",
  '  emitSpawnError(new Error("ptc-wsl-launcher: missing child command after --"));',
  "} else {",
  "  const nodeDir = dirname(process.execPath);",
  '  const stdPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";',
  '  const env = { PATH: nodeDir ? `${nodeDir}:${stdPath}` : stdPath, TMPDIR: "/tmp", [CONTROL_ENV]: "pipe" };',
  '  if (typeof process.env.HOME === "string" && process.env.HOME.length > 0) env.HOME = process.env.HOME;',
  "  let child;",
  "  try {",
  '    child = spawn(childArgv[0], childArgv.slice(1), { stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "pipe"], env });',
  "  } catch (error) {",
  "    emitSpawnError(error);",
  "  }",
  "  if (child) {",
  "    const control = child.stdio[CONTROL_FD];",
  "    let exited = false;",
  "    let exitCode = null;",
  "    let exitSignal = null;",
  "    let spawnFailed = false;",
  "    let openStreams = 3;",
  "    let killTimer;",
  "    let shuttingDown = false;",
  "    const maybeFinish = () => {",
  "      if (spawnFailed || !exited || openStreams > 0) return;",
  "      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }",
  "      writeJsonFrame(FRAME_EXIT, { code: exitCode, signal: exitSignal });",
  "      flushAndExit(0);",
  "    };",
  "    const shutdown = () => {",
  "      if (exited || shuttingDown) return;",
  "      shuttingDown = true;",
  '      try { child.kill("SIGTERM"); } catch {}',
  "      killTimer = setTimeout(() => {",
  '        if (!exited) { try { child.kill("SIGKILL"); } catch {} }',
  "      }, graceMs);",
  "      if (typeof killTimer.unref === \"function\") killTimer.unref();",
  "    };",
  '    child.on("error", (error) => {',
  "      if (spawnFailed || exited) return;",
  "      spawnFailed = true;",
  "      if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }",
  "      emitSpawnError(error);",
  "    });",
  '    child.on("exit", (code, signal) => {',
  "      exited = true;",
  "      exitCode = code;",
  "      exitSignal = signal;",
  "      maybeFinish();",
  "    });",
  '    const trackStream = (stream, type, onDone) => {',
  "      if (!stream) { openStreams -= 1; return; }",
  '      stream.on("data", (chunk) => writeFrame(type, chunk));',
  '      stream.on("error", () => {});',
  "      let closed = false;",
  "      const finish = () => {",
  "        if (closed) return;",
  "        closed = true;",
  "        if (onDone) onDone();",
  "        openStreams -= 1;",
  "        maybeFinish();",
  "      };",
  '      stream.once("end", finish);',
  '      stream.once("close", finish);',
  "    };",
  "    trackStream(child.stdout, FRAME_STDOUT);",
  "    trackStream(child.stderr, FRAME_STDERR);",
  "    trackStream(control, FRAME_CONTROL, () => writeFrame(FRAME_CONTROL_EOF));",
  "    let pending = Buffer.alloc(0);",
  "    let stdinFailed = false;",
  '    process.stdin.on("data", (chunk) => {',
  "      if (stdinFailed || chunk.length === 0) return;",
  "      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);",
  "      while (pending.length >= HEADER_BYTES) {",
  "        const type = pending.readUInt8(0);",
  "        const len = pending.readUInt32BE(1);",
  "        if (len > MAX_FRAME_BYTES) { stdinFailed = true; shutdown(); return; }",
  "        const total = HEADER_BYTES + len;",
  "        if (pending.length < total) return;",
  "        const payload = pending.subarray(HEADER_BYTES, total);",
  "        pending = pending.length === total ? Buffer.alloc(0) : pending.subarray(total);",
  "        if (type === FRAME_HOST_CONTROL) {",
  "          if (control && !control.destroyed && !control.writableEnded) {",
  "            try { control.write(payload); } catch {}",
  "          }",
  "        } else if (type === FRAME_HOST_CONTROL_END) {",
  "          if (control && !control.destroyed && !control.writableEnded) {",
  "            try { control.end(); } catch {}",
  "          }",
  "        } else if (type === FRAME_HOST_TERMINATE) {",
  "          shutdown();",
  "        }",
  "      }",
  "    });",
  '    process.stdin.on("end", shutdown);',
  '    process.stdin.on("close", shutdown);',
  '    process.stdin.on("error", shutdown);',
  "  }",
  "}",
  "",
].join("\n");

/** Lowercase hex SHA-256 digest of {@link WSL_PTC_LAUNCHER_SOURCE}. */
export const WSL_PTC_LAUNCHER_DIGEST: string = createHash("sha256")
  .update(WSL_PTC_LAUNCHER_SOURCE, "utf8")
  .digest("hex");
