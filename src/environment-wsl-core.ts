/**
 * Provider core for official-compatible `environment-wsl` and
 * `environment-wsl-config` (`@deepseek-ai/dsh-exec-host`). It imports the
 * peer at runtime for the daemon and its pinned bootstrap release.
 *
 * Keeps protocol framing inside `@deepseek-ai/dsh-exec-host/daemon.js` while
 * contributing what the upstream local/SSH transports explicitly leave out:
 * content-addressed daemon staging in distro cache, distro Node validation and
 * managed bootstrap (`^24.22.3 || >=26.13.1`), distro-side `bwrap` confinement
 * (fail-closed), and systemd user scope supervision (`sessionSandbox: "auto"`).
 *
 * This is a TypeScript source built to `lib/environment-wsl-core.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-core
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { atomicWriteJson, resolveDshHome } from "./state-io.js";
import type { ExecHostChannel, ExecHostOpenContext, ExecHostTransport } from "@deepseek-ai/dsh-exec-host";
import { BOOTSTRAP_RELEASES } from "@deepseek-ai/dsh-exec-host/bootstrap-releases";
import { pinnedWindowsEnv } from "./agent.js";
import { bwrapArgvPrefix, type AllowedDeviceName, type BwrapDenyMasks } from "./bwrap.js";
import { resolveAllowedDevices, validateAllowDevicesConfig } from "./allowed-devices.js";
import { EMPTY_DENY_MASKS, denyReadsConflict, resolveDenyMasks, validateDenyReadsConfig } from "./deny-reads.js";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { rememberWslLspConfinement } from "./lsp-confinement.js";
import { rememberWslWatchRuntime } from "./remote-watch.js";
import { isPosixAbsolute, linuxPathContains, normalizeLinuxPath, toLinuxPath } from "./paths.js";
import { bwrapFailure, bwrapUsable, missingBwrapRemedy } from "./sandbox-core.js";
import { probeSessionRuntime } from "./session-runtime.js";
import { sessionScopePrefix, sessionScopeStopArgv, sessionScopeUnit, type SessionLimits } from "./session-scope.js";
import { masksInterop, socketMasksFor, type SocketIsolation } from "./socket-isolation.js";
import { deNestExternalRoots, ensureWritableRoots, filterPhysicalWritableDirs, resolveWritableRoots, writableRootsForDistro } from "./writable-roots.js";
import { listRegisteredWslWorkspaces, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { DEFAULT_WSL_PATH, linuxHomePath, raceProbeAbort, runCapture } from "./wsl.js";

/** Upstream `dsh-exec-host/daemon.js` supported Node versions. */
export const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";

/** The pinned Node release the managed bootstrap installs. */
export const MANAGED_NODE_VERSION = BOOTSTRAP_RELEASES[0].version;

/** The pinned ripgrep package release the managed bootstrap installs. */
export const MANAGED_RIPGREP_VERSION = BOOTSTRAP_RELEASES[1].version;

const DIGEST_RE = /^[0-9a-f]{64}$/u;
const NODE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/u;
const BANNER_RE = /^\/\/\s*dsh-exec-host-daemon\s+(\{.*\})\s*$/u;
const STDERR_CAP_BYTES = 4096;
const MIN_KILL_GRACE_MS = 100;
export const DEFAULT_KILL_GRACE_MS = 2000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const STOP_SCOPE_TIMEOUT_MS = 8_000;

/** Parsed metadata from line 1 of `@deepseek-ai/dsh-exec-host/daemon.js`. */
export interface EnvironmentDaemonBanner {
  readonly version?: string;
  readonly protocol?: { readonly major: number; readonly minor: number } | number;
  readonly protocolMajor?: number;
  readonly capabilities?: readonly string[];
  readonly node?: string;
}

/**
 * Parse the protocol-1.0 JSON banner carried on line 1 of `daemon.js`
 * (`// dsh-exec-host-daemon {...}`). Returns `undefined` when absent or
 * malformed; {@link stageEnvironmentDaemon} rejects such bundles.
 */
export function parseDaemonBanner(source: string | Buffer): EnvironmentDaemonBanner | undefined {
  const text = typeof source === "string" ? source : source.toString("utf8");
  const newline = text.indexOf("\n");
  const firstLine = (newline >= 0 ? text.slice(0, newline) : text).replace(/\r$/u, "").trim();
  const match = BANNER_RE.exec(firstLine);
  if (match?.[1] === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version : undefined;
  const node = typeof record.node === "string" ? record.node : undefined;
  const capabilities = Array.isArray(record.capabilities)
    ? record.capabilities.filter((cap): cap is string => typeof cap === "string")
    : undefined;
  let protocol: EnvironmentDaemonBanner["protocol"];
  let protocolMajor: number | undefined;
  if (typeof record.protocol === "number" && Number.isInteger(record.protocol) && record.protocol >= 0) {
    protocol = record.protocol;
    protocolMajor = record.protocol;
  } else if (typeof record.protocol === "object" && record.protocol !== null && !Array.isArray(record.protocol)) {
    const p = record.protocol as Record<string, unknown>;
    if (
      typeof p.major === "number"
      && Number.isInteger(p.major)
      && p.major >= 0
      && typeof p.minor === "number"
      && Number.isInteger(p.minor)
      && p.minor >= 0
    ) {
      protocol = { major: p.major, minor: p.minor };
      protocolMajor = p.major;
    }
  }
  return { version, protocol, protocolMajor, capabilities, node };
}

/**
 * Translate `.mjs` test fake paths to `[process.execPath, wslPath]` just like
 * `sandbox-core.ts` and `wsl.ts` do so cross-platform tests never depend on PATH.
 *
 * @param wslPath - configured `wsl.exe` executable or fake `.mjs` path.
 * @returns command argv prefix for host spawns.
 */
function wslCommand(wslPath: string): string[] {
  return wslPath.endsWith(".mjs") ? [process.execPath, wslPath] : [wslPath];
}

function wslProbeArgv(wslPath: string, argv: readonly string[]): string[] {
  return wslPath.endsWith(".mjs") && argv[0] === wslPath
    ? [process.execPath, wslPath, ...argv.slice(1)]
    : [...argv];
}

/**
 * Check whether a `node -v` string satisfies `@deepseek-ai/dsh-exec-host/daemon.js`
 * (`^24.22.3 || >=26.13.1`).
 *
 * @param version - raw stdout from `node -v` (with or without leading `v`).
 * @returns true when the runtime satisfies the daemon requirement.
 */
export function isSupportedDaemonNode(version: string): boolean {
  const match = NODE_SEMVER_RE.exec(version.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1);
  return major > 26;
}

/**
 * Build the distro-side `sh -c` script that stages `daemon.js` into the
 * content-addressed user cache inside the distro
 * (`~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`),
 * verifies its sha256 digest before atomically moving it into place, and
 * prints the resolved Linux path to stdout.
 *
 * @param digest - lowercase 64-char hex sha256 digest of the daemon bundle.
 * @param protocolMajor - positive protocol major from {@link parseDaemonBanner}.
 * @returns shell script expecting daemon bytes on stdin.
 */
export function environmentDaemonCacheScript(digest: string, protocolMajor: number): string {
  if (!DIGEST_RE.test(digest)) {
    throw new RangeError(`Invalid daemon sha256 digest "${digest}".`);
  }
  if (!Number.isInteger(protocolMajor) || protocolMajor < 1) {
    throw new RangeError(`Invalid daemon protocol major "${String(protocolMajor)}".`);
  }
  const relDir = `p${protocolMajor}/${digest}`;
  const fileName = `daemon-${protocolMajor}.js`;
  const segments = [".cache", "dsh-wsl", "environment", `p${protocolMajor}`, digest];
  return [
    "set -e",
    "umask 077",
    ...homeSubpathSymlinkGuardLines("dsh_owned_cache", segments, "dsh-environment-daemon-cache"),
    `dir="$HOME/.cache/dsh-wsl/environment/${relDir}"`,
    `target="$dir/${fileName}"`,
    `if [ -r "$target" ] && [ "$(sha256sum "$target" | cut -d' ' -f1)" = "${digest}" ]; then printf '%s' "$target"; exit 0; fi`,
    'mkdir -p "$dir"',
    'tmp="$target.$$.tmp"',
    'cat > "$tmp"',
    'chmod 0755 "$tmp"',
    'got=$(sha256sum "$tmp" | cut -d\' \' -f1)',
    `[ "$got" = "${digest}" ] || { rm -f "$tmp"; echo digest-mismatch >&2; exit 1; }`,
    'mv -f "$tmp" "$target"',
    'printf "%s" "$target"',
  ].join("\n");
}

/**
 * The distro-side `bwrap` wrapper the transport puts first on the daemon's
 * PATH when it runs inside a persistent systemd user scope.
 *
 * The official exec-host daemon confines every command with its own
 * `bwrap --unshare-pid` runner. A new PID namespace makes the user manager's
 * local-transport authentication fail with ENODATA, so `systemctl --user`
 * (and `systemd-run --user`) cannot reach it even though the socket is
 * reachable. The persistent scope's cgroup already owns cleanup, so for a
 * `bwrap` whose parent is that staged daemon the wrapper drops only
 * `--unshare-pid` and runs the distro's real `bwrap`. Ordinary user `bwrap`
 * calls (and without a scope, every call) pass through untouched.
 *
 * The wrapping decision inspects the parent process carefully: only a parent
 * running the staged protocol-scoped daemon script (`~/.cache/dsh-wsl/environment/p<major>/<digest>/daemon-<major>.js`)
 * qualifies, regardless of any `serve`/`--stdio` arguments. The
 * argument scan only touches bwrap's own option region before the first `--`:
 * after that separator every argument belongs to the user's command and is
 * passed through verbatim.
 */
export const BWRAP_SCOPE_SHIM_SOURCE: string = [
  "#!/bin/bash",
  "# dsh-wsl-env: only the official exec-host daemon's command runner is wrapped;",
  "# in a persistent systemd user scope its bwrap must not create a PID namespace",
  "# (systemd's local transport authentication fails there). User bwrap calls pass through.",
  "shim_source=${BASH_SOURCE[0]}",
  'case "$shim_source" in',
  '  */*) shim_dir=$(cd -- "${shim_source%/*}" 2>/dev/null && pwd -P) || shim_dir=${shim_source%/*} ;;',
  "  *) shim_dir=$(pwd -P) ;;",
  "esac",
  'rest=""',
  "old_ifs=$IFS",
  "IFS=:",
  "for dir in $PATH; do",
  '  [ -n "$dir" ] || continue',
  '  [ "$dir" = "$shim_dir" ] && continue',
  "  rest=${rest:+$rest:}$dir",
  "done",
  "IFS=$old_ifs",
  'real=$(PATH=$rest type -P bwrap) || { echo "bwrap scope shim: bwrap not found on PATH" >&2; exit 127; }',
  "parent_args=()",
  'if [ -r "/proc/$PPID/cmdline" ]; then',
  '  while IFS= read -r -d "" part; do parent_args+=("$part"); done < "/proc/$PPID/cmdline"',
  "fi",
  "daemon_parent=0",
  // The parent command's script argument (argv[1] after the node/electron
  // interpreter or the shebang shell) is the staged daemon path; inspecting
  // only that slot keeps a user argument that merely mentions a daemon path
  // from triggering the shim.
  'case "${parent_args[1]:-}" in',
  "  *dsh-wsl/environment/*/daemon-*.js) daemon_parent=1 ;;",
  "esac",
  'if [ "$daemon_parent" = 1 ]; then',
  "  args=()",
  "  end_of_options=0",
  '  for arg in "$@"; do',
  '    if [ "$end_of_options" = 1 ]; then args+=("$arg"); continue; fi',
  '    case "$arg" in',
  '      --) end_of_options=1; args+=("$arg") ;;',
  '      --unshare-pid) continue ;;',
  '      *) args+=("$arg") ;;',
  "    esac",
  "  done",
  '  exec "$real" "${args[@]}"',
  "fi",
  'exec "$real" "$@"',
  "",
].join("\n");

const BWRAP_SHIM_DIGEST = createHash("sha256").update(BWRAP_SCOPE_SHIM_SOURCE).digest("hex");

/**
 * Build the distro-side `sh -c` script that stages {@link BWRAP_SCOPE_SHIM_SOURCE}
 * under the content-addressed user cache and prints the directory to prepend
 * to `PATH`.
 *
 * @param digest - lowercase 64-char hex sha256 digest of the shim source.
 * @returns shell script expecting the shim bytes on stdin.
 */
export function environmentBwrapShimCacheScript(digest: string): string {
  if (!DIGEST_RE.test(digest)) throw new RangeError(`Invalid bwrap shim sha256 digest "${digest}".`);
  const guard = homeSubpathSymlinkGuardLines(
    "dsh_owned_cache",
    [".cache", "dsh-wsl", "environment", "bwrap-shim", digest],
    "dsh-environment-bwrap-shim",
  );
  return [
    "set -e",
    "umask 077",
    ...guard,
    `dir="$HOME/.cache/dsh-wsl/environment/bwrap-shim/${digest}"`,
    'target="$dir/bwrap"',
    `if [ -x "$target" ] && [ "$(sha256sum "$target" | cut -d' ' -f1)" = "${digest}" ]; then printf '%s' "$dir"; exit 0; fi`,
    'mkdir -p "$dir"',
    'tmp="$target.$$.tmp"',
    'cat > "$tmp"',
    "chmod 0755 \"$tmp\"",
    "got=$(sha256sum \"$tmp\" | cut -d' ' -f1)",
    `[ "$got" = "${digest}" ] || { rm -f "$tmp"; echo digest-mismatch >&2; exit 1; }`,
    'mv -f "$tmp" "$target"',
    'printf "%s" "$dir"',
  ].join("\n");
}

/** Options for {@link stageBwrapShim}. */
export interface StageBwrapShimOptions {
  /** Target WSL distro name (empty uses WSL default). */
  distro: string;
  /** `wsl.exe` path or `.mjs` test seam. */
  wslPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Injectable distro copy runner (tests substitute). */
  copy?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
}

const stagedBwrapShims = new Map<string, Promise<string>>();

/**
 * Deploy {@link BWRAP_SCOPE_SHIM_SOURCE} into the distro and return the
 * directory that must precede the daemon's original `PATH`.
 *
 * @param options - distro and transport settings, plus a test seam.
 * @returns the shim directory inside the distro.
 */
export async function stageBwrapShim(options: StageBwrapShimOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${BWRAP_SHIM_DIGEST}`;
  const existing = options.copy === undefined ? stagedBwrapShims.get(cacheKey) : undefined;
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  const copy = options.copy ?? ((body: string, data: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, body, data, signal));
  // The cached staged promise is shared by every concurrent caller, so it
  // must not carry the FIRST caller's signal: its cancellation would kill the
  // copy under the others. Each caller races its own signal instead.
  const pending = copy(
    environmentBwrapShimCacheScript(BWRAP_SHIM_DIGEST),
    Buffer.from(BWRAP_SCOPE_SHIM_SOURCE),
    options.copy === undefined ? undefined : options.signal,
  ).then((dir) => {
    const trimmed = dir.trim();
    if (trimmed.length === 0) throw new Error(`distro "${options.distro || "default"}" returned an empty bwrap shim directory`);
    return trimmed;
  });
  if (options.copy === undefined) {
    stagedBwrapShims.set(cacheKey, pending);
    pending.catch(() => {
      if (stagedBwrapShims.get(cacheKey) === pending) stagedBwrapShims.delete(cacheKey);
    });
  }
  return raceProbeAbort(pending, options.signal);
}

/**
 * Locate the official `@deepseek-ai/dsh-exec-host/daemon.js` bundle shipped by
 * the peer package.
 *
 * @returns host path to `daemon.js`.
 */
export function resolveDefaultDaemonPath(): string {
  const require = createRequire(import.meta.url);
  return require.resolve("@deepseek-ai/dsh-exec-host/daemon.js");
}

const stagedDaemons = new Map<string, Promise<string>>();
const verifiedNodes = new Map<string, Promise<string>>();
const resolvedRipgreps = new Map<string, Promise<string | undefined>>();
const managedNodeInstalls = new Map<string, Promise<string>>();
const managedElectronInstalls = new Map<string, Promise<string>>();
const managedRipgrepInstalls = new Map<string, Promise<string>>();
const ensuredRipgreps = new Map<string, Promise<string>>();

/** Forget cached staged-daemon lookups (for tests). */
export function resetEnvironmentDaemonCacheForTests(): void {
  stagedDaemons.clear();
  stagedBwrapShims.clear();
  managedNodeInstalls.clear();
  managedElectronInstalls.clear();
}

/** Forget cached distro Node version checks (for tests). */
export function resetDistroNodeCacheForTests(): void {
  verifiedNodes.clear();
}

/** Forget cached distro ripgrep lookups (for tests). */
export function resetDistroRipgrepCacheForTests(): void {
  resolvedRipgreps.clear();
  managedRipgrepInstalls.clear();
  ensuredRipgreps.clear();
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
async function copyStdinToDistro(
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

/** How long one stdin copy into the distro may take before it is abandoned. */
const COPY_TIMEOUT_MS = 120_000;

/** How long the managed Node archive download may take before it is abandoned. */
const FETCH_TIMEOUT_MS = 10 * 60_000;

/** The most stdout/stderr chunks kept from a copy's `sh -c` (diagnostics only). */
const CAPTURE_CHUNKS = 64;

/** Options for {@link stageEnvironmentDaemon}. */
export interface StageDaemonOptions {
  /** Target WSL distro name (empty uses WSL default). */
  distro: string;
  /** `wsl.exe` path or `.mjs` test seam. */
  wslPath?: string;
  /** Explicit host path to `daemon.js`; resolves peer export when omitted. */
  daemonPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Injectable host reader (tests substitute). */
  readSource?: (path: string) => Promise<Buffer>;
  /** Injectable distro copy runner (tests substitute). */
  copy?: (script: string, binary: Buffer) => Promise<string>;
}

/**
 * Deploy `daemon.js` into
 * `~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js` inside
 * the distro with host+distro sha256 verification. The bundle must carry a
 * protocol banner with a positive major. Caches successful staging per
 * `(wslPath, distro, digest, protocol major)`; failures are forgotten so
 * retries recover immediately.
 *
 * @param options - distro, transport, and optional test seams.
 * @returns staged Linux path inside the distro.
 */
export async function stageEnvironmentDaemon(options: StageDaemonOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const sourcePath = options.daemonPath && options.daemonPath.length > 0
    ? options.daemonPath
    : resolveDefaultDaemonPath();
  const readSource = options.readSource ?? ((path: string) => readFile(path));
  const bytes = await readSource(sourcePath);
  const banner = parseDaemonBanner(bytes);
  const protocolMajor = banner?.protocolMajor;
  if (protocolMajor === undefined || !Number.isInteger(protocolMajor) || protocolMajor < 1) {
    throw new Error(
      `daemon bundle "${sourcePath}" has no valid protocol banner; ` +
        "expected // dsh-exec-host-daemon with protocol major >= 1",
    );
  }
  const digest = createHash("sha256").update(bytes).digest("hex");
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${digest}\u0000${protocolMajor}`;
  const customHooks = options.readSource !== undefined || options.copy !== undefined;
  const existing = customHooks ? undefined : stagedDaemons.get(cacheKey);
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  const script = environmentDaemonCacheScript(digest, protocolMajor);
  // The staged promise is shared by every concurrent caller, so it must not
  // carry the FIRST caller's signal: its cancellation would kill the copy
  // under the others. Each caller races its own abort against the shared work.
  const copy = options.copy ?? ((body: string, data: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, body, data, signal));
  const pending = copy(script, bytes).then((linuxPath) => {
    const trimmed = linuxPath.trim();
    if (trimmed.length === 0) {
      throw new Error(`distro "${options.distro || "default"}" returned an empty daemon path`);
    }
    return trimmed;
  });
  if (!customHooks) {
    stagedDaemons.set(cacheKey, pending);
    pending.catch(() => {
      if (stagedDaemons.get(cacheKey) === pending) stagedDaemons.delete(cacheKey);
    });
  }
  return raceProbeAbort(pending, options.signal);
}

/** Options for {@link resolveDistroNode}. */
export interface ResolveNodeOptions {
  /** Target WSL distro name. */
  distro: string;
  /** `wsl.exe` path or `.mjs` test seam. */
  wslPath?: string;
  /** Node binary or command inside distro; defaults to `"node"`. */
  nodePath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Injectable host runner (tests substitute). */
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}

/**
 * Probe the distro's Node runtime and fail closed unless it satisfies
 * {@link DAEMON_NODE_RANGE}. Caches success per `(wslPath, distro, nodePath)`;
 * forgets failures so installing Node inside WSL works without app restart.
 *
 * @param options - distro, node binary, and optional test runner.
 * @returns verified Node version string (trimmed).
 */
export async function resolveDistroNode(options: ResolveNodeOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${nodePath}`;
  const customRun = options.run !== undefined;
  const existing = customRun ? undefined : verifiedNodes.get(cacheKey);
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  const runner = options.run ?? ((argv: string[], signal?: AbortSignal) => runCapture(argv, signal));
  const probeArgv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "--exec",
    nodePath,
    "-v",
  ];
  const pending = (async () => {
    let rawVersion = "";
    try {
      rawVersion = (await runner(probeArgv)).trim();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `environment-wsl: Node (${DAEMON_NODE_RANGE}) is required inside distro "${options.distro || "default"}" at "${nodePath}", ` +
          `but probing it failed: ${detail}`,
      );
    }
    if (!isSupportedDaemonNode(rawVersion)) {
      throw new Error(
        `environment-wsl: distro "${options.distro || "default"}" has Node "${rawVersion || "unknown"}" at "${nodePath}", ` +
          `which is incompatible with @deepseek-ai/dsh-exec-host/daemon.js (require ${DAEMON_NODE_RANGE}).`,
      );
    }
    return rawVersion;
  })();
  if (!customRun) {
    verifiedNodes.set(cacheKey, pending);
    pending.catch(() => {
      if (verifiedNodes.get(cacheKey) === pending) verifiedNodes.delete(cacheKey);
    });
  }
  return raceProbeAbort(pending, options.signal);
}

/** Detects the distro C library at bootstrap time (`musl` loader or Alpine). */
const NODE_LIBC_PROBE_SCRIPT = [
  "if [ -f /etc/alpine-release ] || ls /lib/ld-musl-*.so.1 >/dev/null 2>&1 || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then",
  "  printf 'musl\\n'",
  "else",
  "  printf 'glibc\\n'",
  "fi",
].join("\n");

/** One probe answering the distro architecture and libc on two lines. */
const NODE_PLATFORM_PROBE_SCRIPT = `uname -m\n${NODE_LIBC_PROBE_SCRIPT}`;

/** Extract a Node archive without `tar`, for minimal distros that ship python3 only (openSUSE Tumbleweed WSL). */
const NODE_PYTHON_TAR_EXTRACT: readonly string[] = [
  "import os, sys, tarfile",
  "archive, dest = sys.argv[1], sys.argv[2]",
  'with tarfile.open(archive, "r:gz") as tf:',
  "    for member in tf.getmembers():",
  '        name = member.name.strip("/")',
  '        parts = [part for part in name.split("/") if part not in ("", ".")]',
  '        if len(parts) < 2 or any(part == ".." for part in parts):',
  "            continue",
  "        target = os.path.join(dest, *parts[1:])",
  "        if member.isdir():",
  "            os.makedirs(target, mode=0o755, exist_ok=True)",
  "        elif member.isfile():",
  "            os.makedirs(os.path.dirname(target), mode=0o755, exist_ok=True)",
  "            source = tf.extractfile(member)",
  "            if source is None:",
  "                continue",
  '            with open(target, "wb") as out:',
  "                while True:",
  "                    chunk = source.read(1024 * 1024)",
  "                    if not chunk:",
  "                        break",
  "                    out.write(chunk)",
  "            os.chmod(target, member.mode & 0o777 or 0o755)",
];

/** Extract the pinned ripgrep member without `tar`, for minimal distros that ship python3 only. */
const RIPGREP_PYTHON_TAR_EXTRACT: readonly string[] = [
  "import os, sys, tarfile",
  "archive, dest, member = sys.argv[1], sys.argv[2], sys.argv[3]",
  'with tarfile.open(archive, "r:gz") as tf:',
  "    try:",
  "        entry = tf.getmember(member)",
  "    except KeyError:",
  "        sys.exit(1)",
  "    if not entry.isfile():",
  "        sys.exit(1)",
  "    target = os.path.join(dest, member)",
  "    os.makedirs(os.path.dirname(target), exist_ok=True)",
  "    source = tf.extractfile(entry)",
  "    if source is None:",
  "        sys.exit(1)",
  '    with open(target, "wb") as out:',
  "        while True:",
  "            chunk = source.read(1024 * 1024)",
  "            if not chunk:",
  "                break",
  "            out.write(chunk)",
];

/** One target's pinned Node archive from the execution-host bootstrap release. */
export interface ManagedNodeBuild {
  /** Node's distribution target, such as `linux-x64`. */
  readonly target: string;
  /** Lowercase SHA-256 of the archive from the release's `SHASUMS256.txt`. */
  readonly sha256: string;
  /** Exact Node version. */
  readonly version: string;
}

/** Quote one string for a POSIX shell's single-quoted word. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Resolve the pinned managed Node build for one distro architecture and libc.
 * glibc x64/arm64 and musl x64 (`linux-x64-musl`, as on Alpine WSL) are
 * supported; an unknown architecture or arm64 musl falls back to the system
 * Node with an explicit remedy.
 *
 * @param arch - `uname -m` output.
 * @param libc - Distro libc (`glibc` by default, or `musl`).
 * @returns the pinned build.
 * @throws {Error} when the release has no Linux build for this architecture/libc.
 */
export function managedNodeBuildForArch(arch: string, libc = "glibc"): ManagedNodeBuild {
  const normalized = arch.trim().toLowerCase();
  const musl = libc.trim().toLowerCase() === "musl";
  const base = normalized === "x86_64" || normalized === "amd64"
    ? "linux-x64"
    : normalized === "aarch64" || normalized === "arm64"
      ? "linux-arm64"
      : undefined;
  if (base === undefined) {
    throw new Error(
      `environment-wsl: no managed Node build for distro architecture "${arch || "unknown"}"; ` +
        `install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`,
    );
  }
  const target = musl ? (base === "linux-x64" ? "linux-x64-musl" : undefined) : base;
  if (target === undefined) {
    throw new Error(
      `environment-wsl: no managed Node build for distro architecture "${arch || "unknown"}" with ${libc} libc; ` +
        `the pinned release ships only linux-x64-musl for musl: install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`,
    );
  }
  const release = BOOTSTRAP_RELEASES[0];
  const build = release.builds.find((candidate) => candidate.target === target
    && candidate.artifact.source === "node-distribution"
    && candidate.artifact.format === "tar.gz");
  const artifact = build?.artifact;
  if (artifact === undefined || artifact.source !== "node-distribution" || artifact.format !== "tar.gz") {
    throw new Error(
      `environment-wsl: the pinned execution-host release names no Node ${target} archive; ` +
        `install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`,
    );
  }
  return { target, sha256: artifact.sha256, version: release.version };
}

/**
 * The distro-side installer script: reuse a verified managed Node, otherwise
 * download the pinned archive with `curl`, verify its SHA-256, extract it into
 * the content-addressed cache and print the binary path. No shell string is
 * interpolated without quoting.
 *
 * @param build - pinned Node build.
 * @param source - HTTPS distribution base.
 * @returns `sh -c` script.
 */
export function managedNodeDownloadScript(build: ManagedNodeBuild, source: string): string {
  const base = source.replace(/\/+$/u, "");
  const url = `${base}/v${build.version}/node-v${build.version}-${build.target}.tar.gz`;
  return managedNodeInstallScript(build, [`curl -fsSL --max-time 120 ${shellQuote(url)} -o "$tmp"`]);
}

/**
 * The host-upload fallback: read the verified archive from stdin, extract it
 * into the same cache and print the binary path. Used when the distro cannot
 * download directly (no `curl`, proxy, or network policy).
 *
 * @param build - pinned Node build.
 * @returns `sh -c` script expecting the archive on stdin.
 */
export function managedNodeUploadScript(build: ManagedNodeBuild): string {
  return managedNodeInstallScript(build, ['cat > "$tmp"']);
}

/**
 * Shared distro-side Node install body: extract into a unique sibling staging
 * directory on the same filesystem, verify the staged binary version and the
 * npm tree, then rename into place so `$dir` is never observed half-written.
 * A single EXIT trap removes the archive and staging tree on any failure or
 * signal; a previous `$dir` is moved aside (and restored on failure) so the
 * final rename never lands in a non-empty directory.
 *
 * @param build - validated pinned build.
 * @param fetchLines - shell lines that write the archive to `"$tmp"`.
 * @returns `sh -c` script printing the published Node binary path.
 */
function managedNodeInstallScript(build: ManagedNodeBuild, fetchLines: readonly string[]): string {
  if (!DIGEST_RE.test(build.sha256)) throw new RangeError(`Invalid Node sha256 digest "${build.sha256}".`);
  if (!/^\d+\.\d+\.\d+$/u.test(build.version)) throw new RangeError(`Invalid managed Node version "${build.version}".`);
  const guard = homeSubpathSymlinkGuardLines(
    "dsh_owned_cache",
    [".cache", "dsh-wsl", "environment", "node", build.version],
    "dsh-managed-node-cache",
  );
  return [
    "set -e",
    "umask 077",
    ...guard,
    'dir="$dsh_owned_cache"',
    'parent=$(dirname "$dir")',
    'target="$dir/bin/node"',
    "node_ready() {",
    '  [ -x "$1/bin/node" ] || return 1',
    '  [ -f "$1/lib/node_modules/npm/bin/npm-cli.js" ] || return 1',
    `  [ "$("$1/bin/node" -v 2>/dev/null)" = "v${build.version}" ]`,
    "}",
    'if node_ready "$dir"; then printf \'%s\' "$target"; exit 0; fi',
    'mkdir -p "$parent"',
    `stage_root=$(mktemp -d "$parent/.node-${build.version}.tmp.XXXXXX")`,
    'trap \'rm -rf "$stage_root"\' EXIT',
    "trap 'exit 1' INT TERM HUP",
    'tmp="$stage_root/archive.tar.gz"',
    'stage="$stage_root/unpack"',
    'mkdir -p "$stage"',
    ...fetchLines,
    'got=$(sha256sum "$tmp" | cut -d\' \' -f1)',
    `[ "$got" = "${build.sha256}" ] || { echo digest-mismatch >&2; exit 1; }`,
    'if command -v tar >/dev/null 2>&1; then',
    '  tar -xzf "$tmp" -C "$stage" --strip-components=1',
    'elif command -v python3 >/dev/null 2>&1; then',
    "python3 - \"$tmp\" \"$stage\" <<'DSH_TAR_PY'",
    ...NODE_PYTHON_TAR_EXTRACT,
    'DSH_TAR_PY',
    'else',
    '  echo "environment-wsl: tar or python3 is required to extract the managed Node archive; install one or set bootstrapNode: false" >&2',
    '  exit 1',
    'fi',
    'rm -f "$tmp"',
    'chmod 0755 "$stage/bin/node"',
    'if ! node_ready "$stage"; then',
    '  echo "environment-wsl: staged Node failed version or completeness check" >&2',
    '  if [ -x "$stage/bin/node" ]; then "$stage/bin/node" -v >&2 || true; fi',
    ...(build.target.endsWith("-musl") ? ['  echo "environment-wsl: the musl Node build needs the distro C++ runtime (Alpine: apk add libstdc++)" >&2'] : []),
    '  exit 1',
    'fi',
    'trash=""',
    'if [ -e "$dir" ]; then',
    `  trash=$(mktemp -d "$parent/.node-${build.version}.old.XXXXXX")`,
    '  if ! mv -T "$dir" "$trash/old"; then rm -rf "$trash"; exit 1; fi',
    'fi',
    'if mv -T "$stage" "$dir"; then',
    '  trap - EXIT INT TERM HUP',
    '  if [ -n "$trash" ]; then rm -rf "$trash"; fi',
    '  rm -rf "$stage_root"',
    '  printf \'%s\' "$target"',
    'else',
    '  if [ -n "$trash" ] && [ ! -e "$dir" ]; then mv -T "$trash/old" "$dir" || true; fi',
    '  exit 1',
    'fi',
  ].join("\n");
}

/** Options for {@link installManagedNode}. */
export interface InstallManagedNodeOptions {
  /** Target WSL distro name (empty uses WSL default). */
  distro: string;
  /** `wsl.exe` path or `.mjs` test seam. */
  wslPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** HTTPS distribution base; defaults to the upstream one. */
  source?: string;
  /** Override `uname -m` detection (tests). */
  arch?: string;
  /** Override libc detection (`glibc` or `musl`; tests). */
  libc?: "glibc" | "musl";
  /** Override the pinned build (tests). */
  build?: ManagedNodeBuild;
  /** Override distro shell runner (tests). */
  runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
  /** Override the stdin archive upload (tests). */
  copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
  /** Override HTTPS fetch (tests). */
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
}

/**
 * Install the pinned execution-host Node into a distro's user cache and return
 * its Linux path. Tries the distro's own `curl` first; if that fails (no
 * curl/proxy/network), downloads on this host, verifies the upstream SHA-256,
 * and streams the archive to the distro's `tar`.
 *
 * @param options - distro, source and test seams.
 * @returns managed Node binary path inside the distro.
 */
export function installManagedNode(options: InstallManagedNodeOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://nodejs.org/dist";
  const buildTag = options.build !== undefined
    ? `${options.build.version}/${options.build.target}/${options.build.sha256}`
    : `auto/${options.arch ?? ""}`;
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000node\u0000${buildTag}\u0000${source}`;
  const existing = managedNodeInstalls.get(cacheKey);
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  // The in-flight install is shared: it must not carry the first caller's
  // signal. The entry is removed on settle so a failure never poisons later
  // retries and a later call re-checks the distro cache.
  const pending = installManagedNodeOnce({ ...options, signal: undefined });
  managedNodeInstalls.set(cacheKey, pending);
  const clear = () => {
    if (managedNodeInstalls.get(cacheKey) === pending) managedNodeInstalls.delete(cacheKey);
  };
  pending.then(clear, clear);
  return raceProbeAbort(pending, options.signal);
}

/** One unshared managed Node install attempt (wrapped by {@link installManagedNode}). */
async function installManagedNodeOnce(options: InstallManagedNodeOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://nodejs.org/dist";
  const runShell = options.runShell
    ?? ((script: string, signal?: AbortSignal) => runCapture([
      ...wslCommand(wslPath),
      ...(options.distro.length > 0 ? ["-d", options.distro] : []),
      "--exec",
      "sh",
      "-c",
      script,
    ], signal));
  let build = options.build;
  if (build === undefined) {
    let arch = options.arch;
    let libc = options.libc;
    if (arch === undefined) {
      const probe = (await runShell(NODE_PLATFORM_PROBE_SCRIPT, options.signal)).trim().split(/\r?\n/u);
      arch = probe[0]?.trim() ?? "";
      if (libc === undefined) libc = probe[1]?.trim() === "musl" ? "musl" : "glibc";
    } else if (libc === undefined) {
      libc = (await runShell(NODE_LIBC_PROBE_SCRIPT, options.signal)).trim() === "musl" ? "musl" : "glibc";
    }
    build = managedNodeBuildForArch(arch ?? "", libc);
  }
  const url = `${source.replace(/\/+$/u, "")}/v${build.version}/node-v${build.version}-${build.target}.tar.gz`;
  let distroFailure: unknown;
  try {
    const installed = (await runShell(managedNodeDownloadScript(build, source), options.signal)).trim();
    if (installed.length > 0) return installed;
    distroFailure = new Error("the distro installer returned an empty path");
  } catch (error) {
    if (options.signal?.aborted) throw error;
    distroFailure = error;
  }

  const fetchBytes = options.fetchBytes ?? (async (target: string, signal?: AbortSignal) => {
    // Bounded: a stalled archive download must not hang the bootstrap for good.
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await fetch(target, { signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]) });
    if (!response.ok) throw new Error(`${String(response.status)} ${response.statusText}`);
    return Buffer.from(await response.arrayBuffer());
  });
  const copyArchive = options.copyArchive
    ?? ((script: string, bytes: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, script, bytes, signal));
  try {
    const bytes = await fetchBytes(url, options.signal);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== build.sha256) {
      throw new Error(`downloaded archive sha256 ${digest} does not match ${build.sha256}`);
    }
    const installed = (await copyArchive(managedNodeUploadScript(build), bytes, options.signal)).trim();
    if (installed.length === 0) throw new Error("the distro upload installer returned an empty path");
    return installed;
  } catch (hostFailure) {
    if (options.signal?.aborted) throw hostFailure;
    const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);
    throw new Error(
      `environment-wsl: could not install managed Node ${build.version} (${build.target}) in distro "${options.distro || "default"}"; ` +
        `distro download: ${detail(distroFailure)}; host fallback: ${detail(hostFailure)}. ` +
        `Install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`,
    );
  }
}

/** Options for {@link ensureDistroNode}. */
export interface EnsureDistroNodeOptions extends ResolveNodeOptions {
  /** Install the pinned managed Node when the system Node is missing or unsupported. Default true. */
  bootstrap?: boolean;
  /** HTTPS distribution base for the managed Node. */
  source?: string;
  /** Override `uname -m` detection (tests). */
  arch?: string;
  /** Override libc detection (`glibc` or `musl`; tests). */
  libc?: "glibc" | "musl";
  /** Override the managed install (tests). */
  install?: (signal?: AbortSignal) => Promise<string>;
}

/**
 * Ensure a distro has a daemon-compatible Node. Uses the configured/system
 * binary when it satisfies {@link DAEMON_NODE_RANGE}; otherwise installs the
 * upstream-pinned managed Node (unless `bootstrap` is false) and verifies it.
 *
 * @param options - distro, node path, bootstrap and test seams.
 * @returns the node path to launch the daemon with.
 */
export async function ensureDistroNode(options: EnsureDistroNodeOptions): Promise<string> {
  const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
  let systemFailure: unknown;
  try {
    await resolveDistroNode({ ...options, nodePath });
    return nodePath;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    systemFailure = error;
  }
  if (options.bootstrap === false) throw systemFailure;
  const install = options.install
    ?? ((signal?: AbortSignal) => installManagedNode({
      distro: options.distro,
      wslPath: options.wslPath,
      source: options.source,
      arch: options.arch,
      libc: options.libc,
      signal,
    }));
  let managed: string;
  try {
    managed = await install(options.signal);
  } catch (error) {
    const detail = (value: unknown): string => value instanceof Error ? value.message : String(value);
    throw new Error(
      `environment-wsl: distro "${options.distro || "default"}" has no usable Node at "${nodePath}" and the managed Node bootstrap failed: ` +
        `${detail(error)}. System check: ${detail(systemFailure)}`,
    );
  }
  await resolveDistroNode({ ...options, nodePath: managed });
  return managed;
}


/** Execution runtime that hosts the WSL daemon process. */
export type DaemonRuntime = "node" | "electron";

/** Known official Electron Linux archives with V8 15.2.124.45-electron.0 (DSH Electron 44.11.5). */
const PINNED_ELECTRON_SHA256: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "44.11.5": {
    "linux-x64": "765b846228245704d7796aaa8621b753cc5bbb9aec8d7ccd32c5fc268aa0348a",
    "linux-arm64": "0bf637f2cecbd000a158d25b956b7982e30fd720a7537084f024a1a367f6cb11",
  },
};

/** One official Electron Linux archive used as the Linux daemon runtime. */
export interface ManagedElectronBuild {
  readonly version: string;
  readonly target: "linux-x64" | "linux-arm64";
  readonly sha256: string;
}

/**
 * Select the pinned Linux Electron archive for the distro architecture.
 * Electron's Node mode uses the same V8 build as the Desktop Host, so
 * `node:v8` exec-host frames stay compatible across Windows and Linux.
 *
 * @param arch - `uname -m` output.
 * @param version - Electron version; empty uses the Host's Electron version.
 * @param sha256 - optional explicit checksum for a non-pinned version/target.
 * @returns archive identity.
 */
export function managedElectronBuildForArch(
  arch: string,
  version = "",
  sha256 = "",
): ManagedElectronBuild {
  const normalized = arch.trim().toLowerCase();
  const target = normalized === "x86_64" || normalized === "amd64"
    ? "linux-x64"
    : normalized === "aarch64" || normalized === "arm64"
      ? "linux-arm64"
      : undefined;
  if (target === undefined) throw new RangeError(`environment-wsl: Electron runtime is not available for architecture "${arch || "unknown"}"`);
  const resolvedVersion = version.trim() || String(process.versions.electron ?? "").trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(resolvedVersion)) {
    throw new RangeError(`environment-wsl: electronVersion must be an Electron release version when daemonRuntime is "electron" (Host Electron: ${JSON.stringify(process.versions.electron ?? null)})`);
  }
  const pinned = sha256.trim() || PINNED_ELECTRON_SHA256[resolvedVersion]?.[target] || "";
  if (!DIGEST_RE.test(pinned)) {
    throw new RangeError(`environment-wsl: no pinned Electron ${resolvedVersion} ${target} checksum is known; set electronSha256 from the official SHASUMS256.txt`);
  }
  return { version: resolvedVersion, target, sha256: pinned };
}

/** Official Electron release archive URL for one build. */
export function managedElectronDownloadUrl(build: ManagedElectronBuild, source = "https://github.com/electron/electron/releases/download"): string {
  return `${source.replace(/\/+$/u, "")}/v${build.version}/electron-v${build.version}-${build.target}.zip`;
}

/**
 * Perl fallback for distros without `unzip` (a fresh Debian has Perl's
 * IO::Uncompress::Unzip but no zip command). It validates entry names and
 * extracts with user-only-safe modes; the Electron binary is chmodded by the
 * caller afterwards.
 */
const PERL_UNZIP_SCRIPT = String.raw`use strict; use warnings; use IO::Uncompress::Unzip qw($UnzipError); use File::Path qw(make_path); use File::Basename qw(dirname);
my ($zipfile, $dir) = @ARGV;
my $z = IO::Uncompress::Unzip->new($zipfile) or die "environment-wsl: cannot open Electron archive: $UnzipError\n";
my $status = 1;
while ($status > 0) {
  my $h = $z->getHeaderInfo();
  my $name = $h->{Name};
  die "environment-wsl: unsafe archive entry: $name\n" if $name eq "" || $name =~ m{^/} || $name =~ m{(^|/)\.\.(/|$)} || $name =~ m{\\} || $name =~ m{\0};
  my $out = "$dir/$name";
  if ($name =~ m{/$}) {
    make_path($out); chmod 0755, $out;
  } else {
    make_path(dirname($out));
    open(my $fh, ">", $out) or die "environment-wsl: cannot write $out: $!\n";
    binmode($fh);
    my $buf;
    while (($status = $z->read($buf)) > 0) { print $fh $buf or die "environment-wsl: cannot write $out: $!\n"; }
    die "environment-wsl: cannot read $name: $UnzipError\n" if $status < 0;
    close($fh) or die "environment-wsl: cannot close $out: $!\n";
    chmod 0755, $out;
  }
  $status = $z->nextStream();
  last if $status < 0;
}
die "environment-wsl: cannot read archive: $UnzipError\n" if $status < 0;
`;

/** The Linux Electron archive targets this plugin provisions. */
const MANAGED_ELECTRON_TARGET_RE = /^linux-(?:x64|arm64)$/u;

/**
 * Validate one managed Electron build before any of its fields reaches a
 * generated `sh -c` script. Every script interpolates the same three fields
 * into double-quoted shell text, so every script validates them identically:
 * a value that is not a digest, a release version or a known target is a
 * programming error upstream, never a shell word.
 *
 * @param build - the pinned build.
 * @throws {RangeError} naming the first invalid field.
 */
function assertManagedElectronBuild(build: ManagedElectronBuild): void {
  if (!DIGEST_RE.test(build.sha256)) throw new RangeError(`Invalid managed Electron sha256 digest "${build.sha256}".`);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(build.version)) throw new RangeError(`Invalid managed Electron version "${build.version}".`);
  if (!MANAGED_ELECTRON_TARGET_RE.test(build.target)) throw new RangeError(`Invalid managed Electron target "${build.target}".`);
}

/**
 * The cache directory and the symlink guard both Electron scripts share: the
 * directory is only ever addressed through the guarded variable, and the guard
 * refuses the first symlinked parent below HOME before the path is read.
 *
 * @param build - validated build.
 * @returns the `sh` lines to prepend, and the guarded `dir=` assignment.
 */
function managedElectronCacheLines(build: ManagedElectronBuild): { lines: string[]; dir: string } {
  assertManagedElectronBuild(build);
  const guard = homeSubpathSymlinkGuardLines(
    "dsh_owned_cache",
    [".cache", "dsh-wsl", "environment", "electron", build.version, build.target],
    "dsh-managed-electron-cache",
  );
  return { lines: guard, dir: 'dir="$dsh_owned_cache"' };
}

/** Shared POSIX `sh` function checking a complete, digest-matching Electron tree. */
function electronReadyFunctionLines(build: ManagedElectronBuild): string[] {
  return [
    "electron_ready() {",
    '  [ -x "$1/electron" ] || return 1',
    '  [ -f "$1/resources.pak" ] || return 1',
    `  [ "$(cat "$1/archive.sha256" 2>/dev/null || true)" = "${build.sha256}" ]`,
    "}",
  ];
}

/** Distro-side extraction script expecting the verified Electron zip on stdin. */
export function managedElectronUploadScript(build: ManagedElectronBuild): string {
  const { lines: guard, dir } = managedElectronCacheLines(build);
  const perlUnzipBase64 = Buffer.from(PERL_UNZIP_SCRIPT, "utf8").toString("base64");
  return [
    "set -e",
    "umask 077",
    ...guard,
    dir,
    'parent=$(dirname "$dir")',
    'target="$dir/electron"',
    ...electronReadyFunctionLines(build),
    'if electron_ready "$dir"; then printf \'%s\' "$target"; exit 0; fi',
    'if ! command -v unzip >/dev/null 2>&1 && ! command -v bsdtar >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1 && ! { command -v perl >/dev/null 2>&1 && perl -MIO::Uncompress::Unzip -e 1 >/dev/null 2>&1; }; then',
    '  echo "environment-wsl: no ZIP extractor is available in this distro (tried unzip, bsdtar, python3, perl IO::Uncompress::Unzip)" >&2',
    '  exit 73',
    'fi',
    'mkdir -p "$parent"',
    `stage_root=$(mktemp -d "$parent/.electron-${build.version}-${build.target}.tmp.XXXXXX")`,
    'trap \'rm -rf "$stage_root"\' EXIT',
    "trap 'exit 1' INT TERM HUP",
    'tmp="$stage_root/archive.zip"',
    'stage="$stage_root/unpack"',
    'mkdir -p "$stage"',
    'extract_zip() {',
    '  if command -v unzip >/dev/null 2>&1; then unzip -q -o "$tmp" -d "$stage" >/dev/null; return 0; fi',
    '  if command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$tmp" -C "$stage"; return 0; fi',
    '  if command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$tmp" "$stage" >/dev/null; return 0; fi',
    `  if command -v perl >/dev/null 2>&1 && perl -MIO::Uncompress::Unzip -e 1 >/dev/null 2>&1; then printf '%s' '${perlUnzipBase64}' | base64 -d | perl - "$tmp" "$stage"; return 0; fi`,
    '  echo "environment-wsl: no ZIP extractor is available in this distro (tried unzip, bsdtar, python3, perl IO::Uncompress::Unzip); install one or set electronPath" >&2',
    '  return 1',
    '}',
    'cat > "$tmp"',
    'got=$(sha256sum "$tmp" | cut -d\' \' -f1)',
    `[ "$got" = "${build.sha256}" ] || { echo digest-mismatch >&2; exit 1; }`,
    'extract_zip',
    'rm -f "$tmp"',
    'chmod 0755 "$stage/electron"',
    // Electron links GTK/NSS/ALSA dynamically: on a minimal distro `--version`
    // fails in ld.so until ensureElectronRuntime installs those libraries, so
    // accept that specific failure here and still reject wrong versions.
    'electron_version_rc=0',
    'electron_version_out=$("$stage/electron" --version 2>&1) || electron_version_rc=$?',
    'case "$electron_version_out" in',
    '  *"error while loading shared libraries"*|*"cannot open shared object file"*) : ;;',
    '  *) [ "$electron_version_rc" -eq 0 ] || { echo "environment-wsl: staged Electron --version failed" >&2; exit 1; } ;;',
    'esac',
    'case "$electron_version_out" in',
    `  *"v${build.version}"*) : ;;`,
    `  v*) echo "environment-wsl: staged Electron version mismatch (expected v${build.version})" >&2; exit 1 ;;`,
    '  ?*) : ;;',
    '  *) echo "environment-wsl: staged Electron binary produced no --version output" >&2; exit 1 ;;',
    'esac',
    `printf '%s\\n' "${build.sha256}" > "$stage/archive.sha256"`,
    'electron_ready "$stage" || { echo "staged Electron failed completeness check" >&2; exit 1; }',
    'trash=""',
    'if [ -e "$dir" ]; then',
    `  trash=$(mktemp -d "$parent/.electron-${build.version}-${build.target}.old.XXXXXX")`,
    '  if ! mv -T "$dir" "$trash/old"; then rm -rf "$trash"; exit 1; fi',
    'fi',
    'if mv -T "$stage" "$dir"; then',
    '  trap - EXIT INT TERM HUP',
    '  if [ -n "$trash" ]; then rm -rf "$trash"; fi',
    '  rm -rf "$stage_root"',
    '  printf \'%s\' "$target"',
    'else',
    '  if [ -n "$trash" ] && [ ! -e "$dir" ]; then mv -T "$trash/old" "$dir" || true; fi',
    '  exit 1',
    'fi',
  ].join("\n");
}

/**
 * Cheap no-network check for an already verified Electron archive in the distro.
 *
 * The check decides whether a download can be skipped, so it trusts whatever
 * the cache directory holds. It therefore walks the same guarded path as the
 * upload script: if any parent below HOME is a symlink (a redirected cache
 * holding an `electron` binary and a matching `archive.sha256`), the check
 * refuses instead of reporting a cache hit. A cache miss prints nothing, which
 * the caller treats as "not installed".
 */
export function managedElectronCheckScript(build: ManagedElectronBuild): string {
  const { lines: guard, dir } = managedElectronCacheLines(build);
  return [
    ...guard,
    dir,
    'target="$dir/electron"',
    ...electronReadyFunctionLines(build),
    'if electron_ready "$dir"; then printf \'%s\' "$target"; fi',
  ].join("\n");
}

/** User-facing preparation phase for the managed Electron runtime. */
export type RuntimePreparationPhase = "checking" | "downloading" | "verifying" | "installing" | "dependencies" | "probing" | "ready" | "error";
/** Progress event emitted while preparing a distro's Electron runtime. */
export interface RuntimePreparationEvent { distro: string; phase: RuntimePreparationPhase; loadedBytes?: number; totalBytes?: number; message?: string; timestamp: number }
/** Latest in-memory preparation state per distro. Never persists credentials or file contents. */
const runtimePreparationStates = new Map<string, RuntimePreparationEvent>();
/** Record and publish one runtime preparation event. @param event - progress to store. */
export function reportRuntimeProgress(event: RuntimePreparationEvent): void { runtimePreparationStates.set(event.distro || "default", event); }
/** Return the latest runtime preparation state for each distro. */
export function runtimePreparationSnapshots(): RuntimePreparationEvent[] { return [...runtimePreparationStates.values()].map((entry) => ({ ...entry })); }
/** Clear all in-memory preparation state (tests / plugin reload). */
export function resetRuntimePreparation(): void {
  runtimePreparationStates.clear();
  managedNodeInstalls.clear();
  managedElectronInstalls.clear();
  managedRipgrepInstalls.clear();
  ensuredRipgreps.clear();
}

/** Last diagnostic stage observed for one remote Session's workspace-changes recorder. */
export interface WorkspaceChangesDiagnostic { sessionId: string; stage: string; error?: string; entries?: number; timestamp: number }
const workspaceChangesDiagnostics = new Map<string, WorkspaceChangesDiagnostic>();
/** Record the latest non-secret recorder diagnostic stage. @param sessionId - Session or "global". @param stage - stable stage/error marker. @param detail - optional error text or entry count. */
export function reportWorkspaceChangesDiagnostic(sessionId: string, stage: string, detail?: string | number): void {
  const prior = workspaceChangesDiagnostics.get(sessionId);
  workspaceChangesDiagnostics.set(sessionId, { sessionId, stage, timestamp: Date.now(), ...(typeof detail === "string" ? { error: detail.slice(0, 500) } : {}), ...(typeof detail === "number" ? { entries: detail } : {}) });
  void prior;
  // Desktop Host has Electron in process.versions; automated Node tests stay
  // in memory unless they opt into a temporary diagnostic file explicitly.
  const override = (process.env.DSH_WSL_DIAGNOSTIC_FILE ?? "").trim();
  if (override.length === 0 && typeof process.versions.electron !== "string") return;
  try {
    const file = override || join(resolveDshHome(), "cache", "dsh-plugin-wsl-env", "workspace-changes-status.json");
    atomicWriteJson(file, { version: 1, updatedAt: Date.now(), sessions: workspaceChangesDiagnosticSnapshots() }, { pretty: false });
  } catch { /* diagnostics are advisory and never fail a turn */ }
}
/** Return latest workspace-changes diagnostics per Session. */
export function workspaceChangesDiagnosticSnapshots(): WorkspaceChangesDiagnostic[] { return [...workspaceChangesDiagnostics.values()].map((entry) => ({ ...entry })); }
/** Clear diagnostics (tests). */
export function resetWorkspaceChangesDiagnostics(): void { workspaceChangesDiagnostics.clear(); }

/** Options for {@link installManagedElectron}. */
export interface InstallManagedElectronOptions {
  distro: string;
  wslPath?: string;
  version?: string;
  sha256?: string;
  source?: string;
  signal?: AbortSignal;
  arch?: string;
  build?: ManagedElectronBuild;
  /** Allow installing a missing ZIP extractor as distro root; default false. */
  autoInstallSystemLibs?: boolean;
  runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
  copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
  /** Override installing a ZIP extractor when the distro has none (tests). */
  repairExtractor?: (signal?: AbortSignal) => Promise<void>;
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
  onProgress?: (event: Omit<RuntimePreparationEvent, "distro" | "timestamp">) => void;
}

/**
 * Download the verified official Linux Electron zip on the Host and stream it
 * into the distro's owned cache. Returns the Electron executable path.
 */
export function installManagedElectron(options: InstallManagedElectronOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://github.com/electron/electron/releases/download";
  const buildTag = options.build !== undefined
    ? `${options.build.version}/${options.build.target}/${options.build.sha256}`
    : `${options.version ?? "host"}/${options.arch ?? "auto"}/${options.sha256 ?? ""}`;
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000electron\u0000${buildTag}\u0000${source}\u0000${options.autoInstallSystemLibs === true ? "1" : "0"}`;
  const existing = managedElectronInstalls.get(cacheKey);
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  // Shared in-flight work outlives any single caller's abort signal; the map
  // entry is dropped on settle so failures and config changes never stick.
  const pending = installManagedElectronOnce({ ...options, signal: undefined });
  managedElectronInstalls.set(cacheKey, pending);
  const clear = () => {
    if (managedElectronInstalls.get(cacheKey) === pending) managedElectronInstalls.delete(cacheKey);
  };
  pending.then(clear, clear);
  return raceProbeAbort(pending, options.signal);
}

/** One unshared managed Electron install attempt (wrapped by {@link installManagedElectron}). */
async function installManagedElectronOnce(options: InstallManagedElectronOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const runShell = options.runShell
    ?? ((script: string, signal?: AbortSignal) => runCapture([
      ...wslCommand(wslPath),
      ...(options.distro.length > 0 ? ["-d", options.distro] : []),
      "--exec", "sh", "-c", script,
    ], signal));
  const arch = options.arch ?? (await runShell("uname -m", options.signal)).trim();
  const build = options.build ?? managedElectronBuildForArch(arch, options.version, options.sha256);
  const url = managedElectronDownloadUrl(build, options.source);
  const emit = (event: Omit<RuntimePreparationEvent, "distro" | "timestamp">) => { try { options.onProgress?.(event); } catch { /* progress is advisory */ } };
  try {
    const existing = (await runShell(managedElectronCheckScript(build), options.signal)).trim();
    if (existing.length > 0) { emit({ phase: "ready" }); return existing; }
  } catch {
    // A failed cache check falls through to the verified download/upload path.
  }
  const fetchBytes = options.fetchBytes ?? (async (target: string, signal?: AbortSignal) => {
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await fetch(target, { signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]) });
    if (!response.ok) throw new Error(`${String(response.status)} ${response.statusText}`);
    const totalHeader = Number(response.headers.get("content-length") ?? ""); const totalBytes = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;
    if (response.body === null) { const whole = Buffer.from(await response.arrayBuffer()); emit({ phase: "downloading", loadedBytes: whole.length, ...(totalBytes === undefined ? {} : { totalBytes }) }); return whole; }
    const reader = response.body.getReader(); const chunks: Buffer[] = []; let loadedBytes = 0;
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (value !== undefined) { const chunk = Buffer.from(value); chunks.push(chunk); loadedBytes += chunk.length; emit({ phase: "downloading", loadedBytes, ...(totalBytes === undefined ? {} : { totalBytes }) }); } }
    return Buffer.concat(chunks);
  });
  const copyArchive = options.copyArchive
    ?? ((script: string, bytes: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, script, bytes, signal));
  try {
    const bytes = await fetchBytes(url, options.signal);
    emit({ phase: "verifying", loadedBytes: bytes.length, totalBytes: bytes.length });
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== build.sha256) throw new Error(`downloaded archive sha256 ${digest} does not match ${build.sha256}`);
    emit({ phase: "installing", loadedBytes: bytes.length, totalBytes: bytes.length });
    const uploadScript = managedElectronUploadScript(build);
    let installed: string;
    try {
      installed = (await copyArchive(uploadScript, bytes, options.signal)).trim();
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      if (!/no ZIP extractor is available|exit 73\b/u.test(detail)) throw error;
      if (options.autoInstallSystemLibs !== true) {
        throw new Error(`no ZIP extractor is available in this distro; ${electronExtractorRemedy(options.distro)}`);
      }
      const repairExtractor = options.repairExtractor ?? (options.copyArchive === undefined
        ? (signal?: AbortSignal) => installElectronArchiveExtractor({ distro: options.distro, wslPath, signal, autoInstallSystemLibs: true })
        : undefined);
      if (repairExtractor === undefined) {
        throw new Error(`no ZIP extractor is available in this distro; ${electronExtractorRemedy(options.distro)}`);
      }
      emit({ phase: "dependencies", loadedBytes: bytes.length, totalBytes: bytes.length });
      await repairExtractor(options.signal);
      if (options.signal?.aborted) throw options.signal.reason;
      installed = (await copyArchive(uploadScript, bytes, options.signal)).trim();
    }
    if (installed.length === 0) throw new Error("the Electron upload installer returned an empty path");
    emit({ phase: "ready", loadedBytes: bytes.length, totalBytes: bytes.length });
    return installed;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`environment-wsl: could not install Electron ${build.version} (${build.target}) in distro "${options.distro || "default"}": ${detail}. Install it manually and set electronPath.`);
  }
}

/** Packages providing Electron's Linux runtime libraries on apt-based distros. */
const ELECTRON_APT_PACKAGE_CHOICES = [
  "libgtk-3-0t64|libgtk-3-0",
  "libnss3",
  "libnspr4",
  "libasound2t64|libasound2",
  "libgbm1",
  "libatspi2.0-0t64|libatspi2.0-0",
  "libatk1.0-0t64|libatk1.0-0",
  "libatk-bridge2.0-0t64|libatk-bridge2.0-0",
  "libcups2t64|libcups2",
  "libcairo2",
  "libpango-1.0-0",
  "libnotify4",
  "libxss1",
  "libxtst6",
  "libsecret-1-0",
  "xdg-utils",
  "libdrm2",
  "libxkbcommon0",
  "libx11-6",
  "libxcb1",
  "libxcomposite1",
  "libxdamage1",
  "libxext6",
  "libxfixes3",
  "libxrandr2",
];

/**
 * Manual remediation text when root package installation has not been opted in.
 * Includes concrete distro package manager commands (pacman without `-Sy`/`-Syu`)
 * and names the `autoInstallSystemLibs` opt-in switch.
 */
function electronExtractorRemedy(distro: string): string {
  const target = distro || "default";
  return (
    `automatic root package installation is disabled. To install a ZIP extractor manually, run as root inside distro "${target}" one of: ` +
    "`apt-get update && apt-get install -y unzip` | `dnf install -y unzip` | `zypper install -y unzip` | `pacman -S --needed unzip` " +
    `(install via \`wsl.exe -d ${target} -u root --exec sh\`, or set autoInstallSystemLibs: true to allow automatic installation)`
  );
}

/** Manual remediation text for missing Electron shared libraries. */
function electronSharedLibraryRemedy(distro: string): string {
  const target = distro || "default";
  return (
    `automatic root package installation is disabled. To install Electron runtime libraries manually, run as root inside distro "${target}" one of: ` +
    "`apt-get update && apt-get install -y libgtk-3-0 libnss3 libnspr4 libasound2 libgbm1 libatspi2.0-0 libatk1.0-0 libcups2 libcairo2 libpango-1.0-0 libnotify4 libxss1 libxtst6 libsecret-1-0 xdg-utils` | " +
    "`dnf install -y gtk3 nss nspr alsa-lib mesa-libgbm at-spi2-core atk cups-libs cairo pango libnotify libXScrnSaver libXtst libsecret xdg-utils` | " +
    "`pacman -S --needed gtk3 nss nspr alsa-lib mesa at-spi2-core libcups cairo pango libnotify libxss libxtst libsecret xdg-utils` " +
    `(via \`wsl.exe -d ${target} -u root --exec sh\`, or set autoInstallSystemLibs: true to allow automatic installation)`
  );
}

/**
 * Install the Linux shared libraries the Electron binary needs. Minimal Debian,
 * Fedora, openSUSE and Arch installations lack glib/GTK/NSS/ALSA even though
 * Electron is only used as a Node-mode runtime. The command runs as distro root
 * through `wsl.exe -u root` and therefore REFUSES to run unless
 * `autoInstallSystemLibs` is explicitly `true`. apt uses Debian 13/Ubuntu 24 t64
 * names with their older alternatives; dnf/zypper/pacman use native names.
 * pacman uses `-S --needed --noconfirm` (never `-Sy` partial upgrade or `-Syu`
 * full system upgrade mid-install).
 *
 * @param options - distro, wsl executable, opt-in flag, cancellation and a test runner seam.
 * @returns when the distro package manager finished successfully.
 */
export async function installElectronRuntimeDependencies(options: {
  distro: string;
  wslPath?: string;
  /** Explicit opt-in for running package installation as distro root. Default false. */
  autoInstallSystemLibs?: boolean;
  signal?: AbortSignal;
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<void> {
  if (options.autoInstallSystemLibs !== true) {
    throw new Error(`environment-wsl: refusing automatic root package installation in distro "${options.distro || "default"}": ${electronSharedLibraryRemedy(options.distro)}`);
  }
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const choices = ELECTRON_APT_PACKAGE_CHOICES.map((choice) => `'${choice}'`).join(" ");
  const script = [
    "set -e",
    'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"; export PATH',
    "if command -v apt-get >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -qq",
    "  packages=''",
    `  for choice in ${choices}; do`,
    "    chosen=''",
    "    for pkg in $(printf '%s' \"$choice\" | tr '|' ' '); do",
    "      if apt-cache show \"$pkg\" >/dev/null 2>&1; then chosen=\"$pkg\"; break; fi",
    "    done",
    '    if [ -z "$chosen" ]; then echo "required Electron dependency package not found: $choice" >&2; exit 1; fi',
    '    packages="$packages $chosen"',
    "  done",
    "  apt-get install -y --no-install-recommends $packages",
    "elif command -v dnf >/dev/null 2>&1; then",
    "  dnf install -y --setopt=install_weak_deps=False gtk3 nss nspr alsa-lib mesa-libgbm at-spi2-core atk at-spi2-atk cups-libs cairo pango libnotify libXScrnSaver libXtst libsecret xdg-utils libdrm libxkbcommon libX11 libxcb libXcomposite libXdamage libXext libXfixes libXrandr dbus-libs",
    "elif command -v zypper >/dev/null 2>&1; then",
    "  zypper --non-interactive refresh",
    "  zypper --non-interactive install --no-recommends libgtk-3-0 mozilla-nss mozilla-nspr libasound2 libgbm1 at-spi2-core libatk-1_0-0 libatk-bridge-2_0-0 libcups2 libcairo2 libpango-1_0-0 libnotify4 libXss1 libXtst6 libsecret-1-0 xdg-utils libdrm2 libxkbcommon0 libX11-6 libxcb1 libXcomposite1 libXdamage1 libXext6 libXfixes3 libXrandr2 dbus-1",
    "elif command -v pacman >/dev/null 2>&1; then",
    "  pacman -S --needed --noconfirm gtk3 nss nspr alsa-lib mesa at-spi2-core libcups cairo pango libnotify libxss libxtst libsecret xdg-utils libdrm libxkbcommon libx11 libxcb libxcomposite libxdamage libxext libxfixes libxrandr dbus",
    "else",
    "  echo 'no supported package manager (apt-get, dnf, zypper or pacman) found in this distro' >&2",
    "  exit 127",
    "fi",
  ].join("\n");
  const argv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "-u", "root",
    "--exec", "sh", "-c", script,
  ];
  const run = options.run ?? ((command: string[], signal?: AbortSignal) => runCapture(command, signal, FETCH_TIMEOUT_MS));
  await run(argv, options.signal);
}

/**
 * Install `unzip` as distro root when a minimal userspace has no ZIP extractor
 * at all (debian:stable-slim ships neither unzip, bsdtar, python3 nor Perl's
 * IO::Uncompress::Unzip). Only invoked after the upload script exits with its
 * extractor-missing sentinel; the already downloaded archive is then uploaded
 * again without re-downloading.
 *
 * @param options - distro, wsl executable, cancellation and a test runner seam.
 * @returns when the distro package manager finished successfully.
 */
export async function installElectronArchiveExtractor(options: {
  distro: string;
  wslPath?: string;
  /** Explicit opt-in for running package installation as distro root. Default false. */
  autoInstallSystemLibs?: boolean;
  signal?: AbortSignal;
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<void> {
  if (options.autoInstallSystemLibs !== true) {
    throw new Error(`environment-wsl: refusing automatic root package installation in distro "${options.distro || "default"}": ${electronExtractorRemedy(options.distro)}`);
  }
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const script = [
    "set -e",
    'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"; export PATH',
    "if command -v apt-get >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -qq",
    "  apt-get install -y --no-install-recommends unzip",
    "elif command -v dnf >/dev/null 2>&1; then",
    "  dnf install -y --setopt=install_weak_deps=False unzip",
    "elif command -v zypper >/dev/null 2>&1; then",
    "  zypper --non-interactive refresh",
    "  zypper --non-interactive install --no-recommends unzip",
    "elif command -v pacman >/dev/null 2>&1; then",
    "  pacman -S --needed --noconfirm unzip",
    "else",
    "  echo 'no supported package manager (apt-get, dnf, zypper or pacman) found in this distro; install unzip, bsdtar, python3, or Perl IO::Uncompress::Unzip for the Electron runtime' >&2",
    "  exit 127",
    "fi",
  ].join("\n");
  const argv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "-u", "root",
    "--exec", "sh", "-c", script,
  ];
  const run = options.run ?? ((command: string[], signal?: AbortSignal) => runCapture(command, signal, FETCH_TIMEOUT_MS));
  await run(argv, options.signal);
}

/** Whether an Electron probe failure reports a dynamically linked shared library missing. */
function isMissingElectronSharedLibrary(detail: string): boolean {
  return /error while loading shared libraries|cannot open shared object file|lib[^\s:]*\.so[^\s:]*:.*not found/iu.test(detail);
}

/** Options for {@link ensureElectronRuntime}. */
export interface EnsureElectronOptions {
  distro: string;
  wslPath?: string;
  electronPath?: string;
  electronVersion?: string;
  electronSha256?: string;
  electronSource?: string;
  /** Expected Host V8 build; defaults to this process's V8 (Electron Host). */
  expectedV8?: string;
  /** Allow installing missing Linux shared libraries or unzip as distro root; default false. */
  autoInstallSystemLibs?: boolean;
  signal?: AbortSignal;
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
  install?: (signal?: AbortSignal) => Promise<string>;
  /** Override automatic installation of missing Linux shared libraries (tests). */
  repairDependencies?: (signal?: AbortSignal) => Promise<void>;
  onProgress?: InstallManagedElectronOptions["onProgress"];
}

/**
 * Prepare and verify the Linux Electron Node-mode runtime. Refuses a runtime
 * whose V8 build differs from the Host, because rc.4 exec-host frames use
 * `node:v8` serialization and cannot cross incompatible V8 builds.
 */
export async function ensureElectronRuntime(options: EnsureElectronOptions): Promise<string> {
  const configured = options.electronPath?.trim() ?? "";
  const runner = options.run ?? ((argv: string[], signal?: AbortSignal) => runCapture(argv, signal));
  const electronPath = configured.length > 0
    ? configured
    : await (options.install ?? (() => installManagedElectron({
      distro: options.distro,
      wslPath: options.wslPath,
      version: options.electronVersion,
      sha256: options.electronSha256,
      source: options.electronSource,
      signal: options.signal,
      onProgress: options.onProgress,
      autoInstallSystemLibs: options.autoInstallSystemLibs,
    })))(options.signal);
  if (options.signal?.aborted) throw options.signal.reason;
  const expectedV8 = (options.expectedV8 ?? String(process.versions.v8 ?? "")).trim();
  const probeArgv = [
    ...wslCommand(options.wslPath ?? DEFAULT_WSL_PATH),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "--exec", "env", "ELECTRON_RUN_AS_NODE=1", electronPath,
    "-p", "JSON.stringify(process.versions)",
  ];
  let raw: string;
  try {
    raw = await runner(probeArgv, options.signal);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!isMissingElectronSharedLibrary(detail)) {
      throw new Error(`environment-wsl: could not probe the Electron runtime at "${electronPath}": ${detail}`);
    }
    if (options.autoInstallSystemLibs !== true) {
      throw new Error(
        `environment-wsl: Electron runtime at "${electronPath}" is missing Linux shared libraries (${detail}); ` +
          electronSharedLibraryRemedy(options.distro),
      );
    }
    const repair = options.repairDependencies ?? (options.run === undefined
      ? (signal?: AbortSignal) => installElectronRuntimeDependencies({ distro: options.distro, wslPath: options.wslPath, signal, autoInstallSystemLibs: true })
      : undefined);
    if (repair === undefined) {
      throw new Error(
        `environment-wsl: Electron runtime at "${electronPath}" is missing Linux shared libraries (${detail}); ` +
          electronSharedLibraryRemedy(options.distro),
      );
    }
    try {
      options.onProgress?.({ phase: "dependencies" });
      await repair(options.signal);
      if (options.signal?.aborted) throw options.signal.reason;
      raw = await runner(probeArgv, options.signal);
    } catch (repairError) {
      if (options.signal?.aborted) throw options.signal.reason;
      const repairDetail = repairError instanceof Error ? repairError.message : String(repairError);
      throw new Error(`environment-wsl: Electron runtime at "${electronPath}" is missing Linux shared libraries and automatic dependency installation failed: ${repairDetail}. Install the Electron runtime libraries with the distro's package manager, or set electronPath to a usable runtime.`);
    }
  }
  let versions: { electron?: unknown; v8?: unknown; node?: unknown };
  try { versions = JSON.parse(raw.trim().split(/\r?\n/u).at(-1) ?? ""); }
  catch { throw new Error(`environment-wsl: Electron runtime probe at "${electronPath}" did not return process.versions JSON: ${raw.trim().slice(0, 200)}`); }
  if (typeof versions.electron !== "string" || typeof versions.v8 !== "string" || typeof versions.node !== "string") {
    throw new Error(`environment-wsl: runtime at "${electronPath}" is not an Electron Node-mode executable`);
  }
  if (expectedV8.length === 0 || versions.v8 !== expectedV8) {
    throw new Error(`environment-wsl: Electron runtime V8 ${JSON.stringify(versions.v8)} does not match Host V8 ${JSON.stringify(expectedV8)}; rc.4 exec-host node:v8 frames require the same V8 build. Use the Electron release matching the Desktop Host or keep daemonRuntime "node" where official Node is compatible.`);
  }
  if (!isSupportedDaemonNode(`v${versions.node}`)) {
    throw new Error(`environment-wsl: Electron ${versions.electron} runtime Node v${versions.node} is outside the daemon range ${DAEMON_NODE_RANGE}`);
  }
  return electronPath;
}

/** One pinned `@vscode/ripgrep-<target>` package the managed bootstrap installs. */
export interface ManagedRipgrepBuild {
  readonly version: string;
  readonly target: string;
  readonly package: string;
  readonly integrity: string;
  readonly member: string;
  readonly executableSha256: string;
}

/** Largest ripgrep tarball accepted from the registry. */
export const RIPGREP_TARBALL_MAX_BYTES = 64 * 1024 * 1024;

/** Whether a `rg --version` output reports ripgrep 14.0.0 or later. */
export function isSupportedRipgrepVersion(output: string): boolean {
  const line = String(output ?? "").split(/\r?\n/u).find((entry) => entry.trim().length > 0)?.trim() ?? "";
  const match = /^ripgrep\s+(\d+)\.(\d+)\.(\d+)/u.exec(line);
  if (match === null) return false;
  return Number(match[1]) >= 14;
}

/**
 * Select the pinned `@vscode/ripgrep-<arch>` package for a distro architecture.
 *
 * @param arch - `uname -m` output.
 * @returns the pinned package build.
 * @throws {RangeError} when the pinned release has no Linux build for this architecture.
 */
export function managedRipgrepBuildForArch(arch: string): ManagedRipgrepBuild {
  const normalized = arch.trim().toLowerCase();
  const target = normalized === "x86_64" || normalized === "amd64"
    ? "linux-x64"
    : normalized === "aarch64" || normalized === "arm64"
      ? "linux-arm64"
      : normalized === "armv7l" || normalized === "armv8l" || normalized === "arm"
        ? "linux-arm"
        : normalized === "i386" || normalized === "i486" || normalized === "i586" || normalized === "i686"
          ? "linux-ia32"
          : normalized === "riscv64"
            ? "linux-riscv64"
            : normalized === "s390x"
              ? "linux-s390x"
              : undefined;
  if (target === undefined) {
    throw new RangeError(
      `environment-wsl: no managed ripgrep build for distro architecture "${arch || "unknown"}"; ` +
        "install ripgrep 14.0.0 or later, set ripgrepPath, or set bootstrapRipgrep: false.",
    );
  }
  const release = BOOTSTRAP_RELEASES[1];
  const build = release.builds.find((candidate) => candidate.target === target);
  const artifact = build?.artifact;
  if (artifact === undefined || artifact.source !== "npm" || artifact.format !== "tar.gz") {
    throw new RangeError(
      `environment-wsl: the pinned execution-host release names no ripgrep ${target} package; ` +
        "install ripgrep 14.0.0 or later, set ripgrepPath, or set bootstrapRipgrep: false.",
    );
  }
  return {
    version: release.version,
    target,
    package: artifact.package,
    integrity: artifact.integrity,
    member: artifact.member,
    executableSha256: artifact.executableSha256,
  };
}

/** Registry URL for one pinned ripgrep package tarball. */
export function managedRipgrepDownloadUrl(build: ManagedRipgrepBuild, source = "https://registry.npmjs.org"): string {
  assertManagedRipgrepBuild(build);
  const slash = build.package.lastIndexOf("/");
  const unscoped = slash < 0 ? build.package : build.package.slice(slash + 1);
  return `${source.replace(/\/+$/u, "")}/${build.package}/-/${unscoped}-${build.version}.tgz`;
}

function assertManagedRipgrepBuild(build: ManagedRipgrepBuild): void {
  if (!/^\d+\.\d+\.\d+$/u.test(build.version)) throw new RangeError(`Invalid ripgrep package version "${build.version}".`);
  if (!/^[A-Za-z0-9._-]+$/u.test(build.target)) throw new RangeError(`Invalid ripgrep target "${build.target}".`);
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(build.package)) {
    throw new RangeError(`Invalid ripgrep package name "${build.package}".`);
  }
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(build.integrity)) throw new RangeError(`Invalid ripgrep integrity "${build.integrity}".`);
  if (!DIGEST_RE.test(build.executableSha256)) throw new RangeError(`Invalid ripgrep executable sha256 "${build.executableSha256}".`);
  if (build.member !== "package/bin/rg") throw new RangeError(`Invalid ripgrep member path "${build.member}".`);
}

function managedRipgrepCacheLines(build: ManagedRipgrepBuild): { lines: string[]; dir: string } {
  assertManagedRipgrepBuild(build);
  const guard = homeSubpathSymlinkGuardLines(
    "dsh_owned_cache",
    [".cache", "dsh-wsl", "environment", "ripgrep", build.version, build.target],
    "dsh-managed-ripgrep-cache",
  );
  return { lines: guard, dir: 'dir="$dsh_owned_cache"' };
}

/** Cheap no-network check for an already verified managed ripgrep in the distro. */
export function managedRipgrepCheckScript(build: ManagedRipgrepBuild): string {
  const { lines, dir } = managedRipgrepCacheLines(build);
  return [
    ...lines,
    dir,
    'target="$dir/rg"',
    `if [ -x "$target" ] && [ "$(cat "$dir/executable.sha256" 2>/dev/null || true)" = "${build.executableSha256}" ] && "$target" --version >/dev/null 2>&1; then printf '%s' "$target"; fi`,
  ].join("\n");
}

/** Distro-side verifier and installer script expecting the pinned tarball on stdin. */
export function managedRipgrepUploadScript(build: ManagedRipgrepBuild): string {
  const { lines, dir } = managedRipgrepCacheLines(build);
  return [
    "set -e",
    "umask 077",
    ...lines,
    dir,
    'parent=$(dirname "$dir")',
    'target="$dir/rg"',
    "rg_ready() {",
    '  [ -x "$dir/rg" ] || return 1',
    `  [ "$(cat "$dir/executable.sha256" 2>/dev/null || true)" = "${build.executableSha256}" ] || return 1`,
    '  "$dir/rg" --version >/dev/null 2>&1',
    "}",
    'if rg_ready; then printf \'%s\' "$target"; exit 0; fi',
    'command -v tar >/dev/null 2>&1 || { echo "environment-wsl: tar is required to install managed ripgrep; install tar or set ripgrepPath" >&2; exit 1; }',
    'command -v sha256sum >/dev/null 2>&1 || { echo "environment-wsl: sha256sum is required to verify managed ripgrep" >&2; exit 1; }',
    'mkdir -p "$parent"',
    `stage_root=$(mktemp -d "$parent/.ripgrep-${build.version}-${build.target}.tmp.XXXXXX")`,
    'trap \'rm -rf "$stage_root"\' EXIT',
    "trap 'exit 1' INT TERM HUP",
    'tmp="$stage_root/archive.tgz"',
    'extract="$stage_root/extract"',
    'out="$stage_root/out"',
    'mkdir -p "$extract" "$out"',
    'cat > "$tmp"',
    'if command -v tar >/dev/null 2>&1; then',
    `  tar -xzf "$tmp" -C "$extract" ${shellQuote(build.member)}`,
    'elif command -v python3 >/dev/null 2>&1; then',
    `python3 - "$tmp" "$extract" ${shellQuote(build.member)} <<'DSH_RG_PY'`,
    ...RIPGREP_PYTHON_TAR_EXTRACT,
    'DSH_RG_PY',
    'else',
    '  echo "environment-wsl: tar or python3 is required to extract the managed ripgrep archive; install one or set ripgrepPath" >&2',
    '  exit 1',
    'fi',
    `member="$extract/${build.member}"`,
    '[ -f "$member" ] || { echo "environment-wsl: staged ripgrep archive did not contain the pinned member" >&2; exit 1; }',
    'got=$(sha256sum "$member" | cut -d\' \' -f1)',
    `[ "$got" = "${build.executableSha256}" ] || { echo digest-mismatch >&2; exit 1; }`,
    'mv "$member" "$out/rg"',
    'chmod 0755 "$out/rg"',
    '"$out/rg" --version >/dev/null 2>&1 || { echo "environment-wsl: staged ripgrep failed its --version probe" >&2; exit 1; }',
    `printf '%s\\n' "${build.executableSha256}" > "$out/executable.sha256"`,
    'trash=""',
    'if [ -e "$dir" ]; then',
    `  trash=$(mktemp -d "$parent/.ripgrep-${build.version}-${build.target}.old.XXXXXX")`,
    '  if ! mv -T "$dir" "$trash/old"; then rm -rf "$trash"; exit 1; fi',
    'fi',
    'if mv -T "$out" "$dir"; then',
    '  trap - EXIT INT TERM HUP',
    '  if [ -n "$trash" ]; then rm -rf "$trash"; fi',
    '  rm -rf "$stage_root"',
    '  printf \'%s\' "$target"',
    'else',
    '  if [ -n "$trash" ] && [ ! -e "$dir" ]; then mv -T "$trash/old" "$dir" || true; fi',
    '  exit 1',
    'fi',
  ].join("\n");
}

/** Options for {@link installManagedRipgrep}. */
export interface InstallManagedRipgrepOptions {
  distro: string;
  wslPath?: string;
  /** Registry base; default `https://registry.npmjs.org`. */
  source?: string;
  signal?: AbortSignal;
  arch?: string;
  build?: ManagedRipgrepBuild;
  runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
  copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
}

/**
 * Download the pinned ripgrep tarball on the host, verify its SHA-512 SRI
 * integrity, stream it into the distro's owned cache, and verify the extracted
 * executable's SHA-256 and `--version` before atomically publishing it.
 */
export function installManagedRipgrep(options: InstallManagedRipgrepOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://registry.npmjs.org";
  const buildTag = options.build !== undefined
    ? `${options.build.version}/${options.build.target}/${options.build.executableSha256}`
    : `auto/${options.arch ?? ""}`;
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000ripgrep\u0000${buildTag}\u0000${source}`;
  const existing = managedRipgrepInstalls.get(cacheKey);
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  const pending = installManagedRipgrepOnce({ ...options, signal: undefined });
  managedRipgrepInstalls.set(cacheKey, pending);
  const clear = () => {
    if (managedRipgrepInstalls.get(cacheKey) === pending) managedRipgrepInstalls.delete(cacheKey);
  };
  pending.then(clear, clear);
  return raceProbeAbort(pending, options.signal);
}

async function installManagedRipgrepOnce(options: InstallManagedRipgrepOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://registry.npmjs.org";
  const runShell = options.runShell
    ?? ((script: string, signal?: AbortSignal) => runCapture([
      ...wslCommand(wslPath),
      ...(options.distro.length > 0 ? ["-d", options.distro] : []),
      "--exec",
      "sh",
      "-c",
      script,
    ], signal));
  const arch = options.arch ?? (await runShell("uname -m", options.signal)).trim();
  const build = options.build ?? managedRipgrepBuildForArch(arch);
  assertManagedRipgrepBuild(build);
  try {
    const cached = (await runShell(managedRipgrepCheckScript(build), options.signal)).trim();
    if (cached.length > 0) return cached;
  } catch (error) {
    if (options.signal?.aborted) throw error;
  }
  const url = managedRipgrepDownloadUrl(build, source);
  const fetchBytes = options.fetchBytes ?? (async (target: string, signal?: AbortSignal) => {
    const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const response = await fetch(target, { signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]) });
    if (!response.ok) throw new Error(`${String(response.status)} ${response.statusText}`);
    const announced = Number(response.headers.get("content-length") ?? 0);
    if (Number.isFinite(announced) && announced > RIPGREP_TARBALL_MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`the registry announced ${announced} bytes, more than ${RIPGREP_TARBALL_MAX_BYTES}`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > RIPGREP_TARBALL_MAX_BYTES) {
      throw new Error(`the registry sent ${bytes.length} bytes, more than ${RIPGREP_TARBALL_MAX_BYTES}`);
    }
    return bytes;
  });
  const copyArchive = options.copyArchive
    ?? ((script: string, bytes: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, script, bytes, signal));
  let bytes: Buffer;
  try {
    bytes = await fetchBytes(url, options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`environment-wsl: could not download managed ripgrep ${build.version} (${build.target}) from ${url}: ${detail}`);
  }
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (actual !== build.integrity) {
    throw new Error(`environment-wsl: ripgrep tarball integrity mismatch for ${url}: expected ${build.integrity}, found ${actual}`);
  }
  let installed: string;
  try {
    installed = (await copyArchive(managedRipgrepUploadScript(build), bytes, options.signal)).trim();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`environment-wsl: could not install managed ripgrep ${build.version} (${build.target}) in distro "${options.distro || "default"}": ${detail}`);
  }
  if (installed.length === 0) throw new Error("environment-wsl: the ripgrep installer returned an empty path");
  return installed;
}

/** Options for {@link resolveDistroRipgrep}. */
export interface ResolveRipgrepOptions {
  /** Target WSL distro name. */
  distro: string;
  /** `wsl.exe` path or `.mjs` test seam. */
  wslPath?: string;
  /** Optional explicit ripgrep path or command name inside the distro. */
  ripgrepPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Injectable runner (tests substitute). */
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}

/**
 * Probe an in-distro ripgrep executable and verify `rg --version` >= 14.0.0.
 * A missing/incompatible default `rg` returns undefined; an explicitly
 * configured absolute path that cannot be verified throws.
 */
export async function resolveDistroRipgrep(options: ResolveRipgrepOptions): Promise<string | undefined> {
  const configured = options.ripgrepPath?.trim() ?? "";
  const explicitPath = configured.startsWith("/") ? configured : undefined;
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const target = configured.length > 0 ? configured : "rg";
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${target}`;
  const customRun = options.run !== undefined;
  if (explicitPath === undefined && !customRun) {
    const cached = resolvedRipgreps.get(cacheKey);
    if (cached !== undefined) return raceProbeAbort(cached, options.signal);
  }
  const runner = options.run ?? ((argv: string[], signal?: AbortSignal) => runCapture(argv, signal));
  const probeArgv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "--exec",
    "sh",
    "-c",
    'if [ -x "$1" ]; then p="$1"; else p=$(command -v "$1" 2>/dev/null) || exit 0; fi\n'
      + '[ -n "$p" ] && [ -x "$p" ] || exit 0\n'
      + 'v=$("$p" --version 2>/dev/null | head -n 1) || exit 0\n'
      + 'printf "%s\\n%s\\n" "$p" "$v"',
    "sh",
    target,
  ];
  // Shared by concurrent callers: the first one's cancellation must not
  // kill the probe under the others.
  const pending = runner(probeArgv)
    .then((raw) => {
      const lines = raw.split(/\r?\n/u);
      const path = lines[0]?.trim() ?? "";
      const version = lines[1]?.trim() ?? "";
      if (!path.startsWith("/") || !isSupportedRipgrepVersion(version)) return undefined;
      return path;
    })
    .catch(() => undefined);
  if (explicitPath !== undefined) {
    const verified = await raceProbeAbort(pending, options.signal);
    if (verified === undefined) {
      throw new Error(
        `environment-wsl: configured ripgrep path "${configured}" is missing, not executable, or not ripgrep 14.0.0+ inside distro "${options.distro || "default"}"`,
      );
    }
    return verified;
  }
  if (!customRun) {
    resolvedRipgreps.set(cacheKey, pending);
    void pending.then((resolved) => {
      if (resolved === undefined && resolvedRipgreps.get(cacheKey) === pending) {
        resolvedRipgreps.delete(cacheKey);
      }
    });
  }
  return raceProbeAbort(pending, options.signal);
}

/** Options for {@link ensureDistroRipgrep}. */
export interface EnsureDistroRipgrepOptions extends ResolveRipgrepOptions {
  /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
  bootstrap?: boolean;
  /** Registry base for the pinned ripgrep package; default `https://registry.npmjs.org`. */
  source?: string;
  arch?: string;
  runShell?: InstallManagedRipgrepOptions["runShell"];
  copyArchive?: InstallManagedRipgrepOptions["copyArchive"];
  fetchBytes?: InstallManagedRipgrepOptions["fetchBytes"];
  /** Override the managed install (tests). */
  install?: (signal?: AbortSignal) => Promise<string>;
}

/**
 * Ensure a distro has a compatible ripgrep for the daemon `--ripgrep` flag:
 * reuse a system/explicit executable only after verifying `rg --version >=
 * 14.0.0`; otherwise install the pinned package with SHA-512/SHA-256
 * verification (unless `bootstrap` is false).
 */
export async function ensureDistroRipgrep(options: EnsureDistroRipgrepOptions): Promise<string | undefined> {
  const found = await resolveDistroRipgrep(options);
  if (found !== undefined) return found;
  if (options.bootstrap === false) return undefined;
  const configured = options.ripgrepPath?.trim() ?? "";
  const custom = options.install !== undefined || options.runShell !== undefined
    || options.copyArchive !== undefined || options.fetchBytes !== undefined || options.run !== undefined;
  const cacheKey = `${options.wslPath ?? DEFAULT_WSL_PATH}\u0000${options.distro}\u0000${configured}\u0000${options.source ?? "https://registry.npmjs.org"}`;
  if (!custom) {
    const cached = ensuredRipgreps.get(cacheKey);
    if (cached !== undefined) return raceProbeAbort(cached, options.signal);
  }
  const install = options.install
    ?? ((signal?: AbortSignal) => installManagedRipgrep({
      distro: options.distro,
      wslPath: options.wslPath,
      source: options.source,
      arch: options.arch,
      runShell: options.runShell,
      copyArchive: options.copyArchive,
      fetchBytes: options.fetchBytes,
      signal,
    }));
  const pending = install(options.signal).then((managed) => {
    if (managed.trim().length === 0) throw new Error("environment-wsl: the managed ripgrep installer returned an empty path");
    return managed.trim();
  });
  if (!custom) {
    ensuredRipgreps.set(cacheKey, pending);
    pending.catch(() => {
      if (ensuredRipgreps.get(cacheKey) === pending) ensuredRipgreps.delete(cacheKey);
    });
  }
  try {
    return await raceProbeAbort(pending, options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `environment-wsl: distro "${options.distro || "default"}" has no usable ripgrep (>= 14.0.0) and the managed ripgrep bootstrap failed: ${detail}. ` +
        "Install ripgrep 14.0.0+ manually, set ripgrepPath, or set bootstrapRipgrep: false.",
    );
  }
}

/** Subset of `ChildProcess` required by {@link WslEnvironmentTransportOptions.spawnProcess}. */
export type SpawnedDaemonProcess = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "kill" | "on">;

/** Configuration & injectable seams for {@link createWslEnvironmentTransport}. */
export interface WslEnvironmentTransportOptions {
  /** Target WSL distro name (empty selects WSL default). */
  distro: string;
  /** Path to `wsl.exe` or `.mjs` fake. */
  wslPath?: string;
  /** WSL-native working directory inside the distro (Linux or same-distro UNC); defaults to distro home. */
  cwd?: string;
  /** Whether to wrap the daemon in `bwrap`; fail-closed when true. Default true. */
  sandbox?: boolean;
  /** Sandbox mode; defaults to `"workspace-write"`. `"danger-full-access"` skips `bwrap`. */
  sandboxMode?: "workspace-write" | "read-only" | "danger-full-access";
  /** WSL-native workspace root to bind read-write under `workspace-write`; defaults to `cwd` or home. */
  workspaceRoot?: string;
  /** Session systemd user scope stance: `"auto"` (default), `true` (require), or `false`. */
  sessionSandbox?: boolean | "auto";
  /** Optional cgroup bounds applied when spawning under systemd scope. */
  sessionLimits?: SessionLimits;
  /** WSL interop visibility (`visible`, `masked`, `disabled`); unset or `visible` leaves `/mnt` untouched. */
  interopVisibility?: "visible" | "masked" | "disabled";
  /** Socket masking stance (`off`, `session-bus`, `strict`). */
  socketIsolation?: SocketIsolation;
  /** Distro paths hidden inside confined sessions (`bwrap`). */
  denyReads?: readonly string[];
  /** Network namespace policy (`"inherit"` or `"none"`). */
  networkIsolation?: "inherit" | "none";
  /** Extra physical Linux directories to bind read-write under `workspace-write`. */
  writableRoots?: readonly string[];
  /**
   * Per-distro overrides of {@link writableRoots}: a distro named here binds
   * exactly that list instead, and an empty list binds nothing extra there.
   */
  writableRootsByDistro?: Readonly<Record<string, readonly string[]>>;
  /** Physical Linux subpaths to re-bind read-only under `workspace-write`. */
  readonlySubpaths?: readonly string[];
  /** Resolved socket paths to shadow with `/dev/null`. */
  socketMasks?: readonly string[];
  /** Shadow `/run/WSL` inside `bwrap`. */
  maskInterop?: boolean;
  /** Physical paths to hide inside `bwrap`. */
  denyMasks?: BwrapDenyMasks;
  /** Allowlisted device names (`allowDevices`) to verify and pass through the daemon profile. */
  allowDevices?: readonly AllowedDeviceName[];
  /** Receives diagnostics for skipped `allowDevices` entries (never fatal). */
  onDiagnostic?: (message: string) => void;
  /** Daemon runtime: official Node (default) or Linux Electron's matching Node mode. */
  daemonRuntime?: DaemonRuntime;
  /** Preinstalled Electron binary inside distro; empty provisions the pinned release. */
  electronPath?: string;
  /** Electron release to provision; empty follows the Host Electron version. */
  electronVersion?: string;
  /** Explicit archive SHA-256 for a non-pinned Electron release. */
  electronSha256?: string;
  /** Release download base; default GitHub Electron releases. */
  electronSource?: string;
  /** Expected Host V8 build (tests override; defaults to process.versions.v8). */
  hostV8?: string;
  /** Node binary inside distro; defaults to `"node"`. */
  nodePath?: string;
  /** Install the pinned managed Node when the distro Node is missing/unsupported; default true. */
  bootstrapNode?: boolean;
  /** HTTPS distribution base for the managed Node; default `https://nodejs.org/dist`. */
  nodeSource?: string;
  /** Allow installing missing Electron system packages / ZIP extractor as distro root via `wsl.exe -u root`; default false. */
  autoInstallSystemLibs?: boolean;
  /** Host path to `daemon.js`; resolves peer export when omitted. Must carry a protocol banner with a positive major. */
  daemonPath?: string;
  /** Optional explicit ripgrep binary path/command inside distro (`""` auto-probes `rg`). */
  ripgrepPath?: string;
  /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
  bootstrapRipgrep?: boolean;
  /** npm registry base for the pinned ripgrep package; default `https://registry.npmjs.org`. */
  ripgrepSource?: string;
  /** Additional grace (ms) added to `context.killGraceMs` before forcing SIGKILL. */
  killGraceMs?: number;
  /** Override daemon staging (tests). */
  stageDaemon?: (signal?: AbortSignal) => Promise<string>;
  /** Override managed-Node resolution (tests); returns the Node path to launch. */
  ensureNode?: (signal?: AbortSignal) => Promise<string>;
  /** Override Electron runtime verification/provision (tests); returns the Electron path. */
  ensureElectron?: (signal?: AbortSignal) => Promise<string>;
  /** Override automatic installation of missing Linux shared libraries (tests). */
  repairDependencies?: (signal?: AbortSignal) => Promise<void>;
  /** Progress reporter for managed Electron runtime checks/downloads. */
  onRuntimeProgress?: (event: RuntimePreparationEvent) => void;
  /** Override ripgrep lookup (tests). */
  resolveRipgrep?: (signal?: AbortSignal) => Promise<string | undefined>;
  /** Override bwrap usability probe (tests). */
  checkBwrap?: (signal?: AbortSignal) => Promise<boolean>;
  /**
   * Override the physical directory check (tests). It replaces the check for
   * the workspace root and for every effective writable root; the default runs
   * `ensureWritableRoots` once over the whole list.
   */
  checkWorkspaceRoot?: (root: string, signal?: AbortSignal) => Promise<void>;
  /** Override systemd scope probe runner (tests). */
  probeScope?: (argv: string[]) => Promise<string>;
  /** Override bwrap scope-shim staging (tests); returns the directory to put first on the daemon's PATH. */
  stageBwrapShim?: (signal?: AbortSignal) => Promise<string>;
  /** Override socket isolation probe runner (tests). */
  probeSockets?: (argv: string[]) => Promise<string>;
  /** Override allowDevices probe runner (tests). */
  probeAllowDevices?: (argv: string[]) => Promise<string>;
  /** Official remote-workspace placeholder store; only scanned when defined (never reads host `~/.dsh` in unit tests). */
  remoteWorkspaceStore?: string;
  /** Override registered Layer B workspace discovery (tests). */
  discoverRegisteredWorkspaces?: (signal?: AbortSignal) => Promise<readonly string[]>;
  /** Override physical-directory filter probe for auto-discovered Layer B workspaces (tests). */
  probeAutoWorkspaceRoots?: (argv: string[]) => Promise<string>;
  /** Notified whenever a daemon channel opens so the owner can track live bound roots and idle-recycle (#189). */
  onChannelOpen?: (info: {
    readonly channel: ExecHostChannel;
    readonly distro: string;
    readonly confined: boolean;
    readonly sandboxMode: string;
    readonly workspaceRoot: string;
    readonly boundRoots: readonly string[];
  }) => void;
  /** Override denyReads physical probe runner (tests). */
  probeDenyReads?: (argv: string[]) => Promise<string>;
  /** Override distro home resolution (tests). */
  resolveHome?: (signal?: AbortSignal) => Promise<string>;
  /** Override process spawn (tests). */
  spawnProcess?: (command: string, args: readonly string[]) => SpawnedDaemonProcess;
  /** Override systemd scope stop helper (tests). */
  stopScope?: (options: { wslPath: string; distro: string; unit: string }) => void;
  /** Override systemd unit token generator (tests). */
  token?: () => string;
}

/** Resolved daemon binary and optional launch-env prefix after runtime preparation. */
export interface PreparedWslEnvironmentRuntime {
  /** Official Node or Linux Electron Node-mode executable to launch inside the distro. */
  readonly nodeBinary: string;
  /** Leading environment assignments for the daemon child. */
  readonly runtimePrefix: readonly string[];
}

/**
 * Prepare the daemon runtime for one distro, publishing progress events for the
 * remote-workspace flow. This is the runtime half of the transport's `open`, called
 * separately when the wizard prepares a host before creating a Session: the
 * first managed Electron provision can outlast the exec-host connection
 * deadline, and aborting it would discard the download.
 *
 * @param options - runtime-related transport options and test seams.
 * @param signal - cancellation for this preparation.
 * @returns the runtime binary and the env prefix preparing it requires.
 */
export async function prepareWslEnvironmentRuntime(
  options: WslEnvironmentTransportOptions,
  signal?: AbortSignal,
): Promise<PreparedWslEnvironmentRuntime> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
  const progress = (event: Omit<RuntimePreparationEvent, "distro" | "timestamp">) => {
    const full = { ...event, distro: options.distro || "default", timestamp: Date.now() };
    reportRuntimeProgress(full);
    options.onRuntimeProgress?.(full);
  };
  if (options.daemonRuntime === "electron") {
    progress({ phase: "checking" });
    const ensureElectron = options.ensureElectron
      ?? ((ensureSignal?: AbortSignal) => ensureElectronRuntime({
        distro: options.distro,
        wslPath,
        electronPath: options.electronPath,
        electronVersion: options.electronVersion,
        electronSha256: options.electronSha256,
        electronSource: options.electronSource,
        expectedV8: options.hostV8,
        signal: ensureSignal,
        repairDependencies: options.repairDependencies,
        autoInstallSystemLibs: options.autoInstallSystemLibs,
        onProgress: progress,
      }));
    try {
      progress({ phase: "probing" });
      const electronPath = await ensureElectron(signal);
      progress({ phase: "ready" });
      const prepared = { nodeBinary: electronPath, runtimePrefix: ["env", "ELECTRON_RUN_AS_NODE=1"] };
      if (options.distro.trim().length > 0) rememberWslWatchRuntime(wslPath, options.distro, prepared);
      return prepared;
    } catch (error) {
      progress({ phase: "error", message: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }
  progress({ phase: "checking" });
  const ensureNode = options.ensureNode
    ?? ((ensureSignal?: AbortSignal) => ensureDistroNode({
      distro: options.distro,
      wslPath,
      nodePath,
      signal: ensureSignal,
      bootstrap: options.bootstrapNode !== false,
      source: options.nodeSource,
    }));
  try {
    const nodeBinary = await ensureNode(signal);
    progress({ phase: "ready" });
    const prepared = { nodeBinary, runtimePrefix: [] };
    if (options.distro.trim().length > 0) rememberWslWatchRuntime(wslPath, options.distro, prepared);
    return prepared;
  } catch (error) {
    progress({ phase: "error", message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

/**
 * Default scope stop helper: spawns `wsl.exe ... --exec systemctl --user stop <unit>.scope`
 * fire-and-forget, swallowing spawn errors. Both the child and its watchdog
 * timer are `unref()`ed so a hung `systemctl stop` never keeps the Host process
 * alive, and the timer kills the stopper after `timeoutMs` (default 8s).
 *
 * @param options - wsl path, distro and bare unit name.
 * @param deps - optional spawn and timeout seams (tests).
 */
export function defaultStopScope(
  { wslPath, distro, unit }: { wslPath: string; distro: string; unit: string },
  deps?: { spawn?: typeof spawn; timeoutMs?: number },
): void {
  const argv = sessionScopeStopArgv({ wslPath, distro, unit });
  const [cmd, ...rest] = wslCommand(argv[0] ?? wslPath);
  if (cmd === undefined) return;
  const spawnFn = deps?.spawn ?? spawn;
  let child: ChildProcess;
  try {
    child = spawnFn(cmd, [...rest, ...argv.slice(1)], {
      stdio: "ignore",
      windowsHide: true,
      env: pinnedWindowsEnv(process.env),
    });
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process may have already exited.
    }
  }, deps?.timeoutMs ?? STOP_SCOPE_TIMEOUT_MS);
  timer.unref();
  child.on("error", () => {
    clearTimeout(timer);
  });
  child.on("close", () => {
    clearTimeout(timer);
  });
  child.unref();
}

/**
 * Validate the operator's `readonlySubpaths` for one profile: each must be
 * a physical-looking absolute Linux path inside the workspace or a writable
 * grant. A subpath elsewhere would either be refused by bwrap (missing
 * source) or mean nothing (already read-only under `/`), so it is rejected
 * before any process starts.
 *
 * @param subpaths - the configured entries.
 * @param writableRoots - the workspace root and the effective grants.
 * @returns normalized subpaths, deduplicated, in configured order.
 * @throws {Error} naming the first entry that is not a subpath of a writable root.
 */
export function resolveReadonlySubpaths(subpaths: readonly string[] | undefined, writableRoots: readonly string[]): string[] {
  const result: string[] = [];
  for (const entry of subpaths ?? []) {
    const normalized = typeof entry === "string" && !entry.includes("\u0000") ? normalizeLinuxPath(entry) : "";
    const reason = typeof entry !== "string" || entry.length === 0 || entry.includes("\u0000")
      ? "must be a non-empty Linux path"
      : !isPosixAbsolute(entry) || entry.split("/").includes("..")
        ? "must be an absolute Linux path without `..` segments"
        : writableRoots.some((root) => linuxPathContains(normalized, normalizeLinuxPath(root)))
          ? undefined
          : "must lie inside the workspace or a writable root";
    if (reason !== undefined) throw new Error(`environment-wsl: readonlySubpaths entry ${JSON.stringify(entry)} ${reason}`);
    if (!result.includes(normalized)) result.push(normalized);
  }
  return result;
}

/** The plugin's own environment cache below the distro home, wherever a plugin script addresses it. */
const ENVIRONMENT_CACHE_RE = /^(.*)\/\.cache\/dsh-wsl\/environment(?:\/|$)/u;

/**
 * The plugin's environment cache (`~/.cache/dsh-wsl/environment`: the staged
 * daemon, the bwrap scope shim and the managed Node/Electron runtimes)
 * whenever a writable bind of this profile covers it. Under `workspace-write`
 * a grant of `~` or `~/.cache` — or a workspace that is the home directory —
 * would otherwise let any confined command, and any unconfined single-shot
 * call inside this profile, replace the cached daemon or shim and with it the
 * isolation of every later command. The outer profile re-binds that
 * directory read-only after the writable binds; a nested bwrap cannot gain
 * write access to it again, and the daemon stages or refreshes the cache
 * before the profile starts, never through it.
 *
 * A workspace outside `$HOME` with no grant covering the cache needs nothing:
 * the cache is already read-only under `--ro-bind / /`. The directory is
 * derived from the plugin's own staged paths (it exists by the time the
 * profile is built) rather than from a home probe, so no extra WSL call is
 * made and a custom `daemonPath` outside the cache adds no bind.
 *
 * @param options - the workspace root, the effective grants and the plugin's staged paths.
 * @returns zero or one directory to re-bind read-only.
 */
export function environmentCacheReadonlySubpaths(options: {
  workspaceRoot: string;
  writableRoots: readonly string[];
  pluginPaths: readonly (string | undefined)[];
}): string[] {
  const cache = options.pluginPaths
    .map((path) => (path === undefined ? undefined : ENVIRONMENT_CACHE_RE.exec(path)?.[1]))
    .find((home) => home !== undefined && home.startsWith("/"));
  if (cache === undefined) return [];
  const covered = [options.workspaceRoot, ...options.writableRoots].some((root) => root.startsWith("/") && linuxPathContains(`${cache}/.cache/dsh-wsl/environment`, normalizeLinuxPath(root)));
  return covered ? [`${cache}/.cache/dsh-wsl/environment`] : [];
}

/**
 * Create an official `ExecHostTransport` that runs `@deepseek-ai/dsh-exec-host/daemon.js`
 * inside a WSL distro over stdio, wrapped in `bwrap` and (when usable/enabled)
 * a transient systemd user scope with `sessionLimits` and `killGraceMs` escalation.
 *
 * @param options - transport configuration and optional test seams.
 * @returns `ExecHostTransport` ready to pass to `ctx.execHosts.register`.
 */
export function createWslEnvironmentTransport(options: WslEnvironmentTransportOptions): ExecHostTransport {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const configuredCwd = normalizeWslNativeDirectoryPath(options.cwd, options.distro, "cwd");
  const configuredWorkspaceRoot = normalizeWslNativeDirectoryPath(options.workspaceRoot, options.distro, "workspaceRoot");
  const sandboxMode = options.sandboxMode ?? "workspace-write";
  const sandboxEnabled = options.sandbox !== false;
  const sessionSandbox = options.sessionSandbox ?? "auto";
  const socketIsolation: SocketIsolation = options.socketIsolation ?? "off";
  const effectiveMaskDrive = options.interopVisibility !== undefined && options.interopVisibility !== "visible";
  const networkIsolation = options.networkIsolation ?? "inherit";
  const providerKillGraceMs = Math.max(0, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  validateDenyReadsConfig(options.denyReads);
  const configuredAllowDevices = validateAllowDevicesConfig(options.allowDevices);

  return {
    async open(context: ExecHostOpenContext): Promise<ExecHostChannel> {
      context.signal.throwIfAborted();

      const { nodeBinary, runtimePrefix } = await prepareWslEnvironmentRuntime(options, context.signal);
      const stageDaemon = options.stageDaemon
        ?? ((signal?: AbortSignal) => stageEnvironmentDaemon({ distro: options.distro, wslPath, daemonPath: options.daemonPath, signal }));
      const resolveRipgrep = options.resolveRipgrep
        ?? ((signal?: AbortSignal) => ensureDistroRipgrep({
          distro: options.distro,
          wslPath,
          ripgrepPath: options.ripgrepPath,
          bootstrap: options.bootstrapRipgrep !== false,
          source: options.ripgrepSource,
          signal,
        }));

      context.signal.throwIfAborted();
      const stagedDaemon = await stageDaemon(context.signal);
      context.signal.throwIfAborted();
      const ripgrepBinary = await resolveRipgrep(context.signal).catch(() => undefined);
      context.signal.throwIfAborted();

      const confined = sandboxEnabled && sandboxMode !== "danger-full-access";
      let linuxWorkspaceRoot = "";
      let grantedRoots: string[] = [];
      let readonlySubpaths: string[] = [];
      let resolvedSocketMasks = options.socketMasks;
      let resolvedDenyMasks = options.denyMasks;
      let effectiveMaskInterop = options.maskInterop === true;
      let resolvedAllowDevices: AllowedDeviceName[] = [];
      if (confined) {
        const checkBwrap = options.checkBwrap
          ?? ((signal?: AbortSignal) => bwrapUsable({ wslPath, distro: options.distro, signal }));
        if (!(await checkBwrap(context.signal))) {
          throw new Error(bwrapFailure(wslPath, options.distro) ?? missingBwrapRemedy(options.distro));
        }
        // Memoize the home probe: the default workspace root and any `~`
        // grant resolve against the same distro home, and each resolution is
        // a `wsl.exe` round trip.
        let homeProbe: Promise<string> | undefined;
        const getHome = () => homeProbe ??= (options.resolveHome
          ? options.resolveHome(context.signal)
          : linuxHomePath(options.distro, { wslPath, signal: context.signal }))
          .then((resolved) => toLinuxPath(resolved));
        const rawWorkspace = configuredWorkspaceRoot !== undefined
          ? configuredWorkspaceRoot
          : configuredCwd !== undefined
            ? configuredCwd
            : await getHome();
        linuxWorkspaceRoot = toLinuxPath(rawWorkspace);
        // The grants this distro binds: `~` expanded against the distro home,
        // normalized, and de-nested (a grant inside the workspace, a temp area
        // or another grant is dropped — it adds no permission and a model-made
        // symlink inside it could redirect the bind). The raw configured list
        // never reaches `denyReadsConflict` or `bwrap`.
        const configuredRoots = writableRootsForDistro(
          { configured: options.writableRoots, configuredByDistro: options.writableRootsByDistro },
          options.distro,
        );
        // Only a `~` entry needs the distro home; absolute entries need no probe.
        const needsHome = configuredRoots.some((entry) => entry === "~" || entry.startsWith("~/"));
        const distroHome = needsHome ? await getHome() : "";
        grantedRoots = resolveWritableRoots({
          configured: options.writableRoots,
          configuredByDistro: options.writableRootsByDistro,
          home: distroHome,
          distro: options.distro,
          workspaceRoot: linuxWorkspaceRoot,
        });
        if (sandboxMode === "workspace-write") {
          // Every root that will be bound read-write — the workspace included —
          // is checked once per process to be an existing physical directory.
          const roots = [linuxWorkspaceRoot, ...grantedRoots];
          if (options.checkWorkspaceRoot !== undefined) {
            for (const root of roots) await options.checkWorkspaceRoot(root, context.signal);
          } else {
            await ensureWritableRoots({
              wslPath,
              distro: options.distro,
              roots,
              signal: context.signal,
              run: (argv) => runCapture([...wslCommand(wslPath), ...argv.slice(1)]),
            });
          }
        }
        if (resolvedSocketMasks === undefined && socketIsolation !== "off") {
          const socketRun = options.probeSockets ?? ((argv: string[]) => runCapture(wslProbeArgv(wslPath, argv)));
          resolvedSocketMasks = await socketMasksFor({
            mode: socketIsolation,
            wslPath,
            distro: options.distro,
            run: socketRun,
            signal: context.signal,
          });
        }
        if (resolvedDenyMasks === undefined) {
          if ((options.denyReads?.length ?? 0) > 0) {
            const denyRun = options.probeDenyReads ?? ((argv: string[]) => runCapture(wslProbeArgv(wslPath, argv)));
            const { masks } = await resolveDenyMasks({
              entries: options.denyReads ?? [],
              wslPath,
              distro: options.distro,
              run: denyRun,
              signal: context.signal,
            });
            const conflict = denyReadsConflict(masks, [linuxWorkspaceRoot, ...grantedRoots]);
            if (conflict !== undefined) {
              throw new Error(`environment-wsl: denyReads conflict — "${conflict}" lies inside a denied path`);
            }
            resolvedDenyMasks = masks;
          } else {
            resolvedDenyMasks = EMPTY_DENY_MASKS;
          }
        }
        if (configuredAllowDevices.length > 0) {
          const deviceRun = options.probeAllowDevices ?? ((argv: string[]) => runCapture(wslProbeArgv(wslPath, argv)));
          const resolution = await resolveAllowedDevices({
            devices: configuredAllowDevices,
            wslPath,
            distro: options.distro,
            run: deviceRun,
            signal: context.signal,
            onDiagnostic: options.onDiagnostic,
          });
          resolvedAllowDevices = [...resolution.granted];
        }
        if (sandboxMode === "workspace-write") {
          const reportDiagnostic = (message: string): void => {
            try {
              options.onDiagnostic?.(message);
            } catch {
              // Diagnostic sinks must never break daemon startup.
            }
          };
          const rawAutoWorkspaces = options.discoverRegisteredWorkspaces !== undefined
            ? await options.discoverRegisteredWorkspaces(context.signal)
            : options.remoteWorkspaceStore !== undefined
              ? await listRegisteredWslWorkspaces(resolveRemoteWorkspaceStore(options.remoteWorkspaceStore), options.distro)
              : [];
          const externalCandidates = deNestExternalRoots(rawAutoWorkspaces, [
            linuxWorkspaceRoot,
            "/tmp",
            "/var/tmp",
            "/dev/shm",
            ...grantedRoots,
          ]);
          const safeCandidates: string[] = [];
          for (const candidate of externalCandidates) {
            const conflict = denyReadsConflict(resolvedDenyMasks ?? EMPTY_DENY_MASKS, [candidate]);
            if (conflict !== undefined) {
              reportDiagnostic(
                `dsh-plugin-wsl-env: registered workspace "${candidate}" skipped for outer bwrap in distro "${options.distro}" (conflicts with denyReads); the daemon continues without it`,
              );
              continue;
            }
            safeCandidates.push(candidate);
          }
          if (safeCandidates.length > 0) {
            const autoRun = options.probeAutoWorkspaceRoots ?? ((argv: string[]) => runCapture(wslProbeArgv(wslPath, argv)));
            const verifiedAutoRoots = await filterPhysicalWritableDirs({
              wslPath,
              distro: options.distro,
              roots: safeCandidates,
              signal: context.signal,
              run: autoRun,
              onSkipped: ({ root, reason, target, detail }) => {
                const extra = target !== undefined ? ` -> ${target}` : (detail !== undefined ? `: ${detail.slice(0, 200)}` : "");
                reportDiagnostic(
                  `dsh-plugin-wsl-env: registered workspace "${root}" skipped for outer bwrap in distro "${options.distro}" (${reason}${extra}); the daemon continues without it`,
                );
              },
            });
            if (verifiedAutoRoots.length > 0) {
              grantedRoots = [...grantedRoots, ...verifiedAutoRoots];
            }
          }
          readonlySubpaths = resolveReadonlySubpaths(options.readonlySubpaths, [linuxWorkspaceRoot, ...grantedRoots]);
        }
      }

      // An explicit `maskInterop` wins; otherwise the interop mask follows
      // the probe's list (strict lists `/run/WSL` only when it exists).
      if (options.maskInterop === undefined && resolvedSocketMasks !== undefined) {
        effectiveMaskInterop = masksInterop(resolvedSocketMasks);
      }
      if (confined) {
        rememberWslLspConfinement(
          wslPath,
          options.distro,
          {
            wslPath,
            sandbox: sandboxEnabled,
            interopVisibility: options.interopVisibility,
            networkIsolation: options.networkIsolation,
            socketIsolation,
            denyReads: options.denyReads,
          },
          {
            maskWindowsDrive: effectiveMaskDrive,
            unshareNet: options.networkIsolation === "none",
            denyMasks: resolvedDenyMasks ?? EMPTY_DENY_MASKS,
            socketMasks: resolvedSocketMasks ?? [],
            maskInterop: effectiveMaskInterop,
          },
        );
      }

      let useScope = false;
      if (sessionSandbox !== false) {
        const runProbe = options.probeScope ?? ((argv: string[]) => runCapture(argv, context.signal));
        const problem = await probeSessionRuntime({ wslPath, distro: options.distro, run: runProbe });
        if (problem === null) {
          useScope = true;
        } else if (sessionSandbox === true) {
          throw new Error(problem);
        }
      }

      const token = (options.token ?? (() => randomUUID().replace(/-/gu, "").slice(0, 12)))();
      const unit = useScope ? sessionScopeUnit(options.distro, token) : undefined;
      const bwrapShimDir = unit === undefined
        ? undefined
        : (await (options.stageBwrapShim
          ?? ((signal?: AbortSignal) => stageBwrapShim({ distro: options.distro, wslPath, signal })))(context.signal)).trim();
      if (bwrapShimDir !== undefined && bwrapShimDir.length === 0) {
        throw new Error("environment-wsl: the bwrap scope shim directory is empty");
      }
      const distroArgv: string[] = [];
      if (unit !== undefined) {
        distroArgv.push(...sessionScopePrefix(unit, options.sessionLimits));
      }
      if (confined) {
        distroArgv.push(...bwrapArgvPrefix(
          { mode: sandboxMode, workspaceRoot: linuxWorkspaceRoot },
          {
            realTmp: true,
            pidNamespace: unit === undefined,
            maskWindowsDrive: effectiveMaskDrive,
            writableRoots: grantedRoots,
            // The operator's read-only subpaths, then the plugin's own
            // environment cache whenever a writable bind covers it — skipped
            // when the operator already shadows the same area.
            readonlySubpaths: [
              ...readonlySubpaths,
              ...environmentCacheReadonlySubpaths({ workspaceRoot: linuxWorkspaceRoot, writableRoots: grantedRoots, pluginPaths: [stagedDaemon, bwrapShimDir] })
                .filter((cacheSub) => !readonlySubpaths.some((root) => linuxPathContains(cacheSub, root) || linuxPathContains(root, cacheSub))),
            ],
            socketMasks: resolvedSocketMasks,
            maskInterop: effectiveMaskInterop,
            denyMasks: resolvedDenyMasks,
            unshareNet: networkIsolation === "none",
            allowDevices: resolvedAllowDevices,
          },
        ));
      }
      const daemonArgv = [
        ...runtimePrefix,
        nodeBinary,
        stagedDaemon,
        "serve",
        "--stdio",
        ...(ripgrepBinary !== undefined && ripgrepBinary.length > 0 ? ["--ripgrep", ripgrepBinary] : []),
      ];
      if (bwrapShimDir === undefined) {
        distroArgv.push(...daemonArgv);
      } else {
        // The inner official bwrap runner must not create a PID namespace
        // inside the persistent scope: systemd's user manager rejects its
        // local-transport authentication there. The scope cgroup owns cleanup.
        distroArgv.push(
          "sh",
          "-c",
          'PATH="$1:$PATH"; export PATH; shift; exec "$@"',
          "dsh-wsl-scope",
          bwrapShimDir,
          ...daemonArgv,
        );
      }

      const [cmd, ...cmdPrefix] = wslCommand(wslPath);
      if (cmd === undefined) throw new Error("environment-wsl: missing wsl executable");
      const hostArgs = [...cmdPrefix];
      if (options.distro.length > 0) hostArgs.push("-d", options.distro);
      if (configuredCwd !== undefined) hostArgs.push("--cd", configuredCwd);
      hostArgs.push("--exec", ...distroArgv);

      context.signal.throwIfAborted();
      let scopeStopped = false;
      const stopScopeFn = options.stopScope ?? defaultStopScope;
      const stopScopeOnce = () => {
        if (unit === undefined || scopeStopped) return;
        scopeStopped = true;
        try {
          stopScopeFn({ wslPath, distro: options.distro, unit });
        } catch {
          // Scope stop is best-effort cleanup and must not mask teardown.
        }
      };
      const spawnFn = options.spawnProcess ?? ((executable: string, args: readonly string[]) =>
        spawn(executable, [...args], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: pinnedWindowsEnv(process.env),
        }));
      const child = spawnFn(cmd, hostArgs);
      if (child.stdout === null || child.stdin === null || child.stderr === null) {
        stopScopeOnce();
        try {
          child.stdin?.end();
        } catch {
          // Stream may already be destroyed.
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // Process may have already exited.
        }
        throw new Error("environment-wsl: daemon child started without stdio pipes");
      }

      // Keep the LAST STDERR_CAP_BYTES: crash stack traces live at the tail,
      // after Node's startup/runtime diagnostics.
      let stderrTail = Buffer.alloc(0);
      child.stderr.on("data", (chunk: Buffer | string) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        stderrTail = Buffer.concat([stderrTail, bytes]);
        if (stderrTail.length > STDERR_CAP_BYTES) {
          stderrTail = stderrTail.subarray(stderrTail.length - STDERR_CAP_BYTES);
        }
      });

      let closed = false;
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let lastExitCode: number | null = null;
      let lastExitSignal: NodeJS.Signals | null = null;

      let resolveEnded: (error: Error) => void = () => {};
      const ended = new Promise<Error>((resolve) => {
        resolveEnded = resolve;
      });
      // Settle on `close` (stdio fully drained), never on `exit`: crash output
      // written after `exit` still arrives before `close`.
      const finish = (error: Error): void => {
        if (settled) return;
        settled = true;
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        resolveEnded(error);
      };
      child.on("error", (error) => {
        stopScopeOnce();
        finish(error instanceof Error ? error : new Error(String(error)));
      });
      child.on("exit", (code, signalName) => {
        lastExitCode = code;
        lastExitSignal = signalName;
      });
      child.on("close", (code, signalName) => {
        const exitCode = code ?? lastExitCode;
        const exitSignal = signalName ?? lastExitSignal;
        const tail = stderrTail.toString("utf8").trim().slice(-STDERR_CAP_BYTES);
        const why = exitSignal ?? `code ${String(exitCode)}`;
        finish(new Error(`environment-wsl daemon exited with ${why}${tail.length > 0 ? `: ${tail}` : ""}`));
      });

      const close = () => {
        if (closed || settled) return;
        closed = true;
        try {
          child.stdin?.end();
        } catch {
          // Stream may already be destroyed.
        }
        const requestedGrace = (Number.isFinite(context.killGraceMs) ? context.killGraceMs : 0) + providerKillGraceMs;
        const graceMs = Math.min(MAX_NODE_TIMEOUT_MS, Math.max(MIN_KILL_GRACE_MS, requestedGrace));
        // Give the daemon `graceMs` to shut down on stdin EOF. Only if it is
        // still running then do we send SIGTERM (and stop its scope), then
        // escalate to SIGKILL after one more grace window.
        if (settled) return;
        graceTimer = setTimeout(() => {
          graceTimer = undefined;
          if (settled) return;
          try {
            child.kill("SIGTERM");
          } catch {
            // Process may have already exited.
          }
          stopScopeOnce();
          if (settled) return;
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (settled) return;
            try {
              child.kill("SIGKILL");
            } catch {
              // Process may have already exited.
            }
          }, graceMs);
          killTimer.unref?.();
        }, graceMs);
        graceTimer.unref?.();
      };

      const channel: ExecHostChannel = {
        input: child.stdout,
        output: child.stdin,
        security: { kind: "authenticated-transport" },
        ended,
        close,
      };
      if (options.onChannelOpen !== undefined) {
        try {
          options.onChannelOpen({
            channel,
            distro: options.distro,
            confined,
            sandboxMode,
            workspaceRoot: linuxWorkspaceRoot,
            boundRoots: confined && sandboxMode === "workspace-write"
              ? [linuxWorkspaceRoot, "/tmp", "/var/tmp", "/dev/shm", ...grantedRoots]
              : [],
          });
        } catch {
          // Observer failures must never break daemon startup.
        }
      }
      return channel;
    },
  };
}
