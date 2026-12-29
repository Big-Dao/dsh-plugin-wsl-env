/**
 * Peer-free confinement and call-context helpers shared by the Layer B WSL LSP
 * adapters (`lsp-fs-wsl`, `lsp-subprocess-wsl`), `environment-wsl-core`, and
 * `run-code-guard`.
 *
 * `ctx.subprocess.spawn()` is synchronous while `denyReads` and
 * `socketIsolation` probes run asynchronously in the distro. `lsp-fs-wsl`
 * pre-warms the resolved masks asynchronously during `resolve()` / `stat()` /
 * `streamText()`, `environment-wsl-core` seeds the same cache when opening a
 * confined daemon channel, and `lsp-subprocess-wsl` reads the cached entry
 * synchronously in `spawn()`, failing closed if no fresh entry exists.
 *
 * This module also carries a per-call `AsyncLocalStorage` binding so `lsp`
 * queries follow a worktree-switched `host.cwd` even when the upstream
 * `tool-lsp` reads only the base placeholder path from `workingDirectory`.
 *
 * This is a TypeScript source built to `lib/lsp-confinement.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/lsp-confinement
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { type BwrapDenyMasks } from "./bwrap.js";
import {
  DENY_FACTS_TTL_MS,
  EMPTY_DENY_MASKS,
  resolveDenyMasks,
  type DenyMasks,
} from "./deny-reads.js";
import { linuxPathContains } from "./paths.js";
import {
  masksInterop,
  SOCKET_FACTS_TTL_MS,
  SOCKET_ISOLATION_VALUES,
  socketMasksFor,
  type SocketIsolation,
} from "./socket-isolation.js";
import { DEFAULT_WSL_PATH, runCapture } from "./wsl.js";

/** Per-invocation Layer B execution binding carried across `lsp` queries. */
export interface WslLspCallContext {
  readonly handleId: string;
  readonly hostCwd?: string;
  readonly workspaceRoot?: string;
  readonly localRoot?: string;
}

const callContextStorage = new AsyncLocalStorage<WslLspCallContext>();

/** Run `fn` with a Layer B execution binding visible to `lsp-fs-wsl`. */
export function runWithWslLspContext<T>(context: WslLspCallContext, fn: () => T): T {
  return callContextStorage.run(context, fn);
}

/** Current Layer B execution binding, if invoked through `run-code-guard`'s `lsp` wrapper. */
export function currentWslLspContext(): WslLspCallContext | undefined {
  return callContextStorage.getStore();
}

/** Policy snapshot exposed by `environment-wsl-config` for sibling rows. */
export interface WslLspEnvironmentPolicy {
  readonly sandbox?: boolean;
  readonly wslPath?: string;
  readonly interopVisibility?: "visible" | "masked" | "disabled";
  readonly networkIsolation?: "inherit" | "none";
  readonly socketIsolation?: string;
  readonly denyReads?: readonly string[];
}

/** Resolved confinement flags and masks applied to the LSP read-only `bwrap` profile. */
export interface ResolvedWslLspConfinement {
  readonly maskWindowsDrive: boolean;
  readonly unshareNet: boolean;
  readonly denyMasks: DenyMasks;
  readonly socketMasks: readonly string[];
  readonly maskInterop: boolean;
}

/** Freshness window for resolved LSP confinement masks. */
export const LSP_CONFINEMENT_TTL_MS = Math.min(DENY_FACTS_TTL_MS, SOCKET_FACTS_TTL_MS);

const resolvedConfinementCache = new Map<string, { at: number; resolved: ResolvedWslLspConfinement }>();

/** Validate and normalize `socketIsolation`, failing closed on unknown values. */
export function normalizeLspSocketIsolation(value: unknown): SocketIsolation {
  if (value === undefined) return "off";
  if (typeof value === "string" && (SOCKET_ISOLATION_VALUES as readonly string[]).includes(value)) {
    return value as SocketIsolation;
  }
  throw new Error(`invalid socketIsolation value: ${JSON.stringify(value)}`);
}

/** Pick the effective `wsl.exe` path shared across `environment-wsl-config` and LSP rows. */
export function resolveLspWslPath(
  configuredWslPath: string | undefined,
  policy: WslLspEnvironmentPolicy | undefined,
): string {
  const configured = (configuredWslPath ?? "").trim();
  const fromPolicy = typeof policy?.wslPath === "string" ? policy.wslPath.trim() : "";
  if (configured.length > 0 && configured !== DEFAULT_WSL_PATH) return configured;
  if (fromPolicy.length > 0) return fromPolicy;
  return configured.length > 0 ? configured : DEFAULT_WSL_PATH;
}

/** Whether `policy` requires asynchronous distro probes before spawning a confined LSP server. */
export function policyNeedsDynamicMasks(policy: WslLspEnvironmentPolicy | undefined): boolean {
  if (policy === undefined) return false;
  const socketIsolation = normalizeLspSocketIsolation(policy.socketIsolation);
  const denyReads = Array.isArray(policy.denyReads) ? policy.denyReads : [];
  return denyReads.length > 0 || socketIsolation !== "off";
}

/**
 * Drop mask paths under `/tmp`, because the LSP read-only profile mounts an
 * empty private `--tmpfs /tmp` that already hides the host `/tmp` tree.
 * Mounting a mask inside that empty tmpfs would make `bwrap` fail to start.
 */
export function filterMasksUnderPrivateTmp(confinement: ResolvedWslLspConfinement): ResolvedWslLspConfinement {
  const outsideTmp = (path: string): boolean => !linuxPathContains(path, "/tmp");
  const denyMasks: BwrapDenyMasks = {
    dirs: (confinement.denyMasks.dirs ?? []).filter(outsideTmp),
    files: (confinement.denyMasks.files ?? []).filter(outsideTmp),
  };
  return {
    maskWindowsDrive: confinement.maskWindowsDrive,
    unshareNet: confinement.unshareNet,
    denyMasks: { dirs: denyMasks.dirs ?? [], files: denyMasks.files ?? [] },
    socketMasks: confinement.socketMasks.filter(outsideTmp),
    maskInterop: confinement.maskInterop,
  };
}

function confinementCacheKey(wslPath: string, distro: string, policy: WslLspEnvironmentPolicy): string {
  const interop = policy.interopVisibility ?? "visible";
  const net = policy.networkIsolation ?? "inherit";
  const sock = normalizeLspSocketIsolation(policy.socketIsolation);
  const deny = Array.isArray(policy.denyReads) ? policy.denyReads : [];
  return `${wslPath}\u0000${distro.toLowerCase()}\u0000${sock}\u0000${interop}\u0000${net}\u0000${JSON.stringify(deny)}`;
}

function staticConfinementFor(policy: WslLspEnvironmentPolicy): ResolvedWslLspConfinement {
  return {
    maskWindowsDrive: policy.interopVisibility !== undefined && policy.interopVisibility !== "visible",
    unshareNet: policy.networkIsolation === "none",
    denyMasks: EMPTY_DENY_MASKS,
    socketMasks: [],
    maskInterop: false,
  };
}

function defaultProbeRun(wslPath: string, signal?: AbortSignal): (argv: string[]) => Promise<string> {
  return (argv: string[]) => runCapture(wslPath.endsWith(".mjs") ? [process.execPath, wslPath, ...argv.slice(1)] : argv, signal);
}

/** Remember resolved confinement masks for one `(wslPath, distro, policy)` tuple. */
export function rememberWslLspConfinement(
  wslPath: string,
  distro: string,
  policy: WslLspEnvironmentPolicy,
  resolved: ResolvedWslLspConfinement,
  at = Date.now(),
): void {
  resolvedConfinementCache.set(confinementCacheKey(wslPath, distro, policy), { at, resolved });
}

/**
 * Synchronously read cached confinement masks for `spawn()`. Returns `undefined`
 * when dynamic masks (`denyReads` / `socketIsolation`) are active and no fresh
 * entry exists so the caller can fail closed.
 */
export function getCachedWslLspConfinement(
  wslPath: string,
  distro: string,
  policy: WslLspEnvironmentPolicy | undefined,
  now = Date.now(),
): ResolvedWslLspConfinement | undefined {
  if (policy === undefined) {
    return { maskWindowsDrive: false, unshareNet: false, denyMasks: EMPTY_DENY_MASKS, socketMasks: [], maskInterop: false };
  }
  const socketIsolation = normalizeLspSocketIsolation(policy.socketIsolation);
  const denyEntries = Array.isArray(policy.denyReads) ? policy.denyReads : [];
  if (denyEntries.length === 0 && socketIsolation === "off") {
    return staticConfinementFor(policy);
  }
  const entry = resolvedConfinementCache.get(confinementCacheKey(wslPath, distro, policy));
  if (entry !== undefined && now - entry.at < LSP_CONFINEMENT_TTL_MS) {
    return entry.resolved;
  }
  return undefined;
}

/**
 * Asynchronously probe and cache `denyReads` and `socketIsolation` masks for
 * one distro. Failures propagate without populating the cache.
 */
export async function prepareWslLspConfinement(options: {
  readonly wslPath: string;
  readonly distro: string;
  readonly policy: WslLspEnvironmentPolicy | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly runDenyReads?: (argv: string[]) => Promise<string>;
  readonly runSockets?: (argv: string[]) => Promise<string>;
}): Promise<ResolvedWslLspConfinement> {
  if (options.policy === undefined) {
    return { maskWindowsDrive: false, unshareNet: false, denyMasks: EMPTY_DENY_MASKS, socketMasks: [], maskInterop: false };
  }
  const policy = options.policy;
  const socketIsolation = normalizeLspSocketIsolation(policy.socketIsolation);
  const denyEntries = Array.isArray(policy.denyReads) ? policy.denyReads : [];
  const base = staticConfinementFor(policy);
  if (denyEntries.length === 0 && socketIsolation === "off") {
    return base;
  }
  const denyRun = options.runDenyReads ?? defaultProbeRun(options.wslPath, options.signal);
  const socketRun = options.runSockets ?? defaultProbeRun(options.wslPath, options.signal);
  const [denyResolved, socketMasks] = await Promise.all([
    denyEntries.length > 0
      ? resolveDenyMasks({
          entries: denyEntries,
          wslPath: options.wslPath,
          distro: options.distro,
          run: denyRun,
          signal: options.signal,
        })
      : Promise.resolve({ masks: EMPTY_DENY_MASKS, skipped: [] }),
    socketIsolation !== "off"
      ? socketMasksFor({
          mode: socketIsolation,
          wslPath: options.wslPath,
          distro: options.distro,
          run: socketRun,
          signal: options.signal,
        })
      : Promise.resolve([] as string[]),
  ]);
  const resolved: ResolvedWslLspConfinement = {
    maskWindowsDrive: base.maskWindowsDrive,
    unshareNet: base.unshareNet,
    denyMasks: denyResolved.masks,
    socketMasks,
    maskInterop: masksInterop(socketMasks),
  };
  rememberWslLspConfinement(options.wslPath, options.distro, policy, resolved);
  return resolved;
}

/** Test hook: clear cached LSP confinement entries. */
export function resetWslLspConfinementCache(): void {
  resolvedConfinementCache.clear();
}
