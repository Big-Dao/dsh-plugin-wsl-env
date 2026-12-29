/**
 * Staging and verification of the official `@deepseek-ai/dsh-exec-host/daemon.js`
 * bundle and the `bwrap` scope shim inside a distro's content-addressed cache,
 * plus distro Node version compatibility checks.
 *
 * This is a TypeScript source built to `lib/environment-daemon-stage.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-daemon-stage
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { DEFAULT_WSL_PATH, raceProbeAbort } from "./wsl.js";
import { DIGEST_RE, copyStdinToDistro } from "./environment-installer-primitives.js";
import { stagedBwrapShims, stagedDaemons } from "./environment-install-caches.js";

/** Upstream `dsh-exec-host/daemon.js` supported Node versions. */
export const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";

const NODE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/u;
const BANNER_RE = /^\/\/\s*dsh-exec-host-daemon\s+(\{.*\})\s*$/u;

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
 * malformed; `stageEnvironmentDaemon` rejects such bundles.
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
 * @param protocolMajor - positive protocol major from `parseDaemonBanner`.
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
 * Build the distro-side `sh -c` script that stages `BWRAP_SCOPE_SHIM_SOURCE`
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

/**
 * Deploy `BWRAP_SCOPE_SHIM_SOURCE` into the distro and return the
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
