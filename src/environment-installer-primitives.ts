/**
 * Shared host-side and shell-fragment primitives for the managed environment
 * installers (Node, Electron, ripgrep), daemon staging and transport argv.
 *
 * Extracted from `environment-wsl-core.ts` so every installer uses one
 * `wsl.exe` argv builder, one stdin-copy round trip with EPIPE absorption,
 * one bounded HTTP fetcher, and one single-flight map policy. Pure Node and
 * peer-free (`@deepseek-ai/*` is never imported here).
 *
 * This is a TypeScript source built to `lib/environment-installer-primitives.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-installer-primitives
 */

import { spawn } from "node:child_process";
import { pinnedWindowsEnv } from "./agent.js";
import { raceProbeAbort, runCapture } from "./wsl.js";

/** Lowercase 64-char hex sha256 digest shape shared by content-addressed scripts. */
export const DIGEST_RE = /^[0-9a-f]{64}$/u;

/** How long one stdin copy into the distro may take before it is abandoned. */
export const COPY_TIMEOUT_MS = 120_000;

/** How long one managed archive download (or root package install) may take. */
export const FETCH_TIMEOUT_MS = 10 * 60_000;

/** The most stdout/stderr chunks kept from a copy's `sh -c` (diagnostics only). */
const CAPTURE_CHUNKS = 64;

/**
 * Translate `.mjs` test fake paths to `[process.execPath, wslPath]` just like
 * `sandbox-core.ts` and `wsl.ts` do so cross-platform tests never depend on PATH.
 *
 * @param wslPath - configured `wsl.exe` executable or fake `.mjs` path.
 * @returns command argv prefix for host spawns.
 */
export function wslCommand(wslPath: string): string[] {
  return wslPath.endsWith(".mjs") ? [process.execPath, wslPath] : [wslPath];
}

/**
 * Translate a full probe argv whose first element is a fake `.mjs` `wslPath`
 * so `.mjs` test seams run under `node` without assuming an executable bit.
 *
 * @param wslPath - configured `wsl.exe` executable or fake `.mjs` path.
 * @param argv - full command argv starting with `wslPath`.
 * @returns argv ready for host spawn/exec.
 */
export function wslProbeArgv(wslPath: string, argv: readonly string[]): string[] {
  return wslPath.endsWith(".mjs") && argv[0] === wslPath
    ? [process.execPath, wslPath, ...argv.slice(1)]
    : [...argv];
}

/** Quote one string for a POSIX shell's single-quoted word. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Stream a host script + binary stdin to WSL (or fake `.mjs` script) and
 * return trimmed stdout.
 *
 * @param wslPath - `wsl.exe` or `.mjs` fake.
 * @param distro - distro name (empty uses default).
 * @param script - `sh -c` body.
 * @param payload - stdin bytes.
 * @param signal - optional cancellation.
 * @returns trimmed stdout text.
 */
export function copyStdinToDistro(
  wslPath: string,
  distro: string,
  script: string,
  payload: Buffer,
  signal?: AbortSignal,
): Promise<string> {
  const [cmd, ...prefix] = wslCommand(wslPath);
  if (cmd === undefined) throw new Error("environment-wsl: missing wsl executable");
  const args = [
    ...prefix,
    ...(distro.length > 0 ? ["-d", distro] : []),
    "--exec",
    "sh",
    "-c",
    script,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: pinnedWindowsEnv(process.env),
      signal,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // A wedged `wsl.exe` would otherwise hang the open (and every concurrent
    // caller sharing the staged promise) for good.
    const deadline = setTimeout(() => {
      child.kill();
      reject(new Error(`the distro copy did not finish within ${COPY_TIMEOUT_MS}ms`));
    }, COPY_TIMEOUT_MS);
    deadline.unref();
    child.stdout?.on("data", (chunk: Buffer) => { if (out.length < CAPTURE_CHUNKS) out.push(chunk); });
    child.stderr?.on("data", (chunk: Buffer) => { if (err.length < CAPTURE_CHUNKS) err.push(chunk); });
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (code === 0) {
        resolve(Buffer.concat(out).toString("utf8").trim());
      } else {
        const tail = Buffer.concat(err).toString("utf8").trim();
        reject(new Error(`distro staging script failed in distro "${distro || "default"}" (exit ${String(code)})${tail.length > 0 ? `: ${tail}` : ""}`));
      }
    });
    // The cache script exits WITHOUT reading stdin when its digest already
    // matches; finishing the payload write against that closed pipe is EPIPE
    // on stdin, and an unhandled stream error would take the host process
    // down. The exit code and stdout above already decide the result.
    child.stdin?.on("error", () => {});
    child.stdin?.end(payload);
  });
}

/**
 * Default distro `sh -c` runner shared by the Node, Electron and ripgrep
 * installers when no `runShell` test seam is supplied.
 *
 * @param wslPath - `wsl.exe` path or `.mjs` test seam.
 * @param distro - target distro (empty uses default).
 * @param script - `sh -c` body.
 * @param signal - optional cancellation.
 * @returns captured stdout.
 */
export function runDistroShellScript(wslPath: string, distro: string, script: string, signal?: AbortSignal): Promise<string> {
  return runCapture([
    ...wslCommand(wslPath),
    ...(distro.length > 0 ? ["-d", distro] : []),
    "--exec",
    "sh",
    "-c",
    script,
  ], signal);
}

/** Options for {@link fetchArchiveBytes}. */
export interface FetchArchiveBytesOptions {
  /** Caller cancellation; combined with the fetch deadline. */
  signal?: AbortSignal;
  /** Maximum accepted archive size in bytes (rejects larger announcements and bodies). */
  maxBytes?: number;
  /** Streaming progress hook; when set, the body is read incrementally through `getReader()`. */
  onBytes?: (loadedBytes: number, totalBytes?: number) => void;
}

/**
 * Default HTTPS archive downloader shared by the managed installers.
 *
 * - Always bounded by {@link FETCH_TIMEOUT_MS} combined with the caller's signal
 *   (`AbortSignal.any` when a signal is present).
 * - Rejects non-2xx responses with `<status> <statusText>`.
 * - With `maxBytes`, refuses an announced `content-length` over the ceiling
 *   before buffering (cancelling the body) and checks the received byte length.
 * - With `onBytes`, drains `response.body` in chunks while reporting
 *   `(loadedBytes, totalBytes)` (`totalBytes` undefined when unknown).
 *   Without `onBytes`, reads `arrayBuffer()` once (still enforcing `maxBytes`).
 *
 * Calls the runtime global `fetch` so tests that replace `globalThis.fetch`
 * observe the download.
 */
export async function fetchArchiveBytes(url: string, options: FetchArchiveBytesOptions = {}): Promise<Buffer> {
  // Bounded: a stalled archive download must not hang the bootstrap for good.
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = options.signal;
  const response = await fetch(url, { signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]) });
  if (!response.ok) throw new Error(`${String(response.status)} ${response.statusText}`);
  const maxBytes = options.maxBytes;
  if (maxBytes !== undefined) {
    const announced = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(announced) && announced > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`the registry announced ${announced} bytes, more than ${maxBytes}`);
    }
  }
  if (options.onBytes !== undefined) {
    const emit = options.onBytes;
    const totalHeader = Number(response.headers.get("content-length") ?? "");
    const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;
    if (response.body === null) {
      const whole = Buffer.from(await response.arrayBuffer());
      emit(whole.length, totalBytes);
      return whole;
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let loadedBytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value !== undefined) {
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        loadedBytes += chunk.length;
        emit(loadedBytes, totalBytes);
      }
    }
    return Buffer.concat(chunks);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (maxBytes !== undefined && bytes.length > maxBytes) {
    throw new Error(`the registry sent ${bytes.length} bytes, more than ${maxBytes}`);
  }
  return bytes;
}

/**
 * Share one in-flight promise per key in `map` and race each caller's own
 * cancellation against it. `start` runs at most once per live key and receives
 * no caller signal from this helper (callers pass `{ ...options, signal: undefined }`
 * to their unshared attempt so the first caller's abort never kills shared work).
 *
 * The entry is removed when `pending` settles (success or failure): the durable
 * cache lives inside the distro's filesystem, re-checked by the next call, so a
 * failure never poisons retries and a success never hides a later policy change.
 */
export function runSingleFlight<T>(
  map: Map<string, Promise<T>>,
  key: string,
  signal: AbortSignal | undefined,
  start: () => Promise<T>,
): Promise<T> {
  const existing = map.get(key);
  if (existing !== undefined) return raceProbeAbort(existing, signal);
  // The in-flight install is shared: it must not carry the first caller's
  // signal. The map entry is dropped on settle so failures never stick.
  const pending = start();
  map.set(key, pending);
  const clear = (): void => {
    if (map.get(key) === pending) map.delete(key);
  };
  pending.then(clear, clear);
  return raceProbeAbort(pending, signal);
}

/**
 * The `mktemp` staging root + EXIT/signal trap prelude shared by the Node,
 * Electron and ripgrep install scripts. `parent` must already be defined.
 */
export function managedStageRootLines(tmpPrefix: string): string[] {
  return [
    'mkdir -p "$parent"',
    `stage_root=$(mktemp -d "$parent/${tmpPrefix}.tmp.XXXXXX")`,
    'trap \'rm -rf "$stage_root"\' EXIT',
    "trap 'exit 1' INT TERM HUP",
  ];
}

/**
 * The atomic publish block shared by the Node, Electron and ripgrep install
 * scripts: move a previous `$dir` aside into a sibling `old` dir, `mv -T` the
 * staged tree (`$stage` or `$out`) into `$dir`, clean traps/staging on success,
 * and restore the previous `$dir` on failure. `target` holds the path printed
 * to stdout on success.
 */
export function publishManagedStageLines(tmpPrefix: string, stageVar: string): string[] {
  return [
    'trash=""',
    'if [ -e "$dir" ]; then',
    `  trash=$(mktemp -d "$parent/${tmpPrefix}.old.XXXXXX")`,
    '  if ! mv -T "$dir" "$trash/old"; then rm -rf "$trash"; exit 1; fi',
    'fi',
    `if mv -T "$${stageVar}" "$dir"; then`,
    '  trap - EXIT INT TERM HUP',
    '  if [ -n "$trash" ]; then rm -rf "$trash"; fi',
    '  rm -rf "$stage_root"',
    '  printf \'%s\' "$target"',
    'else',
    '  if [ -n "$trash" ] && [ ! -e "$dir" ]; then mv -T "$trash/old" "$dir" || true; fi',
    '  exit 1',
    'fi',
  ];
}
