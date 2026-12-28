/**
 * Bridge the upstream `ctx.worktrees` service for Layer B WSL remote-workspace
 * sessions without forking `@deepseek-ai/dsh-experimental-worktree`.
 *
 * Local Windows, Layer A UNC, and non-WSL execution-host sessions delegate
 * straight through to the upstream implementation. For Layer B WSL sessions,
 * every worktree path is represented coherently in both worlds:
 * - Local placeholder coordinate: `<localRoot>/<pool>/<branch>` (empty
 *   placeholder directory materialized on Windows disk so host-side tools and
 *   adapters launching with `cwd = workingDirectory.get(session)` never fail
 *   with `ENOENT`, and pruned when empty after archive cleanup).
 * - Distro POSIX coordinate: `<workspaceRoot>/<pool>/<branch>`.
 *
 * Switching moves both coordinates atomically through
 * `workingDirectory.set(agent, localPath, signal, { id, cwd })`, and appends
 * the upstream `plugin:worktree/created` or `plugin:worktree/entered` record
 * via `@deepseek-ai/dsh-session-store`.
 *
 * @module dsh-plugin-wsl-env/wsl-worktree-service
 */

import { mkdir, realpath, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import { appendPluginRecord } from "@deepseek-ai/dsh-session-store";
import { installFacadeMethodStacked, type StackMethod } from "./facade-method-stack.js";
import { isWorldPathUnder, isWslUnc, linuxPathContains, normalizeLinuxPath, posixToUnc, uncToPosix } from "./paths.js";
import { normalizePolicyWritableRoots, resolveExecHostDistro } from "./provider-common.js";
import { mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceMarkerError, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { findLinkedWorktreeCommonDir } from "./worktree-grants.js";
import { configuredWritableRootsForDistro } from "./writable-roots.js";
import { WORKTREE_POOL_RELATIVE, WslWorktreeBridge, WslWorktreeError } from "./wsl-worktree.js";

const WORKTREE_STACK_SYMBOL = Symbol.for("dsh-plugin-wsl-env/worktreeServiceWrapStacks");
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_BASE_BRANCHES = 50;

/** Upstream `WorktreeError` constructor discovered from the live service instance. */
export type WorktreeErrorCtor = new (message: string, code: string, options?: ErrorOptions) => Error;

/** Minimal `workingDirectory` slice needed by the worktree service bridge. */
export interface WorktreeWorkingDirectorySlice {
  get?: (session: unknown) => string | undefined;
  host?: (session: unknown) => { id?: string; cwd?: string } | undefined;
  set?: (agent: unknown, path: string, signal?: AbortSignal, host?: { id: string; cwd: string } | null) => Promise<unknown>;
}

/** Resolved Layer B WSL binding for a Session or Agent. */
interface LayerBWslWorktreeBinding {
  readonly handleId: string;
  readonly localRoot: string;
  readonly localCwd: string;
  readonly workspaceRoot: string;
  readonly hostCwd: string;
}

/** Config slice read from the live upstream `WorktreeService` instance. */
interface UpstreamWorktreeConfig {
  readonly directory?: unknown;
  readonly queryTimeoutMs?: unknown;
  readonly timeoutMs?: unknown;
  readonly maxBaseBranches?: unknown;
}

/** Recorded worktree shape mirrored from upstream `CreatedWorktree` / `SessionWorktree`. */
interface RecordedWorktree {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly repositoryRoot: string;
}

/** Options for {@link installWslWorktreeServiceBridge}. */
export interface InstallWslWorktreeServiceBridgeOptions {
  readonly ctx: Context;
  readonly worktrees: object;
  readonly remoteWorkspaceStore: string;
  readonly workingDirectory: WorktreeWorkingDirectorySlice;
  readonly isWslHostHandle: (hostId: string, headerCwd: string, localPath: string | undefined) => boolean;
  readonly getBridge: (handleId: string) => WslWorktreeBridge | undefined;
}

/** Whether `error` is a remote-workspace marker error (including cross-realm). */
function isMarkerError(error: unknown): boolean {
  return error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError");
}

/** Whether local `path` equals `root` or lies beneath it. */
function withinLocalPath(root: string, path: string): boolean {
  const rest = relative(root, path);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/** Map a remote worktree POSIX path back into the local placeholder subtree. */
export function localPathForRemoteWorktree(
  localRoot: string,
  workspaceRoot: string,
  repositoryRoot: string,
  targetRemotePath: string,
): string {
  const target = posix.normalize(targetRemotePath);
  const ws = posix.normalize(workspaceRoot);
  const repo = posix.normalize(repositoryRoot);
  if (linuxPathContains(target, ws)) {
    const rel = posix.relative(ws, target);
    return rel.length === 0 ? localRoot : join(localRoot, ...rel.split("/"));
  }
  if (linuxPathContains(target, repo)) {
    const rel = posix.relative(repo, target);
    return rel.length === 0 ? localRoot : join(localRoot, ...rel.split("/"));
  }
  throw new WslWorktreeError(
    `worktree path ${JSON.stringify(target)} escapes the remote workspace root ${JSON.stringify(ws)}`,
    "WORKTREE_OUTSIDE_WORKSPACE",
  );
}

/**
 * Materialize an empty local placeholder directory for a Layer B WSL worktree
 * so host-side subprocesses spawned with `cwd = workingDirectory.get(session)`
 * do not fail with `ENOENT`. Rejects paths that escape `localRoot` before or
 * after symlink resolution.
 */
export async function ensureLocalWorktreePlaceholderDir(localRoot: string, localPath: string): Promise<void> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(localRoot);
  } catch (error) {
    throw new WslWorktreeError(
      `cannot resolve local workspace root ${JSON.stringify(localRoot)}`,
      "WORKTREE_OUTSIDE_WORKSPACE",
      { cause: error },
    );
  }
  const resolvedTarget = resolve(localPath);
  if (!withinLocalPath(canonicalRoot, resolvedTarget)) {
    throw new WslWorktreeError(
      `worktree placeholder path ${JSON.stringify(localPath)} escapes local workspace root ${JSON.stringify(localRoot)}`,
      "WORKTREE_OUTSIDE_WORKSPACE",
    );
  }
  if (resolvedTarget === canonicalRoot) return;
  await mkdir(resolvedTarget, { recursive: true });
  const realTarget = await realpath(resolvedTarget);
  if (!withinLocalPath(canonicalRoot, realTarget)) {
    throw new WslWorktreeError(
      `worktree placeholder path ${JSON.stringify(localPath)} escapes local workspace root ${JSON.stringify(localRoot)}`,
      "WORKTREE_OUTSIDE_WORKSPACE",
    );
  }
}

/**
 * Best-effort cleanup of an empty local placeholder directory and its empty
 * ancestors beneath `localRoot` (never removing `localRoot` itself).
 */
export async function cleanupEmptyLocalWorktreePlaceholderDir(localRoot: string, localPath: string): Promise<void> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(localRoot);
  } catch {
    return;
  }
  let current = resolve(localPath);
  while (current !== canonicalRoot && withinLocalPath(canonicalRoot, current)) {
    try {
      await rmdir(current);
    } catch {
      break;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Append a `plugin:worktree/created` or `plugin:worktree/entered` record to the
 * live Session log through the host's singleton `@deepseek-ai/dsh-session-store`.
 */
export function recordWorktreePluginEvent(
  session: unknown,
  type: "plugin:worktree/created" | "plugin:worktree/entered",
  data: Record<string, unknown>,
): void {
  const append = appendPluginRecord as unknown as (target: unknown, recordType: string, payload: unknown) => unknown;
  append(session, type, data);
}

/**
 * Discover the live `WorktreeService`'s `WorktreeError` constructor without side
 * effects by calling `retry({}, true)` and inspecting the thrown error.
 */
export function discoverWorktreeErrorCtor(worktrees: unknown): WorktreeErrorCtor | undefined {
  const retry = (worktrees as { retry?: (session: unknown, fetch: boolean) => void } | null | undefined)?.retry;
  if (typeof retry !== "function") return undefined;
  try {
    retry.call(worktrees, {}, true);
  } catch (error) {
    if (error instanceof Error && error.name === "WorktreeError" && typeof (error as { code?: unknown }).code === "string") {
      return error.constructor as WorktreeErrorCtor;
    }
  }
  return undefined;
}

/**
 * Wrap a {@link WslWorktreeError} into the host `WorktreeService`'s live
 * `WorktreeError` class so upstream `instanceof WorktreeError` checks succeed.
 */
export function asHostWorktreeError(error: unknown, ctor: WorktreeErrorCtor | undefined): unknown {
  if (!(error instanceof WslWorktreeError) || ctor === undefined) return error;
  return new ctor(error.message, error.code, { cause: error });
}

/** Read upstream config tunables safely with upstream defaults. */
function readConfig(worktrees: object): {
  poolRelative: string;
  queryTimeoutMs: number;
  timeoutMs: number;
  maxBaseBranches: number;
} {
  const raw = (worktrees as { config?: UpstreamWorktreeConfig }).config;
  const poolRelative = typeof raw?.directory === "string" && raw.directory.length > 0 ? raw.directory : WORKTREE_POOL_RELATIVE;
  const queryTimeoutMs = typeof raw?.queryTimeoutMs === "number" && raw.queryTimeoutMs > 0 ? raw.queryTimeoutMs : DEFAULT_QUERY_TIMEOUT_MS;
  const timeoutMs = typeof raw?.timeoutMs === "number" && raw.timeoutMs > 0 ? raw.timeoutMs : DEFAULT_COMMAND_TIMEOUT_MS;
  const maxBaseBranches = typeof raw?.maxBaseBranches === "number" && raw.maxBaseBranches > 0 ? raw.maxBaseBranches : DEFAULT_MAX_BASE_BRANCHES;
  return { poolRelative, queryTimeoutMs, timeoutMs, maxBaseBranches };
}

/** Validate a host `WorktreeService` error-producing call with `asHostWorktreeError`. */
async function wrapError<T>(ctor: WorktreeErrorCtor | undefined, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw asHostWorktreeError(error, ctor);
  }
}

/** Read a service from `ctx.get` without throwing. */
function serviceOf(ctx: Context, name: string): unknown {
  const lookup = (ctx as { get?: (key: string) => unknown }).get;
  if (typeof lookup !== "function") return undefined;
  try {
    return lookup.call(ctx, name);
  } catch {
    return undefined;
  }
}

/** Resolve whether `session` targets a Layer B WSL placeholder workspace. */
function resolveLayerBWslSession(
  session: unknown,
  store: string,
  workingDirectory: WorktreeWorkingDirectorySlice,
  isWslHostHandle: (hostId: string, headerCwd: string, localPath: string | undefined) => boolean,
): LayerBWslWorktreeBinding | undefined {
  if (session === null || typeof session !== "object") return undefined;
  const headerCwd = typeof (session as { header?: { cwd?: unknown } }).header?.cwd === "string"
    ? (session as { header: { cwd: string } }).header.cwd
    : "";
  let host: { id?: string; cwd?: string } | undefined;
  let localPath: string | undefined;
  try {
    const binding = workingDirectory.host?.(session);
    if (binding !== undefined && binding !== null) host = binding;
    const current = workingDirectory.get?.(session);
    if (typeof current === "string" && current.length > 0) localPath = current;
  } catch {
    throw new WslWorktreeError(
      "worktree bridge cannot read this Session's working directory binding",
      "WORKTREE_HOST_UNSUPPORTED",
    );
  }
  let mapped: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
  let markerError: Error | undefined;
  for (const candidate of [localPath, headerCwd]) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    try {
      const found = mapRemoteWorkspaceLocalPathSync(store, candidate);
      if (found !== undefined) {
        mapped = found;
        break;
      }
    } catch (error) {
      if (isMarkerError(error)) {
        markerError = error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  if (typeof host?.id === "string" && host.id.length > 0) {
    if (!isWslHostHandle(host.id, headerCwd, localPath)) return undefined;
    if (mapped === undefined) {
      if (markerError !== undefined) {
        throw new WslWorktreeError(
          `worktree bridge cannot read remote workspace marker: ${markerError.message}`,
          "WORKTREE_HOST_UNSUPPORTED",
          { cause: markerError },
        );
      }
      return undefined;
    }
    return {
      handleId: host.id,
      localRoot: mapped.localRoot,
      localCwd: localPath ?? mapped.localRoot,
      workspaceRoot: mapped.cwd,
      hostCwd: typeof host.cwd === "string" && host.cwd.length > 0 ? host.cwd : mapped.remotePath,
    };
  }
  if (mapped !== undefined) {
    if (!isWslHostHandle(mapped.host, headerCwd, localPath)) return undefined;
    return {
      handleId: mapped.host,
      localRoot: mapped.localRoot,
      localCwd: localPath ?? mapped.localRoot,
      workspaceRoot: mapped.cwd,
      hostCwd: mapped.remotePath,
    };
  }
  if (markerError !== undefined) {
    throw new WslWorktreeError(
      `worktree bridge cannot read remote workspace marker: ${markerError.message}`,
      "WORKTREE_HOST_UNSUPPORTED",
      { cause: markerError },
    );
  }
  return undefined;
}

/** Map one local path inside the placeholder store, failing closed on broken markers. */
function mapChecked(store: string, localPath: string): ReturnType<typeof mapRemoteWorkspaceLocalPathSync> {
  try {
    return mapRemoteWorkspaceLocalPathSync(store, localPath);
  } catch (error) {
    if (isMarkerError(error)) {
      throw new WslWorktreeError(
        `worktree bridge cannot read remote workspace marker: ${(error as Error).message}`,
        "WORKTREE_HOST_UNSUPPORTED",
        { cause: error },
      );
    }
    throw error;
  }
}

/** Install HMR-safe stacked wrappers on the live `ctx.worktrees` service. */
export function installWslWorktreeServiceBridge(options: InstallWslWorktreeServiceBridgeOptions): () => void {
  const { ctx, worktrees, workingDirectory, isWslHostHandle, getBridge } = options;
  const store = resolveRemoteWorkspaceStore(options.remoteWorkspaceStore);
  const errorCtor = discoverWorktreeErrorCtor(worktrees);
  const disposers: Array<() => void> = [];

  const requireBridge = (handleId: string): WslWorktreeBridge => {
    const bridge = getBridge(handleId);
    if (bridge === undefined) {
      throw new WslWorktreeError(
        `worktree bridge cannot reach execution host ${JSON.stringify(handleId)}`,
        "WORKTREE_UNAVAILABLE",
      );
    }
    return bridge;
  };

  const requireWorkingDirectorySet = () => {
    const set = workingDirectory.set;
    if (typeof set !== "function") {
      throw new WslWorktreeError(
        "worktree bridge cannot update this Session's working directory: workingDirectory.set is unavailable",
        "WORKTREE_UNAVAILABLE",
      );
    }
    return set;
  };

  const isCommonDirWritable = async (
    binding: LayerBWslWorktreeBinding,
    commonDir: string,
    policyRoots: readonly string[] | undefined,
    signal: AbortSignal | undefined,
  ): Promise<boolean> => {
    const distro = resolveExecHostDistro(ctx, binding.handleId);
    if (distro.length === 0) return false;
    const normalizedCommon = normalizeLinuxPath(commonDir);
    const resolveHostDistro = (host: string) => resolveExecHostDistro(ctx, host);
    const normalizedPolicy = normalizePolicyWritableRoots(policyRoots, {
      distro,
      remoteWorkspaceStore: store,
      resolveHostDistro,
    });
    const configured = await configuredWritableRootsForDistro(distro, signal);
    const allRoots = [...normalizedPolicy, ...configured];
    for (const root of allRoots) {
      if (root.startsWith("/") && linuxPathContains(normalizedCommon, normalizeLinuxPath(root))) return true;
      const parsedUnc = uncToPosix(root);
      if (parsedUnc !== undefined
        && parsedUnc.distro.toLowerCase() === distro.toLowerCase()
        && linuxPathContains(normalizedCommon, normalizeLinuxPath(parsedUnc.linuxPath))) {
        return true;
      }
    }
    const fs = serviceOf(ctx, "fs") as FileSystem | undefined;
    if (fs === undefined || typeof fs.resolve !== "function" || typeof fs.lstat !== "function") return false;
    const effectiveSignal = signal ?? new AbortController().signal;
    const uncRoot = posixToUnc(distro, binding.workspaceRoot);
    const found = await findLinkedWorktreeCommonDir(fs, uncRoot, effectiveSignal, async (administration) => {
      for (const root of allRoots) {
        if (!root.startsWith("/") && !isWslUnc(root)) continue;
        const granted = isWslUnc(root) ? root : posixToUnc(distro, root);
        try {
          const target = await fs.resolve(granted, { cwd: granted, signal: effectiveSignal });
          const info = await fs.stat(target, effectiveSignal);
          if (info?.type === "directory" && isWorldPathUnder(administration, fs.processPath(target))) return true;
        } catch {
          // Ignore unreadable grant entry while checking for forgery.
        }
      }
      return false;
    });
    if (found === undefined) return false;
    const foundLinux = uncToPosix(found)?.linuxPath;
    return foundLinux !== undefined && normalizeLinuxPath(foundLinux) === normalizedCommon;
  };

  const install = (method: string, run: (this: unknown, next: StackMethod, args: unknown[]) => unknown): void => {
    const dispose = installFacadeMethodStacked(worktrees, method, run, undefined, WORKTREE_STACK_SYMBOL);
    if (dispose !== undefined) disposers.push(dispose);
  };

  install("inspectSource", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [session, signal] = args as [unknown, AbortSignal | undefined];
    let binding: LayerBWslWorktreeBinding | undefined;
    try {
      binding = resolveLayerBWslSession(session, store, workingDirectory, isWslHostHandle);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (binding === undefined) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(binding.handleId);
      return await bridge.inspectSource(
        session,
        { handleId: binding.handleId, hostCwd: binding.hostCwd, workspaceRoot: binding.workspaceRoot },
        {
          timeoutMs: cfg.queryTimeoutMs,
          isCommonDirWritable: (commonDir, policyRoots, probeSignal) =>
            isCommonDirWritable(binding, commonDir, policyRoots, probeSignal),
        },
        signal,
      );
    });
  });

  install("baseBranches", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [session, query, signal] = args as [unknown, string, AbortSignal | undefined];
    let binding: LayerBWslWorktreeBinding | undefined;
    try {
      binding = resolveLayerBWslSession(session, store, workingDirectory, isWslHostHandle);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (binding === undefined) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(binding.handleId);
      return await bridge.listBaseBranches(
        session,
        { handleId: binding.handleId, hostCwd: binding.hostCwd, workspaceRoot: binding.workspaceRoot },
        query,
        { timeoutMs: cfg.queryTimeoutMs, maxBaseBranches: cfg.maxBaseBranches },
        signal,
      );
    });
  });

  install("create", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [agent, request, signal, onPhase] = args as [
      { session?: unknown },
      { name?: string; from?: string; fetch?: boolean } | undefined,
      AbortSignal | undefined,
      ((phase: "fetch" | "prepare" | "checkout") => void) | undefined,
    ];
    let binding: LayerBWslWorktreeBinding | undefined;
    try {
      binding = resolveLayerBWslSession(agent?.session, store, workingDirectory, isWslHostHandle);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (binding === undefined) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    const sessionState = (worktrees as { sessionState?: (session: unknown) => { namePrefix?: unknown } }).sessionState;
    const prefixRaw = typeof sessionState === "function" ? sessionState.call(worktrees, agent.session)?.namePrefix : undefined;
    const namePrefix = typeof prefixRaw === "string" && prefixRaw.length > 0 ? prefixRaw : "dsh-";
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(binding.handleId);
      const setDirectory = requireWorkingDirectorySet();
      let switchedLocalPath: string | undefined;
      const created = await bridge.createWorktreeCheckout(
        agent,
        { handleId: binding.handleId, hostCwd: binding.hostCwd, workspaceRoot: binding.workspaceRoot },
        {
          ...(request?.name === undefined ? {} : { name: request.name }),
          ...(request?.from === undefined ? {} : { from: request.from }),
          ...(request?.fetch === undefined ? {} : { fetch: request.fetch }),
          namePrefix,
          poolRelative: cfg.poolRelative,
          timeoutMs: cfg.timeoutMs,
          ...(onPhase === undefined ? {} : { onPhase }),
          switchDirectory: async (targetRemotePath, switchSignal, repositoryRoot) => {
            const localTarget = localPathForRemoteWorktree(
              binding.localRoot,
              binding.workspaceRoot,
              repositoryRoot ?? binding.workspaceRoot,
              targetRemotePath,
            );
            await ensureLocalWorktreePlaceholderDir(binding.localRoot, localTarget);
            await setDirectory(agent, localTarget, switchSignal, { id: binding.handleId, cwd: targetRemotePath });
            switchedLocalPath = localTarget;
          },
        },
        signal,
      );
      const localPath = switchedLocalPath ?? localPathForRemoteWorktree(
        binding.localRoot,
        binding.workspaceRoot,
        created.repositoryRoot,
        created.path,
      );
      const record = {
        path: localPath,
        branch: created.branch ?? "",
        baseCommit: created.baseCommit ?? "",
        repositoryRoot: binding.localRoot,
      };
      recordWorktreePluginEvent(agent.session, "plugin:worktree/created", record);
      return record;
    });
  });

  install("enter", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [agent, request, signal] = args as [
      { session?: unknown },
      { name: string },
      AbortSignal | undefined,
    ];
    let binding: LayerBWslWorktreeBinding | undefined;
    try {
      binding = resolveLayerBWslSession(agent?.session, store, workingDirectory, isWslHostHandle);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (binding === undefined) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(binding.handleId);
      const setDirectory = requireWorkingDirectorySet();
      let switchedLocalPath: string | undefined;
      const entered = await bridge.enterExistingWorktree(
        agent,
        { handleId: binding.handleId, hostCwd: binding.hostCwd, workspaceRoot: binding.workspaceRoot },
        request.name,
        {
          poolRelative: cfg.poolRelative,
          timeoutMs: cfg.timeoutMs,
          switchDirectory: async (targetRemotePath, switchSignal, repositoryRoot) => {
            const localTarget = localPathForRemoteWorktree(
              binding.localRoot,
              binding.workspaceRoot,
              repositoryRoot ?? binding.workspaceRoot,
              targetRemotePath,
            );
            await ensureLocalWorktreePlaceholderDir(binding.localRoot, localTarget);
            await setDirectory(agent, localTarget, switchSignal, { id: binding.handleId, cwd: targetRemotePath });
            switchedLocalPath = localTarget;
          },
        },
        signal,
      );
      const localPath = switchedLocalPath ?? localPathForRemoteWorktree(
        binding.localRoot,
        binding.workspaceRoot,
        entered.repositoryRoot,
        entered.path,
      );
      const record = {
        path: localPath,
        ...(entered.branch === undefined ? {} : { branch: entered.branch }),
        repositoryRoot: binding.localRoot,
      };
      recordWorktreePluginEvent(agent.session, "plugin:worktree/entered", record);
      return record;
    });
  });

  install("exit", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [agent, signal] = args as [{ session?: unknown }, AbortSignal | undefined];
    let binding: LayerBWslWorktreeBinding | undefined;
    try {
      binding = resolveLayerBWslSession(agent?.session, store, workingDirectory, isWslHostHandle);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (binding === undefined) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(binding.handleId);
      const setDirectory = requireWorkingDirectorySet();
      const left = await bridge.exitCurrentWorktree(
        agent,
        { handleId: binding.handleId, hostCwd: binding.hostCwd, workspaceRoot: binding.workspaceRoot },
        {
          poolRelative: cfg.poolRelative,
          timeoutMs: cfg.timeoutMs,
          switchDirectory: async (targetRemotePath, switchSignal) => {
            await setDirectory(agent, binding.localRoot, switchSignal, { id: binding.handleId, cwd: targetRemotePath });
          },
        },
        signal,
      );
      const localPath = localPathForRemoteWorktree(
        binding.localRoot,
        binding.workspaceRoot,
        left.repositoryRoot,
        left.path,
      );
      return {
        path: localPath,
        ...(left.branch === undefined ? {} : { branch: left.branch }),
        ...(left.baseCommit === undefined ? {} : { baseCommit: left.baseCommit }),
        repositoryRoot: binding.localRoot,
      };
    });
  });

  install("readMissing", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [session, directory, signal] = args as [unknown, string, AbortSignal | undefined];
    const sessionStates = (worktrees as { sessionStates?: { stateOf?: (s: unknown) => { created?: RecordedWorktree | null; restoring?: boolean } } }).sessionStates;
    const rawState = sessionStates?.stateOf?.(session);
    const sessionStateFn = (worktrees as { sessionState?: (s: unknown) => { created?: RecordedWorktree | null } }).sessionState;
    const created = rawState?.created ?? (typeof sessionStateFn === "function" ? sessionStateFn.call(worktrees, session)?.created ?? null : null);
    if (created === null || created === undefined) return next.apply(this, args);
    let mappedPath: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    let mappedRoot: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    try {
      mappedPath = mapChecked(store, created.path);
      mappedRoot = mapChecked(store, created.repositoryRoot);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (mappedPath === undefined && mappedRoot === undefined) return next.apply(this, args);
    if (mappedPath === undefined || mappedRoot === undefined || mappedPath.host !== mappedRoot.host) {
      return Promise.reject(asHostWorktreeError(
        new WslWorktreeError("worktree and repository root do not map to the same WSL execution host", "WORKTREE_HOST_UNSUPPORTED"),
        errorCtor,
      ));
    }
    if (!isWslHostHandle(mappedPath.host, created.path, directory)) return next.apply(this, args);
    if (!withinLocalPath(created.path, directory)) return Promise.resolve(null);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(mappedPath.host);
      const missing = await bridge.checkMissingWorktree(
        session,
        {
          workspaceRoot: mappedRoot.remotePath,
          worktreePath: mappedPath.remotePath,
          branch: created.branch,
          restoring: rawState?.restoring === true,
          timeoutMs: cfg.queryTimeoutMs,
        },
        signal,
      );
      if (missing === null) {
        await ensureLocalWorktreePlaceholderDir(mappedRoot.localRoot, created.path);
      }
      return missing;
    });
  });

  install("restore", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [agent, request, signal, onPhase] = args as [
      { session?: unknown },
      RecordedWorktree,
      AbortSignal | undefined,
      ((phase: "prepare" | "checkout") => void) | undefined,
    ];
    let mappedPath: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    let mappedRoot: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    try {
      mappedPath = mapChecked(store, request.path);
      mappedRoot = mapChecked(store, request.repositoryRoot);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (mappedPath === undefined && mappedRoot === undefined) return next.apply(this, args);
    if (mappedPath === undefined || mappedRoot === undefined || mappedPath.host !== mappedRoot.host) {
      return Promise.reject(asHostWorktreeError(
        new WslWorktreeError("worktree restoration paths do not map to the same WSL execution host", "WORKTREE_HOST_UNSUPPORTED"),
        errorCtor,
      ));
    }
    if (!isWslHostHandle(mappedPath.host, request.path, request.repositoryRoot)) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(mappedPath.host);
      const restored = await bridge.restoreWorktree(
        agent,
        {
          path: mappedPath.remotePath,
          branch: request.branch,
          baseCommit: request.baseCommit,
          repositoryRoot: mappedRoot.remotePath,
          poolRelative: cfg.poolRelative,
          timeoutMs: cfg.timeoutMs,
          ...(onPhase === undefined ? {} : { onPhase }),
        },
        signal,
      );
      await ensureLocalWorktreePlaceholderDir(mappedRoot.localRoot, request.path);
      return { path: request.path, branchRecreated: restored.branchRecreated };
    });
  });

  install("continueInProject", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [agent, signal] = args as [
      { session?: unknown; runMaintenance?: (fn: (signal: AbortSignal) => Promise<void>) => Promise<void> },
      AbortSignal | undefined,
    ];
    const sessionStateFn = (worktrees as { sessionState?: (s: unknown) => { created?: RecordedWorktree | null } }).sessionState;
    const created = typeof sessionStateFn === "function" ? sessionStateFn.call(worktrees, agent?.session)?.created ?? null : null;
    if (created === null || created === undefined) return next.apply(this, args);
    let mappedRoot: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    try {
      mappedRoot = mapChecked(store, created.repositoryRoot);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (mappedRoot === undefined || !isWslHostHandle(mappedRoot.host, created.repositoryRoot, created.repositoryRoot)) {
      return next.apply(this, args);
    }
    return wrapError(errorCtor, async () => {
      const setDirectory = requireWorkingDirectorySet();
      const work = async (held: unknown, workSignal: AbortSignal): Promise<void> => {
        const effective = signal === undefined ? workSignal : AbortSignal.any([signal, workSignal]);
        await setDirectory(held, created.repositoryRoot, effective, { id: mappedRoot.host, cwd: mappedRoot.remotePath });
      };
      const maintain = (worktrees as { maintain?: (target: unknown, body: (held: unknown, s: AbortSignal) => Promise<void>) => Promise<void> }).maintain;
      if (typeof maintain === "function") {
        await maintain.call(worktrees, agent, work);
        return;
      }
      if (typeof agent.runMaintenance !== "function") {
        await work(agent, signal ?? new AbortController().signal);
        return;
      }
      try {
        await agent.runMaintenance((workSignal) => work(agent, workSignal));
      } catch (error) {
        throw new WslWorktreeError(
          `The Session is busy: ${error instanceof Error ? error.message : String(error)}`,
          "WORKTREE_SESSION_BUSY",
          { cause: error },
        );
      }
    });
  });

  install("refuseHostInWorktree", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [agent, path, _signal, host] = args as [
      { session?: unknown },
      string | null,
      AbortSignal | undefined,
      { id?: string; cwd?: string } | null | undefined,
    ];
    if (typeof host?.id === "string" && host.id.length > 0) {
      const current = workingDirectory.get?.(agent?.session);
      const candidate = path === null
        ? current
        : typeof current === "string" && !isAbsolute(path)
          ? resolve(current, path)
          : path;
      if (typeof candidate === "string" && candidate.length > 0 && isWslHostHandle(host.id, "", candidate)) {
        try {
          const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
          if (mapped !== undefined && mapped.host === host.id) return Promise.resolve();
        } catch {
          // Fall through to upstream refusal on unreadable markers.
        }
      }
    }
    return next.apply(this, args);
  });

  install("removeCheckout", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [request, signal, admit] = args as [RecordedWorktree, AbortSignal | undefined, () => boolean];
    let mappedPath: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    let mappedRoot: ReturnType<typeof mapRemoteWorkspaceLocalPathSync>;
    try {
      mappedPath = mapChecked(store, request.path);
      mappedRoot = mapChecked(store, request.repositoryRoot);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (mappedPath === undefined && mappedRoot === undefined) return next.apply(this, args);
    if (mappedPath === undefined || mappedRoot === undefined || mappedPath.host !== mappedRoot.host) {
      return Promise.reject(asHostWorktreeError(
        new WslWorktreeError("worktree removal paths do not map to the same WSL execution host", "WORKTREE_HOST_UNSUPPORTED"),
        errorCtor,
      ));
    }
    if (!isWslHostHandle(mappedPath.host, request.path, request.repositoryRoot)) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(mappedPath.host);
      const removed = await bridge.removeCleanWorktree(
        {
          path: mappedPath.remotePath,
          branch: request.branch,
          repositoryRoot: mappedRoot.remotePath,
          poolRelative: cfg.poolRelative,
          timeoutMs: cfg.timeoutMs,
        },
        signal,
        admit,
      );
      if (removed) {
        await cleanupEmptyLocalWorktreePlaceholderDir(mappedRoot.localRoot, request.path);
      }
      return removed;
    });
  });

  install("assertNewBranch", function (this: unknown, next: StackMethod, args: unknown[]) {
    const [session, name, signal] = args as [unknown, string, AbortSignal | undefined];
    let binding: LayerBWslWorktreeBinding | undefined;
    try {
      binding = resolveLayerBWslSession(session, store, workingDirectory, isWslHostHandle);
    } catch (error) {
      return Promise.reject(asHostWorktreeError(error, errorCtor));
    }
    if (binding === undefined) return next.apply(this, args);
    const cfg = readConfig(worktrees);
    return wrapError(errorCtor, async () => {
      const bridge = requireBridge(binding.handleId);
      await bridge.assertNewBranch(
        session,
        { handleId: binding.handleId, hostCwd: binding.hostCwd, workspaceRoot: binding.workspaceRoot },
        name,
        { timeoutMs: cfg.queryTimeoutMs },
        signal,
      );
    });
  });

  // Confirm execHosts is reachable lazily; unused here except for type alignment.
  void (serviceOf(ctx, "execHosts") as ExecHostRegistry | undefined);

  return () => {
    for (const dispose of disposers) dispose();
  };
}
