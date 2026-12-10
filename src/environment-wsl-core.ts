/**
 * Peer-free core for official-compatible `environment-wsl` and
 * `environment-wsl-config` providers (`@deepseek-ai/dsh-environment`).
 *
 * Keeps protocol framing inside `@deepseek-ai/dsh-environment/daemon.js` while
 * contributing what the upstream local/SSH transports explicitly leave out:
 * content-addressed daemon staging in distro cache, distro Node version
 * validation (`^24.22.3 || >=26.13.1`), distro-side `bwrap` confinement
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
import { createRequire } from "node:module";
import type { EnvironmentChannel, EnvironmentOpenContext, EnvironmentTransport } from "@deepseek-ai/dsh-environment";
import { pinnedWindowsEnv } from "./agent.js";
import { bwrapArgvPrefix, type BwrapDenyMasks } from "./bwrap.js";
import { EMPTY_DENY_MASKS, denyReadsConflict, resolveDenyMasks, validateDenyReadsConfig } from "./deny-reads.js";
import { writableRootsForDistro } from "./writable-roots.js";
import { toLinuxPath } from "./paths.js";
import { bwrapFailure, bwrapUsable, missingBwrapRemedy } from "./sandbox-core.js";
import { probeSessionRuntime } from "./session-runtime.js";
import { sessionScopePrefix, sessionScopeStopArgv, sessionScopeUnit, type SessionLimits } from "./session-scope.js";
import { socketMasksFor, type SocketIsolation } from "./socket-isolation.js";
import { ensureWritableRoots } from "./writable-roots.js";
import { DEFAULT_WSL_PATH, linuxHome, runCapture } from "./wsl.js";

/** Upstream `dsh-environment/daemon.js` supported Node versions. */
export const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";

const DIGEST_RE = /^[0-9a-f]{64}$/u;
const NODE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/u;
const BANNER_RE = /^\/\/\s*dsh-environment-daemon\s+(\{.*\})\s*$/u;
const STDERR_CAP_BYTES = 4096;
const STDERR_TAIL_CHARS = 512;
const MIN_KILL_GRACE_MS = 100;
export const DEFAULT_KILL_GRACE_MS = 2000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

/** Parsed metadata from line 1 of `@deepseek-ai/dsh-environment/daemon.js`. */
export interface EnvironmentDaemonBanner {
  readonly version?: string;
  readonly protocol?: { readonly major: number; readonly minor: number } | number;
  readonly protocolMajor?: number;
  readonly capabilities?: readonly string[];
  readonly node?: string;
}

/**
 * Parse the protocol-1.0 JSON banner carried on line 1 of `daemon.js`
 * (`// dsh-environment-daemon {...}`). Returns `undefined` when absent or
 * malformed so older/custom daemon bundles stay stageable.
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
 * Check whether a `node -v` string satisfies `@deepseek-ai/dsh-environment/daemon.js`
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
 * content-addressed user cache inside the distro (`~/.cache/dsh-wsl/environment/p<major>/<sha256>/daemon-<major>.js`
 * for protocol >= 1, or `<sha256>/daemon.js` otherwise), verifies its sha256
 * digest before atomically moving it into place, and prints the resolved
 * Linux path to stdout.
 *
 * @param digest - lowercase 64-char hex sha256 digest of the daemon bundle.
 * @param protocolMajor - optional protocol major from {@link parseDaemonBanner}.
 * @returns shell script expecting daemon bytes on stdin.
 */
export function environmentDaemonCacheScript(digest: string, protocolMajor?: number): string {
  if (!DIGEST_RE.test(digest)) {
    throw new RangeError(`Invalid daemon sha256 digest "${digest}".`);
  }
  const majorScoped = typeof protocolMajor === "number" && Number.isInteger(protocolMajor) && protocolMajor >= 1;
  const relDir = majorScoped ? `p${protocolMajor}/${digest}` : digest;
  const fileName = majorScoped ? `daemon-${protocolMajor}.js` : "daemon.js";
  return [
    "set -e",
    "umask 077",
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
 * Locate the official `@deepseek-ai/dsh-environment/daemon.js` bundle shipped by
 * the peer package.
 *
 * @returns host path to `daemon.js`.
 */
export function resolveDefaultDaemonPath(): string {
  const require = createRequire(import.meta.url);
  return require.resolve("@deepseek-ai/dsh-environment/daemon.js");
}

const stagedDaemons = new Map<string, Promise<string>>();
const verifiedNodes = new Map<string, Promise<string>>();
const resolvedRipgreps = new Map<string, Promise<string | undefined>>();

/** Forget cached staged-daemon lookups (for tests). */
export function resetEnvironmentDaemonCacheForTests(): void {
  stagedDaemons.clear();
}

/** Forget cached distro Node version checks (for tests). */
export function resetDistroNodeCacheForTests(): void {
  verifiedNodes.clear();
}

/** Forget cached distro ripgrep lookups (for tests). */
export function resetDistroRipgrepCacheForTests(): void {
  resolvedRipgreps.clear();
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
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(out).toString("utf8").trim());
      } else {
        const tail = Buffer.concat(err).toString("utf8").trim();
        reject(new Error(`failed to stage environment daemon in distro "${distro || "default"}" (exit ${String(code)})${tail.length > 0 ? `: ${tail}` : ""}`));
      }
    });
    child.stdin?.end(payload);
  });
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
 * Deploy `daemon.js` into `~/.cache/dsh-wsl/environment/<sha256>/daemon.js`
 * inside the distro with host+distro sha256 verification. Caches successful
 * staging per `(wslPath, distro, digest)`; failures are forgotten so retries
 * recover immediately.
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
  const digest = createHash("sha256").update(bytes).digest("hex");
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${digest}\u0000${banner?.protocolMajor ?? 0}`;
  const customHooks = options.readSource !== undefined || options.copy !== undefined;
  const existing = customHooks ? undefined : stagedDaemons.get(cacheKey);
  if (existing !== undefined) return existing;
  const script = environmentDaemonCacheScript(digest, banner?.protocolMajor);
  const copy = options.copy ?? ((body: string, data: Buffer) => copyStdinToDistro(wslPath, options.distro, body, data, options.signal));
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
  return pending;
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
  if (existing !== undefined) return existing;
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
      rawVersion = (await runner(probeArgv, options.signal)).trim();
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
          `which is incompatible with @deepseek-ai/dsh-environment/daemon.js (require ${DAEMON_NODE_RANGE}).`,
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
  return pending;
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
 * Resolve an in-distro ripgrep executable (`rg` by default) to pass as
 * `--ripgrep <path>` to `daemon.js`. Returns `undefined` without throwing when
 * `rg` is missing so `glob`/`grep` degrade gracefully as in `environment-local`.
 */
export async function resolveDistroRipgrep(options: ResolveRipgrepOptions): Promise<string | undefined> {
  const configured = options.ripgrepPath?.trim() ?? "";
  if (configured.startsWith("/")) return configured;
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const target = configured.length > 0 ? configured : "rg";
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${target}`;
  const customRun = options.run !== undefined;
  if (!customRun) {
    const cached = resolvedRipgreps.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const runner = options.run ?? ((argv: string[], signal?: AbortSignal) => runCapture(argv, signal));
  const probeArgv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "--exec",
    "sh",
    "-c",
    'command -v "$1" 2>/dev/null || true',
    "sh",
    target,
  ];
  const pending = runner(probeArgv, options.signal)
    .then((raw) => {
      const firstLine = raw.split(/\r?\n/u)[0]?.trim() ?? "";
      return firstLine.length > 0 ? firstLine : undefined;
    })
    .catch(() => undefined);
  if (!customRun) {
    resolvedRipgreps.set(cacheKey, pending);
    void pending.then((resolved) => {
      if (resolved === undefined && resolvedRipgreps.get(cacheKey) === pending) {
        resolvedRipgreps.delete(cacheKey);
      }
    });
  }
  return pending;
}

/** Subset of `ChildProcess` required by {@link WslEnvironmentTransportOptions.spawnProcess}. */
export type SpawnedDaemonProcess = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "kill" | "on">;

/** Configuration & injectable seams for {@link createWslEnvironmentTransport}. */
export interface WslEnvironmentTransportOptions {
  /** Target WSL distro name (empty selects WSL default). */
  distro: string;
  /** Path to `wsl.exe` or `.mjs` fake. */
  wslPath?: string;
  /** Working directory inside the distro (Linux or UNC); defaults to distro home. */
  cwd?: string;
  /** Whether to wrap the daemon in `bwrap`; fail-closed when true. Default true. */
  sandbox?: boolean;
  /** Sandbox mode; defaults to `"workspace-write"`. `"danger-full-access"` skips `bwrap`. */
  sandboxMode?: "workspace-write" | "read-only" | "danger-full-access";
  /** Workspace root to bind read-write under `workspace-write`; defaults to `cwd` or home. */
  workspaceRoot?: string;
  /** Session systemd user scope stance: `"auto"` (default), `true` (require), or `false`. */
  sessionSandbox?: boolean | "auto";
  /** Optional cgroup bounds applied when spawning under systemd scope. */
  sessionLimits?: SessionLimits;
  /** Shadow `/mnt` with an empty tmpfs inside `bwrap`. */
  maskWindowsDrive?: boolean;
  /** WSL interop visibility (`visible`, `masked`, `disabled`); overrides `maskWindowsDrive` when set. */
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
  /** Node binary inside distro; defaults to `"node"`. */
  nodePath?: string;
  /** Host path to `daemon.js`; resolves peer export when omitted. */
  daemonPath?: string;
  /** Optional explicit ripgrep binary path/command inside distro (`""` auto-probes `rg`). */
  ripgrepPath?: string;
  /** Additional grace (ms) added to `context.killGraceMs` before forcing SIGKILL. */
  killGraceMs?: number;
  /** Override daemon staging (tests). */
  stageDaemon?: (signal?: AbortSignal) => Promise<string>;
  /** Override Node version check (tests). */
  checkNode?: (signal?: AbortSignal) => Promise<string>;
  /** Override ripgrep lookup (tests). */
  resolveRipgrep?: (signal?: AbortSignal) => Promise<string | undefined>;
  /** Override bwrap usability probe (tests). */
  checkBwrap?: (signal?: AbortSignal) => Promise<boolean>;
  /** Override workspace physical directory check (tests). */
  checkWorkspaceRoot?: (root: string, signal?: AbortSignal) => Promise<void>;
  /** Override systemd scope probe runner (tests). */
  probeScope?: (argv: string[]) => Promise<string>;
  /** Override socket isolation probe runner (tests). */
  probeSockets?: (argv: string[]) => Promise<string>;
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

/**
 * Default scope stop helper: spawns `wsl.exe ... --exec systemctl --user stop <unit>.scope`
 * fire-and-forget, swallowing spawn errors.
 */
function defaultStopScope({ wslPath, distro, unit }: { wslPath: string; distro: string; unit: string }): void {
  const argv = sessionScopeStopArgv({ wslPath, distro, unit });
  const [cmd, ...rest] = wslCommand(argv[0] ?? wslPath);
  if (cmd === undefined) return;
  const child = spawn(cmd, [...rest, ...argv.slice(1)], {
    stdio: "ignore",
    windowsHide: true,
    env: pinnedWindowsEnv(process.env),
  });
  child.on("error", () => {});
}

/**
 * Create an official `EnvironmentTransport` that runs `@deepseek-ai/dsh-environment/daemon.js`
 * inside a WSL distro over stdio, wrapped in `bwrap` and (when usable/enabled)
 * a transient systemd user scope with `sessionLimits` and `killGraceMs` escalation.
 *
 * @param options - transport configuration and optional test seams.
 * @returns `EnvironmentTransport` ready to pass to `ctx.environments.register`.
 */
export function createWslEnvironmentTransport(options: WslEnvironmentTransportOptions): EnvironmentTransport {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
  const sandboxMode = options.sandboxMode ?? "workspace-write";
  const sandboxEnabled = options.sandbox !== false;
  const sessionSandbox = options.sessionSandbox ?? "auto";
  const socketIsolation: SocketIsolation = options.socketIsolation ?? "off";
  const effectiveMaskDrive = options.interopVisibility !== undefined
    ? options.interopVisibility !== "visible"
    : options.maskWindowsDrive === true;
  const networkIsolation = options.networkIsolation ?? "inherit";
  const providerKillGraceMs = Math.max(0, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  validateDenyReadsConfig(options.denyReads);

  return {
    async open(context: EnvironmentOpenContext): Promise<EnvironmentChannel> {
      context.signal.throwIfAborted();

      const checkNode = options.checkNode
        ?? ((signal?: AbortSignal) => resolveDistroNode({ distro: options.distro, wslPath, nodePath, signal }));
      const stageDaemon = options.stageDaemon
        ?? ((signal?: AbortSignal) => stageEnvironmentDaemon({ distro: options.distro, wslPath, daemonPath: options.daemonPath, signal }));
      const resolveRipgrep = options.resolveRipgrep
        ?? ((signal?: AbortSignal) => resolveDistroRipgrep({
          distro: options.distro,
          wslPath,
          ripgrepPath: options.ripgrepPath,
          signal,
        }));

      await checkNode(context.signal);
      context.signal.throwIfAborted();
      const stagedDaemon = await stageDaemon(context.signal);
      context.signal.throwIfAborted();
      const ripgrepBinary = await resolveRipgrep(context.signal).catch(() => undefined);
      context.signal.throwIfAborted();

      const confined = sandboxEnabled && sandboxMode !== "danger-full-access";
      let linuxWorkspaceRoot = "";
      let resolvedSocketMasks = options.socketMasks;
      let resolvedDenyMasks = options.denyMasks;
      const effectiveMaskInterop = options.maskInterop ?? (socketIsolation === "strict");
      if (confined) {
        const checkBwrap = options.checkBwrap
          ?? ((signal?: AbortSignal) => bwrapUsable({ wslPath, distro: options.distro, signal }));
        if (!(await checkBwrap(context.signal))) {
          throw new Error(bwrapFailure(wslPath, options.distro) ?? missingBwrapRemedy(options.distro));
        }
        const rawWorkspace = options.workspaceRoot && options.workspaceRoot.length > 0
          ? options.workspaceRoot
          : options.cwd && options.cwd.length > 0
            ? options.cwd
            : await (options.resolveHome
              ? options.resolveHome(context.signal)
              : linuxHome(options.distro, { wslPath, signal: context.signal }));
        linuxWorkspaceRoot = toLinuxPath(rawWorkspace);
        if (sandboxMode === "workspace-write") {
          const checkRoot = options.checkWorkspaceRoot
            ?? ((root: string, signal?: AbortSignal) => ensureWritableRoots({
              wslPath,
              distro: options.distro,
              roots: [root],
              signal,
              run: (argv) => runCapture([...wslCommand(wslPath), ...argv.slice(1)], signal),
            }));
          await checkRoot(linuxWorkspaceRoot, context.signal);
        }
        if (resolvedSocketMasks === undefined && socketIsolation !== "off") {
          const socketRun = options.probeSockets ?? ((argv: string[]) => runCapture(wslProbeArgv(wslPath, argv), context.signal));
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
            // The paths this distro actually binds: a per-distro override wins,
            // and an explicit empty list binds nothing extra here.
            const grantedRoots = writableRootsForDistro(
              { configured: options.writableRoots, configuredByDistro: options.writableRootsByDistro },
              options.distro,
            );
            const denyRun = options.probeDenyReads ?? ((argv: string[]) => runCapture(wslProbeArgv(wslPath, argv), context.signal));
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
      const distroArgv: string[] = [];
      if (unit !== undefined) {
        distroArgv.push(...sessionScopePrefix(unit, options.sessionLimits));
      }
      if (confined) {
        const grantedRoots = writableRootsForDistro(
          { configured: options.writableRoots, configuredByDistro: options.writableRootsByDistro },
          options.distro,
        );
        distroArgv.push(...bwrapArgvPrefix(
          { mode: sandboxMode, workspaceRoot: linuxWorkspaceRoot },
          {
            realTmp: true,
            pidNamespace: unit === undefined,
            maskWindowsDrive: effectiveMaskDrive,
            writableRoots: grantedRoots,
            readonlySubpaths: options.readonlySubpaths,
            socketMasks: resolvedSocketMasks,
            maskInterop: effectiveMaskInterop,
            denyMasks: resolvedDenyMasks,
            unshareNet: networkIsolation === "none",
          },
        ));
      }
      distroArgv.push(
        nodePath,
        stagedDaemon,
        "serve",
        "--stdio",
        ...(ripgrepBinary !== undefined && ripgrepBinary.length > 0 ? ["--ripgrep", ripgrepBinary] : []),
      );

      const [cmd, ...cmdPrefix] = wslCommand(wslPath);
      if (cmd === undefined) throw new Error("environment-wsl: missing wsl executable");
      const hostArgs = [...cmdPrefix];
      if (options.distro.length > 0) hostArgs.push("-d", options.distro);
      if (options.cwd && options.cwd.length > 0) hostArgs.push("--cd", toLinuxPath(options.cwd));
      hostArgs.push("--exec", ...distroArgv);

      context.signal.throwIfAborted();
      const spawnFn = options.spawnProcess ?? ((executable: string, args: readonly string[]) =>
        spawn(executable, [...args], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
          env: pinnedWindowsEnv(process.env),
        }));
      const child = spawnFn(cmd, hostArgs);
      if (child.stdout === null || child.stdin === null) {
        child.kill("SIGTERM");
        throw new Error("environment-wsl: daemon child started without stdio pipes");
      }

      let stderrBytes = 0;
      const stderrChunks: Buffer[] = [];
      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes >= STDERR_CAP_BYTES) return;
        const slice = chunk.subarray(0, STDERR_CAP_BYTES - stderrBytes);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      });

      let closed = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      let scopeStopped = false;
      const stopScopeFn = options.stopScope ?? defaultStopScope;
      const stopScopeOnce = () => {
        if (unit === undefined || scopeStopped) return;
        scopeStopped = true;
        stopScopeFn({ wslPath, distro: options.distro, unit });
      };

      const ended = new Promise<Error>((resolve) => {
        let settled = false;
        const finish = (error: Error) => {
          if (settled) return;
          settled = true;
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          resolve(error);
        };
        child.on("error", (error) => {
          stopScopeOnce();
          finish(error instanceof Error ? error : new Error(String(error)));
        });
        child.on("exit", (code, signalName) => {
          stopScopeOnce();
          const tail = Buffer.concat(stderrChunks).toString("utf8").trim().slice(-STDERR_TAIL_CHARS);
          const why = signalName ?? `code ${String(code)}`;
          finish(new Error(`environment-wsl daemon exited with ${why}${tail.length > 0 ? `: ${tail}` : ""}`));
        });
      });

      const close = () => {
        if (closed) return;
        closed = true;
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
        const requestedGrace = (Number.isFinite(context.killGraceMs) ? context.killGraceMs : 0) + providerKillGraceMs;
        const graceMs = Math.min(MAX_NODE_TIMEOUT_MS, Math.max(MIN_KILL_GRACE_MS, requestedGrace));
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may have already exited.
          }
        }, graceMs);
        killTimer.unref?.();
        stopScopeOnce();
      };

      return {
        input: child.stdout,
        output: child.stdin,
        security: { kind: "authenticated-transport" },
        ended,
        close,
      };
    },
  };
}
