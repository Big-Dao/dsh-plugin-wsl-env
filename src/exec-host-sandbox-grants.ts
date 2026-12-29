/**
 * Peer-free sandbox grant injector for WSL `execHosts` runs.
 *
 * Upstream `remoteSandboxPolicy` strips `additionalWritableRoots` before
 * calling `execHosts`, because local host grants do not translate to remote
 * machines. For WSL execution hosts on the same machine, the configured
 * toolchain caches and linked-worktree shared `.git` directory DO live inside
 * that distro. This wrapper intercepts `execHosts.define()` and merges those
 * Linux-absolute roots into `callOptions.sandbox.additionalWritableRoots` for
 * `workspace-write` runs targeting WSL handles only.
 *
 * Built to `lib/exec-host-sandbox-grants.js`; edit THIS file and run
 * `pnpm run build`.
 *
 * @module dsh-plugin-wsl-env/exec-host-sandbox-grants
 */
import { installFacadeMethodStacked, type StackMethod } from "./facade-method-stack.js";
import { linuxPathContains, normalizeLinuxPath } from "./paths.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { configuredWritableRootsForDistro } from "./writable-roots.js";

/** Scratch mounts already granted by `bwrap` under `workspace-write`. */
const SCRATCH_AREA_ROOTS = ["/tmp", "/var/tmp", "/dev/shm"] as const;
const DEFAULT_WORKTREE_TTL_MS = 5_000;

interface CallSandboxOptions {
  readonly mode?: string;
  readonly workspaceRoot?: string;
  readonly additionalWritableRoots?: readonly string[];
  readonly [key: string]: unknown;
}

interface ExecHostCallOptions {
  readonly signal?: AbortSignal;
  readonly sandbox?: CallSandboxOptions;
  readonly [key: string]: unknown;
}

/** Injectable seams for installing WSL sandbox grants on `execHosts`. */
export interface ExecHostSandboxGrantsOptions {
  /** Resolve a handle to its WSL distro name; return undefined for non-WSL handles. */
  readonly resolveDistro?: (handle: string) => string | undefined;
  /** Resolve configured Linux-absolute `writableRoots` for a distro. */
  readonly resolveConfiguredRoots?: (distro: string, signal?: AbortSignal) => Promise<readonly string[]>;
  /** Resolve a linked worktree's shared `.git` directory (Linux-absolute). */
  readonly resolveWorktreeRoot?: (distro: string, workspaceRoot: string, signal?: AbortSignal) => Promise<string | undefined>;
  /** Ensure a registered non-`$HOME` workspace is bound into the outer daemon before running (#189). */
  readonly ensureOuterWorkspaceRoot?: (request: {
    readonly handle: string;
    readonly distro: string;
    readonly workspaceRoot: string;
    readonly inFlightRuns: number;
    readonly signal?: AbortSignal | undefined;
  }) => Promise<void>;
  /** Cache TTL for linked-worktree discovery per `(distro, workspaceRoot)`. */
  readonly worktreeTtlMs?: number;
  /** Clock seam for tests. */
  readonly now?: () => number;
  /** Optional logger for transient advisory probe failures. */
  readonly logger?: { warn?: (message: string) => unknown };
}

function defaultResolveDistro(handle: string): string | undefined {
  const inferred = distroFromWslHandle(handle);
  return inferred.length > 0 ? inferred : undefined;
}

function isUsableExtraRoot(candidate: string, normalizedWorkspace: string): boolean {
  if (!candidate.startsWith("/")) return false;
  const normalized = normalizeLinuxPath(candidate);
  if (normalized === "/") return false;
  if (SCRATCH_AREA_ROOTS.some((scratch) => linuxPathContains(normalized, scratch))) return false;
  if (linuxPathContains(normalized, normalizedWorkspace)) return false;
  return true;
}

/**
 * Wrap `execHosts.define` so every returned runner merges WSL configured
 * `writableRoots` and linked-worktree shared `.git` dirs into
 * `callOptions.sandbox.additionalWritableRoots` on `workspace-write` runs.
 * Non-WSL handles, `read-only`, and `danger-full-access` pass through untouched.
 *
 * @param execHosts - the `ctx.execHosts` registry instance.
 * @param options - distro, configured-roots, and worktree-resolution seams.
 * @returns disposer restoring the wrapper stack, or undefined if `define` is unavailable.
 */
export function installExecHostSandboxGrants(
  execHosts: object,
  options: ExecHostSandboxGrantsOptions = {},
): (() => void) | undefined {
  const resolveDistro = options.resolveDistro ?? defaultResolveDistro;
  const resolveConfiguredRoots = options.resolveConfiguredRoots ?? configuredWritableRootsForDistro;
  const resolveWorktreeRoot = options.resolveWorktreeRoot;
  const ensureOuterWorkspaceRoot = options.ensureOuterWorkspaceRoot;
  const worktreeTtlMs = options.worktreeTtlMs ?? DEFAULT_WORKTREE_TTL_MS;
  const now = options.now ?? Date.now;
  const worktreeCache = new Map<string, { at: number; root: string | undefined }>();
  const inFlightByHandle = new Map<string, number>();

  const lookupWorktree = async (
    distro: string,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> => {
    if (resolveWorktreeRoot === undefined) return undefined;
    const key = `${distro.toLowerCase()}\0${workspaceRoot}`;
    const cached = worktreeCache.get(key);
    const ts = now();
    if (cached !== undefined && ts - cached.at < worktreeTtlMs) return cached.root;
    let found: string | undefined;
    try {
      const value = await resolveWorktreeRoot(distro, workspaceRoot, signal);
      found = typeof value === "string" && value.startsWith("/") ? value : undefined;
    } catch (error) {
      // Advisory only: a failed worktree probe must not block command execution.
      worktreeCache.delete(key);
      const detail = error instanceof Error ? error.message : String(error);
      options.logger?.warn?.(`WSL sandbox worktree grant probe failed for ${distro} ${workspaceRoot}: ${detail}`);
      return undefined;
    }
    worktreeCache.set(key, { at: ts, root: found });
    return found;
  };

  return installFacadeMethodStacked(
    execHosts,
    "define",
    function (this: unknown, next: StackMethod, args: unknown[]) {
      const runner = next.call(this, ...args);
      if (typeof runner !== "function") return runner;
      return async function (this: unknown, handle: unknown, fnArgs: unknown, callOptions?: ExecHostCallOptions) {
        const sandbox = callOptions?.sandbox;
        const workspaceRoot = sandbox?.workspaceRoot;
        const handleText = String(handle ?? "");
        const distro = resolveDistro(handleText);
        if (distro === undefined || distro.length === 0) {
          return (runner as StackMethod).call(this, handle, fnArgs, callOptions);
        }
        const key = handleText.toLowerCase();
        const signal = callOptions?.signal;
        if (ensureOuterWorkspaceRoot !== undefined
          && (sandbox?.mode === "workspace-write" || sandbox?.mode === "danger-full-access")
          && typeof workspaceRoot === "string"
          && workspaceRoot.startsWith("/")) {
          const inFlightRuns = inFlightByHandle.get(key) ?? 0;
          try {
            await ensureOuterWorkspaceRoot({
              handle: handleText,
              distro,
              workspaceRoot: normalizeLinuxPath(workspaceRoot),
              inFlightRuns,
              signal,
            });
          } catch (error) {
            if (signal?.aborted === true) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            options.logger?.warn?.(`WSL outer workspace-root check failed for ${distro}: ${detail}`);
          }
        }
        const runWithCounter = async (nextCallOptions: ExecHostCallOptions | undefined): Promise<unknown> => {
          inFlightByHandle.set(key, (inFlightByHandle.get(key) ?? 0) + 1);
          try {
            return await (runner as StackMethod).call(this, handle, fnArgs, nextCallOptions);
          } finally {
            const left = (inFlightByHandle.get(key) ?? 1) - 1;
            if (left <= 0) inFlightByHandle.delete(key);
            else inFlightByHandle.set(key, left);
          }
        };
        if (sandbox?.mode !== "workspace-write" || typeof workspaceRoot !== "string" || !workspaceRoot.startsWith("/")) {
          return runWithCounter(callOptions);
        }
        const normalizedWorkspace = normalizeLinuxPath(workspaceRoot);
        const existing = Array.isArray(sandbox.additionalWritableRoots)
          ? sandbox.additionalWritableRoots.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
          : [];
        const seen = new Set(existing.map((entry) => entry.startsWith("/") ? normalizeLinuxPath(entry) : entry));
        const merged = [...existing];
        const add = (raw: string | undefined): void => {
          if (typeof raw !== "string" || !isUsableExtraRoot(raw, normalizedWorkspace)) return;
          const norm = normalizeLinuxPath(raw);
          if (seen.has(norm)) return;
          seen.add(norm);
          merged.push(raw);
        };
        try {
          for (const root of await resolveConfiguredRoots(distro, signal)) add(root);
        } catch (error) {
          // Advisory merge: ignore transient root-resolution errors.
          const detail = error instanceof Error ? error.message : String(error);
          options.logger?.warn?.(`WSL sandbox configured-root probe failed for ${distro}: ${detail}`);
        }
        add(await lookupWorktree(distro, normalizedWorkspace, signal));
        if (merged.length === existing.length) {
          return runWithCounter(callOptions);
        }
        return runWithCounter({
          ...callOptions,
          sandbox: {
            ...sandbox,
            additionalWritableRoots: merged,
          },
        });
      };
    },
    () => {},
  );
}
