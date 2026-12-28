/**
 * WSL execution-host bridge for the upstream `enter_worktree` / `exit_worktree`
 * tools.
 *
 * The upstream `WorktreeService` treats a worktree as a directory of the local
 * machine and refuses whenever the Session's tool calls run on an execution
 * host. This bridge implements the equivalent workflow for a Layer B WSL
 * Session without forking the upstream service:
 *
 * - Git runs inside the distro through `ctx.execHosts.define` and the
 *   official daemon (`env.exec`), under the Session's sandbox policy.
 * - The worktree pool stays inside the Session's original remote workspace
 *   root (`<workspaceRoot>/.agents/worktrees`), so the placeholder mapping,
 *   remote workspace files and sandbox writable roots keep working.
 * - Entering or exiting switches only the Session's execution-host cwd via
 *   `execHostPolicy.setCurrentHost`, leaving the local placeholder untouched.
 *   Exit derives the source checkout from the pool path, so reload/resume
 *   keeps working without a new session record.
 * - Anything outside the WSL execution-host path (local, Layer A, SSH/other
 *   hosts) is either left to the original upstream tool or refused; it never
 *   silently runs Git on the Windows host.
 *
 * @module dsh-plugin-wsl-env/wsl-worktree
 */

import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry, ExecHostRunner } from "@deepseek-ai/dsh-exec-host";
import { linuxPathContains } from "./paths.js";

/** Tool names bridged on WSL execution hosts. */
export const WSL_WORKTREE_TOOLS: ReadonlySet<string> = new Set([
  "enter_worktree",
  "exit_worktree",
]);

/** Relative pool inside the source repository, matching the upstream default. */
export const WORKTREE_POOL_RELATIVE = ".agents/worktrees";

/** Worktree error code shape matching upstream `WorktreeError` codes plus bridge-specific ones. */
export class WslWorktreeError extends Error {
  readonly code: string;

  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorktreeError";
    this.code = code;
  }
}

/** Host binding slice this bridge needs from the Session's working directory. */
export interface WslWorktreeBinding {
  readonly handleId: string;
  readonly hostCwd: string;
  readonly workspaceRoot: string;
}

/** Minimal service lookup used by the bridge (root Cordis context). */
export interface WorktreeBridgeContext {
  get?: (name: string) => unknown;
}

/** Options for {@link WslWorktreeBridge}. */
export interface WslWorktreeBridgeOptions {
  readonly ctx: WorktreeBridgeContext;
  readonly execHosts: Pick<ExecHostRegistry, "define" | "handle">;
  readonly handleId: string;
  /** Per-Git-command deadline; defaults to 60s. */
  readonly timeoutMs?: number;
}

/** Worktree blocker codes mirrored from upstream `SessionWorktreeBlocker`. */
export type WslWorktreeBlocker = "outside-writable-root" | "read-only";

/** Source checkout facts mirrored from upstream `WorktreeSource`. */
export interface WslWorktreeSource {
  readonly branch: string | null;
  readonly commit: string | null;
  readonly blocker: WslWorktreeBlocker | null;
}

/** One base branch entry mirrored from upstream `WorktreeBaseBranch`. */
export interface WslWorktreeBaseBranch {
  readonly ref: string;
  readonly name: string;
}

/** One remote default branch entry mirrored from upstream `WorktreeRemoteDefault`. */
export interface WslWorktreeRemoteDefault extends WslWorktreeBaseBranch {
  readonly remote: string;
}

/** One remote branch group mirrored from upstream `WorktreeRemoteBranches`. */
export interface WslWorktreeRemoteBranches {
  readonly name: string;
  readonly repository: string | null;
  readonly branches: readonly WslWorktreeBaseBranch[];
}

/** Base branch listing mirrored from upstream `WorktreeBases`. */
export interface WslWorktreeBases {
  readonly current: WslWorktreeBaseBranch | null;
  readonly defaults: readonly WslWorktreeRemoteDefault[];
  readonly local: readonly WslWorktreeBaseBranch[];
  readonly remotes: readonly WslWorktreeRemoteBranches[];
}

/** Options for {@link WslWorktreeBridge.inspectSource}. */
export interface InspectSourceOptions {
  readonly timeoutMs?: number;
  readonly isCommonDirWritable?: (
    commonDir: string,
    additionalWritableRoots: readonly string[] | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<boolean>;
}

/** Options for {@link WslWorktreeBridge.listBaseBranches}. */
export interface ListBaseBranchesOptions {
  readonly timeoutMs?: number;
  readonly maxBaseBranches?: number;
}

/** Options for {@link WslWorktreeBridge.createWorktreeCheckout}. */
export interface WslCreateWorktreeInput {
  readonly name?: string;
  readonly from?: string;
  readonly fetch?: boolean;
  readonly namePrefix?: string;
  readonly poolRelative?: string;
  readonly onPhase?: (phase: "fetch" | "prepare" | "checkout") => void;
  readonly timeoutMs?: number;
  readonly switchDirectory?: (targetRemotePath: string, signal: AbortSignal | undefined, repositoryRoot?: string) => Promise<void>;
}

/** Options for entering or exiting a worktree. */
export interface WslEnterExitOptions {
  readonly poolRelative?: string;
  readonly timeoutMs?: number;
  readonly switchDirectory?: (targetRemotePath: string, signal: AbortSignal | undefined, repositoryRoot?: string) => Promise<void>;
}

/** Target descriptor for {@link WslWorktreeBridge.checkMissingWorktree}. */
export interface WslMissingTarget {
  readonly workspaceRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly restoring: boolean;
  readonly timeoutMs?: number;
}

/** Target descriptor for {@link WslWorktreeBridge.restoreWorktree}. */
export interface WslRestoreTarget {
  readonly path: string;
  readonly branch: string;
  readonly baseCommit: string;
  readonly repositoryRoot: string;
  readonly poolRelative?: string;
  readonly onPhase?: (phase: "prepare" | "checkout") => void;
  readonly timeoutMs?: number;
}

/** Target descriptor for {@link WslWorktreeBridge.removeCleanWorktree}. */
export interface WslRemoveTarget {
  readonly path: string;
  readonly branch: string;
  readonly repositoryRoot: string;
  readonly poolRelative?: string;
  readonly timeoutMs?: number;
}

/** Request accepted by {@link WslWorktreeBridge.enterWorktree}. */
export interface EnterWorktreeInput {
  readonly name?: string;
  readonly from?: string;
}

/** Result shape mirrored from upstream tool-worktree. */
export interface EnteredWorktreeResult {
  readonly path: string;
  readonly branch?: string;
  readonly baseCommit?: string;
  readonly repositoryRoot: string;
  readonly created: boolean;
}

/** Result shape mirrored from the upstream `exit_worktree` schema (no `created` field). */
export interface ExitedWorktreeResult {
  readonly path: string;
  readonly branch?: string;
  readonly baseCommit?: string;
  readonly repositoryRoot: string;
}

/** Sandbox mode values accepted from the Session policy. */
type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

const GIT_RESULT_SCHEMA = zod.object({
  exitCode: zod.number().nullable(),
  signal: zod.string().nullable(),
  stdout: zod.string(),
  stderr: zod.string(),
  stdoutTruncated: zod.boolean(),
  stderrTruncated: zod.boolean(),
});

const FILE_RESULT_SCHEMA = zod.object({
  ok: zod.boolean(),
  code: zod.string().optional(),
  type: zod.string().optional(),
  path: zod.string().optional(),
});

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BASE_BRANCHES = 50;
const MAX_STDERR_IN_MESSAGE = 600;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
const LOCAL_REFS = "refs/heads/";
const TRACKING_REFS = "refs/remotes/";
const HELPER_PREFIX = /^[A-Za-z0-9][A-Za-z0-9+.-]*::/u;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;
const URL_PATH = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*\/(?<path>.+)$/u;
const HTTP_QUERY = /[?#].*$/u;
const SCP_PATH = /^(?![A-Za-z]:[\\/])(?:[^/:]*@)?(?:\[[^\]/]*\]|[^/:[\]]+):(?<path>.*)$/u;
const FULL_COMMIT_OID = /^(?:[a-f\d]{40}|[a-f\d]{64})$/iu;

/** Whether a value is a safe relative path without traversal, backslashes, colons, or NUL. */
export function isRelativeWorktreePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes("\\") || value.includes(":") || value.includes("\0")) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

/** Whether a value is a safe relative worktree name/branch inside the pool. */
export function isRelativeWorktreeName(value: unknown): value is string {
  return isRelativeWorktreePath(value) && !value.startsWith("-");
}

/**
 * Generate a branch/checkout name like upstream `generatedWorktreeName`:
 * `prefix`, the first eight hexadecimal digits of the first UUID in the Session
 * id, a hyphen, and four random hexadecimal digits.
 */
export function generatedWorktreeName(sessionId: unknown, prefix = "dsh-"): string {
  const id = typeof sessionId === "string" ? sessionId : "";
  const uuid = UUID.exec(id)?.[0];
  return uuid === undefined
    ? `${prefix}${randomBytes(4).toString("hex")}`
    : `${prefix}${uuid.slice(0, 8).toLowerCase()}-${randomBytes(2).toString("hex")}`;
}

/** The name a network address's path gives a repository, without leading slashes or `.git`. */
function repositoryPathName(path: string): string | null {
  const name = path.replace(/^\/+/u, "").replace(/\.git\/?$/u, "");
  return name === "" ? null : name;
}

/**
 * Name the repository a remote address points at, mirrored from upstream
 * `checkout.ts`'s `remoteRepository`.
 */
export function remoteRepository(url: string | undefined): string | null {
  if (url === undefined) return null;
  let address = url;
  while (HELPER_PREFIX.test(address)) address = address.replace(HELPER_PREFIX, "");
  if (URL_SCHEME.test(address)) {
    const located = /^https?:/iu.test(address) ? address.replace(HTTP_QUERY, "") : address;
    const path = URL_PATH.exec(located)?.groups?.path;
    return path === undefined ? null : repositoryPathName(path);
  }
  if (address !== url) return null;
  const path = SCP_PATH.exec(address)?.groups?.path;
  return path === undefined ? url : repositoryPathName(path);
}

/** First line of command output, or null when empty. */
function firstLine(output: string): string | null {
  const [line = ""] = output.split(/\r?\n/u);
  return line.length === 0 ? null : line;
}

/** Configured remote entry read from `git remote -v`. */
interface RemoteEntry {
  readonly name: string;
  readonly repository: string | null;
}

/** Parse configured remotes from `git remote -v`, keeping first-listed order. */
function readRemotes(listing: string): RemoteEntry[] {
  const found = new Map<string, { fetch: string[]; push: string[] }>();
  for (const line of listing.split(/\r?\n/u)) {
    const groups = /^(?<name>\S+)\t(?<url>.+) \((?<direction>fetch|push)\)$/u.exec(line)?.groups;
    const name = groups?.name;
    const url = groups?.url;
    const direction = groups?.direction;
    if (name === undefined || url === undefined) continue;
    const urls = found.get(name) ?? { fetch: [], push: [] };
    found.set(name, urls);
    if (direction === "fetch") urls.fetch.push(url);
    else urls.push.push(url);
  }
  return [...found].map(([name, urls]) => ({ name, repository: remoteRepository([...urls.fetch, ...urls.push][0]) }));
}

/** The remote owning a remote-tracking branch name, choosing the longest matching prefix. */
function owningRemote(name: string, remotes: readonly RemoteEntry[]): RemoteEntry | undefined {
  let owner: RemoteEntry | undefined;
  for (const remote of remotes) {
    if (name.startsWith(`${remote.name}/`) && (owner === undefined || remote.name.length > owner.name.length)) owner = remote;
  }
  return owner;
}

/**
 * Select the branches a new worktree can start from out of `git for-each-ref`
 * output, mirrored from upstream `checkout.ts`'s `parseWorktreeBases`.
 */
export function parseWorktreeBases(
  output: string,
  current: string | null,
  remotes: readonly RemoteEntry[],
  query: string,
  limit: number,
): WslWorktreeBases {
  const needle = query.trim().toLowerCase();
  const matches = (name: string): boolean => name.toLowerCase().includes(needle);
  const listed: string[] = [];
  const remoteHeads = new Map<string, string>();
  for (const line of output.split(/\r?\n/u)) {
    const [ref = "", symref = ""] = line.split("\0");
    if (ref.length === 0) continue;
    if (symref.length === 0) {
      listed.push(ref);
      continue;
    }
    const name = ref.startsWith(TRACKING_REFS) ? ref.slice(TRACKING_REFS.length) : "";
    const owner = owningRemote(name, remotes);
    if (owner !== undefined && name === `${owner.name}/HEAD`) remoteHeads.set(owner.name, symref);
  }
  const present = new Set(listed);
  const defaultRefs = new Set<string>();
  const defaults: WslWorktreeRemoteDefault[] = [];
  for (const remote of remotes) {
    const target = remoteHeads.get(remote.name);
    if (target === undefined || !present.has(target) || !target.startsWith(`${TRACKING_REFS}${remote.name}/`)) continue;
    defaultRefs.add(target);
    const name = target.slice(TRACKING_REFS.length);
    if (matches(name)) defaults.push({ ref: target, name, remote: remote.name });
  }
  const local: WslWorktreeBaseBranch[] = [];
  const groups = remotes.map((remote) => ({ remote, branches: [] as WslWorktreeBaseBranch[] }));
  for (const ref of listed) {
    if (ref.startsWith(LOCAL_REFS)) {
      const name = ref.slice(LOCAL_REFS.length);
      if (name !== current && local.length < limit && matches(name)) local.push({ ref, name });
      continue;
    }
    if (!ref.startsWith(TRACKING_REFS) || defaultRefs.has(ref)) continue;
    const name = ref.slice(TRACKING_REFS.length);
    const owner = owningRemote(name, remotes);
    const group = groups.find((candidate) => candidate.remote === owner);
    if (group !== undefined && group.branches.length < limit && matches(name)) group.branches.push({ ref, name });
  }
  const currentRef = `${LOCAL_REFS}${current ?? ""}`;
  return {
    current: current !== null && present.has(currentRef) && matches(current) ? { ref: currentRef, name: current } : null,
    defaults,
    local,
    remotes: groups
      .filter((group) => group.branches.length > 0)
      .map(({ remote, branches }) => ({ name: remote.name, repository: remote.repository, branches })),
  };
}

/** Parse NUL-delimited `git worktree list --porcelain -z` output. */
export function parseWorktreeList(output: string): Array<{ path: string; fields: string[] }> {
  const entries: Array<{ path: string; fields: string[] }> = [];
  let current: { path: string; fields: string[] } | undefined;
  for (const field of output.split("\0")) {
    if (field.startsWith("worktree ")) {
      current = { path: field.slice("worktree ".length), fields: [field] };
      entries.push(current);
    } else if (field.length > 0 && current !== undefined) {
      current.fields.push(field);
    }
  }
  return entries;
}

/** Host-side WSL worktree service bound to one execution-host handle. */
export class WslWorktreeBridge {
  private readonly ctx: WorktreeBridgeContext;
  private readonly handle: ExecHostHandle;
  private readonly handleName: string;
  private readonly timeoutMs: number;
  private readonly gitRun: ExecHostRunner<
    { args: string[]; cwd: string; overrides: Array<{ key: string; value: string }> },
    { exitCode: number | null; signal: string | null; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean }
  >;
  private readonly fileRun: ExecHostRunner<
    { op: "lstat" | "realpath" | "prepare"; path?: string; poolPath?: string; destination?: string },
    { ok: boolean; code?: string; type?: string; path?: string }
  >;

  constructor(options: WslWorktreeBridgeOptions) {
    this.ctx = options.ctx;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.handleName = options.handleId;
    this.handle = options.execHosts.handle(options.handleId);
    this.gitRun = options.execHosts.define(async ({ args, cwd, overrides }, env) => {
      const unset = [
        "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT",
        "GIT_CEILING_DIRECTORIES", "GIT_PREFIX", "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE",
        "GIT_REPLACE_REF_BASE", "GIT_ATTR_SOURCE",
      ];
      const prefix = ["env"];
      for (const key of unset) prefix.push("-u", key);
      prefix.push("GIT_TERMINAL_PROMPT=0", "GIT_NO_LAZY_FETCH=1", "GIT_OPTIONAL_LOCKS=0");
      for (const pair of overrides) prefix.push(`${pair.key}=${pair.value}`);
      const argv = [
        ...prefix,
        "git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
        ...args,
      ];
      const result = await env.exec(argv, { cwd });
      return {
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
      };
    }, { result: GIT_RESULT_SCHEMA });
    this.fileRun = options.execHosts.define(async ({ op, path, poolPath, destination }, env) => {
      const fs = env.fs;
      const nodePath = env.path;
      if (op === "lstat") {
        if (path === undefined) return { ok: false, code: "FS_IO_ERROR" };
        try {
          const info = await fs.lstat(path);
          return {
            ok: true,
            path,
            type: info.isDirectory() ? "directory" : info.isFile() ? "file" : info.isSymbolicLink() ? "symlink" : "other",
          };
        } catch (error) {
          const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "FS_IO_ERROR";
          return { ok: false, code };
        }
      }
      if (op === "realpath") {
        if (path === undefined) return { ok: false, code: "FS_IO_ERROR" };
        try {
          return { ok: true, path: await fs.realpath(path) };
        } catch (error) {
          const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "FS_IO_ERROR";
          return { ok: false, code };
        }
      }
      if (op === "prepare") {
        if (poolPath === undefined || destination === undefined) return { ok: false, code: "FS_IO_ERROR" };
        try {
          await fs.mkdir(nodePath.dirname(poolPath), { recursive: true });
          let createdPool = false;
          try {
            await fs.mkdir(poolPath);
            createdPool = true;
          } catch (error) {
            if ((error as { code?: unknown })?.code !== "EEXIST") throw error;
            const info = await fs.stat(poolPath);
            if (!info.isDirectory()) return { ok: false, code: "ENOTDIR" };
          }
          if (createdPool) await fs.writeFile(nodePath.join(poolPath, ".gitignore"), "*\n", { flag: "wx" });
          await fs.mkdir(nodePath.dirname(destination), { recursive: true });
          await fs.mkdir(destination);
          return { ok: true, path: destination };
        } catch (error) {
          const code = error !== null && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "FS_IO_ERROR";
          return { ok: false, code };
        }
      }
      return { ok: false, code: "FS_IO_ERROR" };
    }, { result: FILE_RESULT_SCHEMA });
  }

  private serviceOf(name: string): unknown {
    const lookup = this.ctx.get;
    if (typeof lookup !== "function") return undefined;
    try {
      return lookup.call(this.ctx, name);
    } catch {
      return undefined;
    }
  }

  private resolvePolicyForSession(session: unknown): { mode: SandboxMode; additionalWritableRoots?: readonly string[] } {
    const policyService = this.serviceOf("sandboxPolicy") as {
      resolve?: (input: { session?: unknown }) => { mode?: unknown; additionalWritableRoots?: unknown } | undefined;
    } | undefined;
    if (policyService === undefined || policyService === null || typeof policyService.resolve !== "function") {
      throw new WslWorktreeError(
        "worktree bridge cannot resolve this Session's sandbox policy; refusing to run git without a confinement mode",
        "WORKTREE_SANDBOX_UNAVAILABLE",
      );
    }
    let resolved: { mode?: unknown; additionalWritableRoots?: unknown } | undefined;
    try {
      resolved = policyService.resolve({ session });
    } catch (error) {
      throw new WslWorktreeError(
        `worktree bridge cannot resolve this Session's sandbox policy: ${error instanceof Error ? error.message : String(error)}`,
        "WORKTREE_SANDBOX_UNAVAILABLE",
        { cause: error },
      );
    }
    const mode = resolved?.mode;
    if (mode !== "read-only" && mode !== "workspace-write" && mode !== "danger-full-access") {
      throw new WslWorktreeError(
        `worktree bridge received an unsupported sandbox mode: ${String(mode)}`,
        "WORKTREE_SANDBOX_UNAVAILABLE",
      );
    }
    const additionalWritableRoots = Array.isArray(resolved?.additionalWritableRoots)
      ? resolved.additionalWritableRoots.filter((entry): entry is string => typeof entry === "string")
      : undefined;
    return {
      mode,
      ...(additionalWritableRoots === undefined ? {} : { additionalWritableRoots }),
    };
  }

  private resolvePolicyMode(agent: unknown): SandboxMode {
    return this.resolvePolicyForSession((agent as { session?: unknown } | undefined)?.session).mode;
  }

  private async runGit(
    args: readonly string[],
    cwd: string,
    mode: SandboxMode,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    allowedExitCodes: readonly number[] = [0],
    overrides: ReadonlyArray<{ key: string; value: string }> = [],
    timeoutMs: number = this.timeoutMs,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const effectiveSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    let result: { exitCode: number | null; signal: string | null; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean };
    try {
      result = await this.gitRun(this.handle, { args: [...args], cwd, overrides: [...overrides] }, {
        signal: effectiveSignal,
        sandbox: { mode, workspaceRoot },
      });
    } catch (error) {
      if (signal?.aborted === true) {
        throw signal.reason instanceof Error ? signal.reason : new WorktreeErrorLikeAbort(signal.reason);
      }
      if (timeout.aborted) {
        throw new WslWorktreeError(`worktree git command timed out after ${timeoutMs}ms`, "WORKTREE_TIMEOUT", { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WslWorktreeError(`worktree git command failed to run: ${message}`, "WORKTREE_COMMAND_FAILED", { cause: error });
    }
    if (result.stdoutTruncated || result.stderrTruncated) {
      throw new WslWorktreeError("worktree git command output exceeds the daemon output limit", "WORKTREE_OUTPUT_TOO_LARGE");
    }
    const exitCode = result.exitCode;
    if (exitCode === null || !allowedExitCodes.includes(exitCode)) {
      const detail = result.stderr.trim().slice(-MAX_STDERR_IN_MESSAGE);
      throw new WslWorktreeError(
        `worktree git ${JSON.stringify(args[0] ?? "")} failed${exitCode === null ? " by signal" : ` with exit code ${exitCode}`}${detail.length > 0 ? `: ${detail}` : ""}`,
        "WORKTREE_COMMAND_FAILED",
      );
    }
    return { stdout: result.stdout, stderr: result.stderr, exitCode };
  }

  private async runFile(
    args: { op: "lstat" | "realpath" | "prepare"; path?: string; poolPath?: string; destination?: string },
    mode: SandboxMode,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    timeoutMs: number = this.timeoutMs,
  ): Promise<{ ok: boolean; code?: string; type?: string; path?: string }> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const effectiveSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      return await this.fileRun(this.handle, args, {
        signal: effectiveSignal,
        sandbox: { mode, workspaceRoot },
      });
    } catch (error) {
      if (signal?.aborted === true) {
        throw signal.reason instanceof Error ? signal.reason : new WorktreeErrorLikeAbort(signal.reason);
      }
      if (timeout.aborted) {
        throw new WslWorktreeError(`worktree file operation timed out after ${timeoutMs}ms`, "WORKTREE_TIMEOUT", { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WslWorktreeError(`worktree file operation failed: ${message}`, "WORKTREE_COMMAND_FAILED", { cause: error });
    }
  }

  private async setHostCwd(agent: unknown, target: string, signal: AbortSignal | undefined): Promise<void> {
    const policy = this.serviceOf("execHostPolicy") as {
      setCurrentHost?: (agent: unknown, target: { kind: "exec-host"; id: string; cwd: string }, signal?: AbortSignal) => Promise<unknown>;
    } | undefined;
    if (policy !== undefined && policy !== null && typeof policy.setCurrentHost === "function") {
      await policy.setCurrentHost(agent, { kind: "exec-host", id: this.handleName, cwd: target }, signal);
      return;
    }
    throw new WslWorktreeError(
      "worktree bridge cannot switch the Session's execution-host directory: execHostPolicy.setCurrentHost is unavailable",
      "WORKTREE_UNAVAILABLE",
    );
  }

  private async canonicalizeRemotePath(
    path: string,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ): Promise<string> {
    const resolved = await this.runFile({ op: "realpath", path }, "read-only", workspaceRoot, signal, timeoutMs);
    return resolved.ok && resolved.path !== undefined ? posix.normalize(resolved.path) : posix.normalize(path);
  }

  private async repositoryRootOf(
    cwd: string,
    mode: SandboxMode,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<string> {
    const toplevel = await this.runGit(["rev-parse", "--show-toplevel"], cwd, mode, workspaceRoot, signal, [0], [], timeoutMs);
    const repositoryRoot = posix.normalize(toplevel.stdout.trim());
    if (!posix.isAbsolute(repositoryRoot)) {
      throw new WslWorktreeError("worktree git returned a non-absolute repository root", "WORKTREE_NOT_A_CHECKOUT");
    }
    return repositoryRoot;
  }

  private async poolRegistration(
    repositoryRoot: string,
    pool: string,
    candidate: string,
    workspaceRoot: string,
    mode: SandboxMode,
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<string[] | undefined> {
    const poolReal = await this.runFile({ op: "realpath", path: pool }, "read-only", workspaceRoot, signal, timeoutMs);
    if (!poolReal.ok || poolReal.path === undefined) return undefined;
    const target = await this.runFile({ op: "realpath", path: candidate }, "read-only", workspaceRoot, signal, timeoutMs);
    if (!target.ok || target.path === undefined) return undefined;
    if (!linuxPathContains(target.path, poolReal.path)) return undefined;
    const listing = await this.runGit(["worktree", "list", "--porcelain", "-z"], repositoryRoot, mode, workspaceRoot, signal, [0], [], timeoutMs);
    for (const entry of parseWorktreeList(listing.stdout)) {
      if (posix.normalize(entry.path) === posix.normalize(target.path)) return entry.fields;
    }
    return undefined;
  }

  private async filterOverrides(
    target: string,
    workspaceRoot: string,
    mode: SandboxMode,
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<Array<{ key: string; value: string }>> {
    const configured = await this.runGit(
      ["config", "--null", "--name-only", "--get-regexp", "^filter\\."],
      target, mode, workspaceRoot, signal, [0, 1], [], timeoutMs,
    );
    const drivers = new Set<string>();
    for (const key of configured.stdout.split("\0")) {
      const separator = key.lastIndexOf(".");
      if (separator > "filter.".length && ["clean", "smudge", "process", "required"].includes(key.slice(separator + 1))) {
        drivers.add(key.slice("filter.".length, separator));
      }
    }
    const overrides: Array<{ key: string; value: string }> = [
      { key: "GIT_CONFIG_COUNT", value: String(drivers.size * 4) },
    ];
    let index = 0;
    for (const driver of drivers) {
      for (const attribute of ["clean", "smudge", "process", "required"]) {
        overrides.push({ key: `GIT_CONFIG_KEY_${index}`, value: `filter.${driver}.${attribute}` });
        overrides.push({ key: `GIT_CONFIG_VALUE_${index}`, value: attribute === "required" ? "false" : "" });
        index += 1;
      }
    }
    return overrides;
  }

  /**
   * Inspect the checkout at `binding.hostCwd` inside the distro and decide
   * whether the Session's sandbox permits creating a new worktree there.
   */
  async inspectSource(
    session: unknown,
    binding: WslWorktreeBinding,
    options: InspectSourceOptions = {},
    signal?: AbortSignal,
  ): Promise<WslWorktreeSource | undefined> {
    signal?.throwIfAborted();
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const policy = this.resolvePolicyForSession(session);
    const timeoutMs = options.timeoutMs;
    const top = await this.runGit(["rev-parse", "--show-toplevel"], hostCwd, policy.mode, workspaceRoot, signal, [0, 128], [], timeoutMs);
    const printed = top.exitCode === 0 ? firstLine(top.stdout) : null;
    if (printed === null) return undefined;
    const root = await this.canonicalizeRemotePath(printed, workspaceRoot, signal, timeoutMs);
    const common = await this.runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], hostCwd, policy.mode, workspaceRoot, signal, [0], [], timeoutMs);
    const commonPrinted = common.stdout.replace(/\r?\n$/u, "");
    const commonDir = await this.canonicalizeRemotePath(commonPrinted, workspaceRoot, signal, timeoutMs);
    const head = await this.runGit(["symbolic-ref", "--quiet", "HEAD"], hostCwd, policy.mode, workspaceRoot, signal, [0, 1], [], timeoutMs);
    const ref = head.exitCode === 0 ? firstLine(head.stdout) : null;
    const short = await this.runGit(["rev-parse", "--short", "HEAD"], hostCwd, policy.mode, workspaceRoot, signal, [0, 128], [], timeoutMs);
    let blocker: WslWorktreeBlocker | null = null;
    if (policy.mode === "read-only") {
      blocker = "read-only";
    } else if (policy.mode === "workspace-write") {
      const workspaceReal = await this.canonicalizeRemotePath(hostCwd, workspaceRoot, signal, timeoutMs);
      const rootAllowed = linuxPathContains(root, workspaceReal);
      const commonAllowed = linuxPathContains(commonDir, workspaceReal)
        || (options.isCommonDirWritable !== undefined && await options.isCommonDirWritable(commonDir, policy.additionalWritableRoots, signal));
      blocker = rootAllowed && commonAllowed ? null : "outside-writable-root";
    }
    return {
      branch: ref?.startsWith(LOCAL_REFS) === true ? ref.slice(LOCAL_REFS.length) : null,
      commit: short.exitCode === 0 ? firstLine(short.stdout) : null,
      blocker,
    };
  }

  /**
   * List base branches for a new worktree in the checkout containing `binding.hostCwd`.
   */
  async listBaseBranches(
    session: unknown,
    binding: WslWorktreeBinding,
    query: string,
    options: ListBaseBranchesOptions = {},
    signal?: AbortSignal,
  ): Promise<WslWorktreeBases> {
    signal?.throwIfAborted();
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const policy = this.resolvePolicyForSession(session);
    const timeoutMs = options.timeoutMs;
    const top = await this.runGit(["rev-parse", "--show-toplevel"], hostCwd, policy.mode, workspaceRoot, signal, [0, 128], [], timeoutMs);
    const printed = top.exitCode === 0 ? firstLine(top.stdout) : null;
    if (printed === null) {
      throw new WslWorktreeError("The Session's directory is not inside a Git checkout", "WORKTREE_NOT_A_CHECKOUT");
    }
    const root = await this.canonicalizeRemotePath(printed, workspaceRoot, signal, timeoutMs);
    const head = await this.runGit(["symbolic-ref", "--quiet", "HEAD"], hostCwd, policy.mode, workspaceRoot, signal, [0, 1], [], timeoutMs);
    const ref = head.exitCode === 0 ? firstLine(head.stdout) : null;
    const current = ref?.startsWith(LOCAL_REFS) === true ? ref.slice(LOCAL_REFS.length) : null;
    const upstream = await this.runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], root, policy.mode, workspaceRoot, signal, [0, 128], [], timeoutMs);
    const remoteList = await this.runGit(["remote", "-v"], root, policy.mode, workspaceRoot, signal, [0], [], timeoutMs);
    const remotes = readRemotes(remoteList.stdout);
    const tracked = upstream.exitCode === 0 ? owningRemote(firstLine(upstream.stdout) ?? "", remotes) : undefined;
    const first = [tracked, remotes.find((remote) => remote.name === "origin")].filter((remote): remote is RemoteEntry => remote !== undefined);
    const refs = await this.runGit(
      ["for-each-ref", "--sort=-committerdate", "--format=%(refname)%00%(symref)", LOCAL_REFS, TRACKING_REFS],
      root, policy.mode, workspaceRoot, signal, [0], [], timeoutMs,
    );
    return parseWorktreeBases(refs.stdout, current, [...new Set([...first, ...remotes])], query, options.maxBaseBranches ?? DEFAULT_MAX_BASE_BRANCHES);
  }

  /**
   * Validate a candidate branch name against the Session's remote checkout
   * before recording a pre-start worktree request.
   */
  async assertNewBranch(
    session: unknown,
    binding: WslWorktreeBinding,
    name: string,
    options: { timeoutMs?: number } = {},
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!isRelativeWorktreeName(name)) {
      throw new WslWorktreeError("worktree name must be a relative Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const policy = this.resolvePolicyForSession(session);
    const timeoutMs = options.timeoutMs;
    const top = await this.runGit(["rev-parse", "--show-toplevel"], hostCwd, policy.mode, workspaceRoot, signal, [0, 128], [], timeoutMs);
    const printed = top.exitCode === 0 ? firstLine(top.stdout) : null;
    if (printed === null) {
      throw new WslWorktreeError("The Session's directory is not inside a Git checkout", "WORKTREE_NOT_A_CHECKOUT");
    }
    const root = await this.canonicalizeRemotePath(printed, workspaceRoot, signal, timeoutMs);
    const checked = await this.runGit(
      ["check-ref-format", `${LOCAL_REFS}${name}`],
      root, policy.mode, workspaceRoot, signal, [0, 1], [], timeoutMs,
    );
    if (checked.exitCode !== 0) {
      throw new WslWorktreeError("worktree name must be a valid Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    const existing = await this.runGit(
      ["show-ref", "--verify", "--quiet", `${LOCAL_REFS}${name}`],
      root, policy.mode, workspaceRoot, signal, [0, 1], [], timeoutMs,
    );
    if (existing.exitCode === 0) {
      throw new WslWorktreeError(`worktree branch already exists: ${name}`, "WORKTREE_ALREADY_EXISTS");
    }
  }

  /**
   * Enter an existing pool worktree, or create a new branch/worktree and enter
   * it. Mirrors `enter_worktree` semantics on the WSL execution host.
   */
  async enterWorktree(
    agent: unknown,
    binding: WslWorktreeBinding,
    input: EnterWorktreeInput & WslEnterExitOptions,
    signal?: AbortSignal,
  ): Promise<EnteredWorktreeResult> {
    signal?.throwIfAborted();
    if (input.name !== undefined && input.from === undefined) {
      if (!isRelativeWorktreeName(input.name)) {
        throw new WslWorktreeError("worktree name must be a relative path inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
      }
      try {
        return await this.enterExisting(agent, binding, input.name, signal, input);
      } catch (error) {
        if (!(error instanceof WslWorktreeError) || error.code !== "WORKTREE_NOT_FOUND") throw error;
      }
    }
    return await this.createCheckout(agent, binding, input, signal);
  }

  private assertBinding(binding: WslWorktreeBinding): { hostCwd: string; workspaceRoot: string } {
    if (typeof binding.hostCwd !== "string" || !posix.isAbsolute(binding.hostCwd)
      || typeof binding.workspaceRoot !== "string" || !posix.isAbsolute(binding.workspaceRoot)) {
      throw new WslWorktreeError(
        "worktree bridge requires an absolute WSL host cwd and remote workspace root",
        "WORKTREE_HOST_UNSUPPORTED",
      );
    }
    return {
      hostCwd: posix.normalize(binding.hostCwd),
      workspaceRoot: posix.normalize(binding.workspaceRoot),
    };
  }

  private assertPoolRelative(poolRelative: string | undefined): string {
    const resolved = poolRelative ?? WORKTREE_POOL_RELATIVE;
    if (!isRelativeWorktreeName(resolved)) {
      throw new WslWorktreeError("worktree pool must be a relative directory without dot segments", "WORKTREE_INVALID_ARGUMENT");
    }
    return resolved;
  }

  private async requireRepositoryRoot(
    hostCwd: string,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    timeoutMs?: number,
  ): Promise<string> {
    const repositoryRoot = await this.repositoryRootOf(hostCwd, "read-only", workspaceRoot, signal, timeoutMs);
    const canonicalRoot = await this.canonicalizeRemotePath(workspaceRoot, workspaceRoot, signal, timeoutMs);
    if (!linuxPathContains(repositoryRoot, canonicalRoot)) {
      throw new WslWorktreeError(
        `worktree bridge supports only worktrees of the remote workspace root ${JSON.stringify(workspaceRoot)}; git reports repository root ${JSON.stringify(repositoryRoot)}`,
        "WORKTREE_OUTSIDE_WORKSPACE",
      );
    }
    return repositoryRoot;
  }

  /**
   * Enter an existing registered worktree inside the configured pool.
   */
  async enterExistingWorktree(
    agent: unknown,
    binding: WslWorktreeBinding,
    name: string,
    options: WslEnterExitOptions = {},
    signal?: AbortSignal,
  ): Promise<EnteredWorktreeResult> {
    signal?.throwIfAborted();
    if (!isRelativeWorktreeName(name)) {
      throw new WslWorktreeError("worktree name must be a relative path inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
    }
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const poolRelative = this.assertPoolRelative(options.poolRelative);
    const repositoryRoot = await this.requireRepositoryRoot(hostCwd, workspaceRoot, signal, options.timeoutMs);
    const pool = posix.join(repositoryRoot, poolRelative);
    const candidate = posix.normalize(posix.join(pool, name));
    if (!linuxPathContains(candidate, pool) || candidate === pool) {
      throw new WslWorktreeError("worktree name must remain inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
    }
    const fields = await this.poolRegistration(repositoryRoot, pool, candidate, workspaceRoot, "read-only", signal, options.timeoutMs);
    if (fields === undefined) {
      throw new WslWorktreeError(
        `cannot enter worktree ${JSON.stringify(name)}: ${pool} holds no registered worktree of that name`,
        "WORKTREE_NOT_FOUND",
      );
    }
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const target = await this.runFile({ op: "realpath", path: candidate }, "read-only", workspaceRoot, signal, options.timeoutMs);
    if (!target.ok || target.path === undefined) {
      throw new WslWorktreeError(`cannot resolve worktree ${JSON.stringify(name)}`, "WORKTREE_NOT_FOUND");
    }
    const path = posix.normalize(target.path);
    if (options.switchDirectory !== undefined) await options.switchDirectory(path, signal, repositoryRoot);
    else await this.setHostCwd(agent, path, signal);
    return {
      path,
      ...(branch === undefined || branch.length === 0 ? {} : { branch }),
      repositoryRoot,
      created: false,
    };
  }

  private async enterExisting(
    agent: unknown,
    binding: WslWorktreeBinding,
    name: string,
    signal: AbortSignal | undefined,
    options: WslEnterExitOptions = {},
  ): Promise<EnteredWorktreeResult> {
    return await this.enterExistingWorktree(agent, binding, name, options, signal);
  }

  /**
   * Fetch one remote-tracking branch without tags, submodules, FETCH_HEAD, or auto-maintenance.
   */
  private async fetchRemoteBranch(
    repositoryRoot: string,
    ref: string,
    mode: SandboxMode,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ): Promise<void> {
    const rest = ref.slice(TRACKING_REFS.length);
    const listed = await this.runGit(["remote"], repositoryRoot, mode, workspaceRoot, signal, [0], [], timeoutMs);
    const [remote] = listed.stdout
      .split(/\r?\n/u)
      .filter((name) => name.length > 0 && rest.startsWith(`${name}/`))
      .sort((left, right) => right.length - left.length);
    const remoteBranch = remote === undefined ? "" : rest.slice(remote.length + 1);
    if (remote === undefined || !isRelativeWorktreePath(remoteBranch)) {
      throw new WslWorktreeError(
        `worktree from is not a remote-tracking branch of a configured remote: ${ref}`,
        "WORKTREE_INVALID_ARGUMENT",
      );
    }
    await this.runGit(
      [
        "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--no-auto-maintenance",
        "--end-of-options", remote, `+refs/heads/${remoteBranch}:${ref}`,
      ],
      repositoryRoot, mode, workspaceRoot, signal, [0], [], timeoutMs,
    );
  }

  /**
   * Create a new branch and worktree inside the configured pool and switch to it.
   */
  async createWorktreeCheckout(
    agent: unknown,
    binding: WslWorktreeBinding,
    input: WslCreateWorktreeInput,
    signal?: AbortSignal,
  ): Promise<EnteredWorktreeResult> {
    signal?.throwIfAborted();
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const mode = this.resolvePolicyMode(agent);
    if (mode === "read-only") {
      throw new WslWorktreeError(
        "cannot create a worktree while the Session's sandbox mode is read-only",
        "WORKTREE_SANDBOX_DENIED",
      );
    }
    const poolRelative = this.assertPoolRelative(input.poolRelative);
    const sessionId = (agent as { session?: { id?: unknown } } | undefined)?.session?.id;
    const branch = input.name ?? generatedWorktreeName(sessionId, input.namePrefix ?? "dsh-");
    if (!isRelativeWorktreeName(branch)) {
      throw new WslWorktreeError("worktree name must be a relative Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    const from = input.from ?? "HEAD";
    if (typeof from !== "string" || from.length === 0) {
      throw new WslWorktreeError("worktree from must name a local commit, branch, or tag", "WORKTREE_INVALID_ARGUMENT");
    }
    const fetch = input.fetch === true;
    if (fetch && !from.startsWith(TRACKING_REFS)) {
      throw new WslWorktreeError("worktree fetch needs from to name a remote-tracking branch under refs/remotes/", "WORKTREE_INVALID_ARGUMENT");
    }
    input.onPhase?.(fetch ? "fetch" : "prepare");
    const repositoryRoot = await this.requireRepositoryRoot(hostCwd, workspaceRoot, signal, input.timeoutMs);
    const pool = posix.join(repositoryRoot, poolRelative);
    const destination = posix.normalize(posix.join(pool, branch));
    if (!linuxPathContains(destination, pool) || destination === pool) {
      throw new WslWorktreeError("worktree name must remain inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
    }
    const checked = await this.runGit(
      ["check-ref-format", `refs/heads/${branch}`],
      repositoryRoot, "read-only", workspaceRoot, signal, [0, 1], [], input.timeoutMs,
    );
    if (checked.exitCode !== 0) {
      throw new WslWorktreeError("worktree name must be a valid Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    if (fetch) {
      await this.fetchRemoteBranch(repositoryRoot, from, mode, workspaceRoot, signal, input.timeoutMs);
      input.onPhase?.("prepare");
    }
    const base = await this.runGit(
      ["rev-parse", "--verify", "--end-of-options", `${from}^{commit}`],
      repositoryRoot, "read-only", workspaceRoot, signal, [0, 1, 128], [], input.timeoutMs,
    );
    if (base.exitCode !== 0) {
      throw new WslWorktreeError(
        `worktree from is not a local commit, branch, or tag: ${from}`,
        "WORKTREE_INVALID_ARGUMENT",
      );
    }
    const baseCommit = base.stdout.trim();
    if (baseCommit.length === 0) {
      throw new WslWorktreeError("worktree git returned an empty base commit", "WORKTREE_COMMAND_FAILED");
    }
    const existingBranch = await this.runGit(
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      repositoryRoot, "read-only", workspaceRoot, signal, [0, 1], [], input.timeoutMs,
    );
    if (existingBranch.exitCode === 0) {
      throw new WslWorktreeError(`worktree branch already exists: ${branch}`, "WORKTREE_ALREADY_EXISTS");
    }
    const existingPath = await this.runFile({ op: "lstat", path: destination }, "read-only", workspaceRoot, signal, input.timeoutMs);
    if (existingPath.ok) {
      throw new WslWorktreeError(`worktree path already exists: ${destination}`, "WORKTREE_ALREADY_EXISTS");
    }
    let allocated = false;
    try {
      const prepared = await this.runFile({ op: "prepare", poolPath: pool, destination }, mode, workspaceRoot, signal, input.timeoutMs);
      if (!prepared.ok) {
        if (prepared.code === "EEXIST") {
          throw new WslWorktreeError(`worktree path already exists: ${destination}`, "WORKTREE_ALREADY_EXISTS");
        }
        throw new WslWorktreeError(
          `could not allocate worktree directory ${destination}: ${prepared.code ?? "unknown error"}`,
          "WORKTREE_COMMAND_FAILED",
        );
      }
      allocated = true;
      await this.runGit(
        ["--work-tree", repositoryRoot, "worktree", "add", "--no-checkout", "-b", branch, "--", destination, baseCommit],
        repositoryRoot, mode, workspaceRoot, signal, [0], [], input.timeoutMs,
      );
      const overrides = await this.filterOverrides(destination, workspaceRoot, mode, signal, input.timeoutMs);
      input.onPhase?.("checkout");
      await this.runGit(
        ["--work-tree", destination, "reset", "--hard", "--no-recurse-submodules", baseCommit],
        destination, mode, workspaceRoot, signal, [0], overrides, input.timeoutMs,
      );
      const canonical = await this.runFile({ op: "realpath", path: destination }, "read-only", workspaceRoot, signal, input.timeoutMs);
      const path = canonical.ok && canonical.path !== undefined ? posix.normalize(canonical.path) : destination;
      if (input.switchDirectory !== undefined) await input.switchDirectory(path, signal, repositoryRoot);
      else await this.setHostCwd(agent, path, signal);
      return { path, branch, baseCommit, repositoryRoot, created: true };
    } catch (error) {
      if (!allocated) throw error;
      const code = error instanceof WslWorktreeError ? error.code
        : error instanceof Error && error.name === "AbortError" ? "WORKTREE_COMMAND_FAILED"
          : "WORKTREE_COMMAND_FAILED";
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = new WslWorktreeError(
        `Could not finish worktree ${branch} at ${destination}. Any created checkout and branch are retained. ${message}`,
        code,
        { cause: error },
      );
      if (signal?.aborted === true) wrapped.name = error instanceof Error && error.name === "AbortError" ? "AbortError" : wrapped.name;
      throw wrapped;
    }
  }

  private async createCheckout(
    agent: unknown,
    binding: WslWorktreeBinding,
    input: WslCreateWorktreeInput,
    signal: AbortSignal | undefined,
  ): Promise<EnteredWorktreeResult> {
    return await this.createWorktreeCheckout(agent, binding, input, signal);
  }

  /**
   * Return the Session to the source checkout of the pool worktree that
   * contains its current execution-host directory. The worktree and branch
   * remain.
   */
  async exitCurrentWorktree(
    agent: unknown,
    binding: WslWorktreeBinding,
    options: WslEnterExitOptions = {},
    signal?: AbortSignal,
  ): Promise<ExitedWorktreeResult> {
    signal?.throwIfAborted();
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const poolRelative = this.assertPoolRelative(options.poolRelative);
    this.resolvePolicyMode(agent);
    const repositoryRoot = await this.requireRepositoryRoot(workspaceRoot, workspaceRoot, signal, options.timeoutMs);
    const pool = posix.join(repositoryRoot, poolRelative);
    const poolPrefix = `${pool}/`;
    if (!hostCwd.startsWith(poolPrefix)) {
      throw new WslWorktreeError(
        `cannot exit a worktree: no recorded worktree contains the working directory ${JSON.stringify(hostCwd)}`,
        "WORKTREE_NOT_ENTERED",
      );
    }
    const fields = await this.poolRegistration(repositoryRoot, pool, hostCwd, workspaceRoot, "read-only", signal, options.timeoutMs);
    if (fields === undefined) {
      throw new WslWorktreeError(
        `cannot exit a worktree: no registered worktree contains the working directory ${JSON.stringify(hostCwd)}`,
        "WORKTREE_NOT_ENTERED",
      );
    }
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const targetReal = await this.runFile({ op: "realpath", path: hostCwd }, "read-only", workspaceRoot, signal, options.timeoutMs);
    const path = targetReal.ok && targetReal.path !== undefined ? posix.normalize(targetReal.path) : hostCwd;
    const head = await this.runGit(["rev-parse", "HEAD"], path, "read-only", workspaceRoot, signal, [0, 1], [], options.timeoutMs);
    const baseCommit = head.exitCode === 0 ? head.stdout.trim() : undefined;
    if (options.switchDirectory !== undefined) await options.switchDirectory(repositoryRoot, signal, repositoryRoot);
    else await this.setHostCwd(agent, repositoryRoot, signal);
    return {
      path,
      ...(branch === undefined || branch.length === 0 ? {} : { branch }),
      ...(baseCommit === undefined || baseCommit.length === 0 ? {} : { baseCommit }),
      repositoryRoot,
    };
  }

  async exitWorktree(
    agent: unknown,
    binding: WslWorktreeBinding,
    signal?: AbortSignal,
  ): Promise<ExitedWorktreeResult> {
    return await this.exitCurrentWorktree(agent, binding, {}, signal);
  }

  /**
   * Check whether a recorded remote worktree directory is missing or no longer
   * registered with the source repository. Uses `read-only` mode rooted at the
   * source repository so a deleted worktree never breaks bwrap mounts.
   */
  async checkMissingWorktree(
    _session: unknown,
    target: WslMissingTarget,
    signal?: AbortSignal,
  ): Promise<{ branchExists: boolean | null } | null> {
    signal?.throwIfAborted();
    if (!posix.isAbsolute(target.workspaceRoot) || !posix.isAbsolute(target.worktreePath)) {
      throw new WslWorktreeError(
        "worktree bridge requires absolute remote paths to inspect a missing worktree",
        "WORKTREE_HOST_UNSUPPORTED",
      );
    }
    const workspaceRoot = posix.normalize(target.workspaceRoot);
    const worktreePath = posix.normalize(target.worktreePath);
    const timeoutMs = target.timeoutMs;
    if (!target.restoring) {
      const info = await this.runFile({ op: "lstat", path: worktreePath }, "read-only", workspaceRoot, signal, timeoutMs);
      if (info.ok && info.type === "directory") {
        const top = await this.runGit(["rev-parse", "--show-toplevel"], worktreePath, "read-only", workspaceRoot, signal, [0, 128], [], timeoutMs);
        const printed = top.exitCode === 0 ? firstLine(top.stdout) : null;
        if (printed !== null) {
          const worktreeReal = await this.runFile({ op: "realpath", path: worktreePath }, "read-only", workspaceRoot, signal, timeoutMs);
          const rootReal = await this.runFile({ op: "realpath", path: printed }, "read-only", workspaceRoot, signal, timeoutMs);
          if (worktreeReal.ok && rootReal.ok && worktreeReal.path !== undefined && rootReal.path !== undefined
            && posix.normalize(worktreeReal.path) === posix.normalize(rootReal.path)) {
            const common = await this.runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], worktreePath, "read-only", workspaceRoot, signal, [0], [], timeoutMs);
            const source = await this.runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], workspaceRoot, "read-only", workspaceRoot, signal, [0], [], timeoutMs);
            const actualReal = await this.runFile({ op: "realpath", path: common.stdout.replace(/\r?\n$/u, "") }, "read-only", workspaceRoot, signal, timeoutMs);
            const expectedReal = await this.runFile({ op: "realpath", path: source.stdout.replace(/\r?\n$/u, "") }, "read-only", workspaceRoot, signal, timeoutMs);
            if (actualReal.ok && expectedReal.ok && actualReal.path !== undefined && expectedReal.path !== undefined
              && posix.normalize(actualReal.path) === posix.normalize(expectedReal.path)) {
              return null;
            }
          }
        }
      }
    }
    try {
      const ref = await this.runGit(
        ["show-ref", "--verify", "--quiet", `${LOCAL_REFS}${target.branch}`],
        workspaceRoot, "read-only", workspaceRoot, signal, [0, 1], [], timeoutMs,
      );
      return { branchExists: ref.exitCode === 0 };
    } catch (error) {
      signal?.throwIfAborted();
      if (!target.restoring) throw error;
      return { branchExists: null };
    }
  }

  /**
   * Check a removed remote worktree out again at its recorded POSIX path.
   */
  async restoreWorktree(
    agent: unknown,
    target: WslRestoreTarget,
    signal?: AbortSignal,
  ): Promise<{ path: string; branchRecreated: boolean }> {
    signal?.throwIfAborted();
    target.onPhase?.("prepare");
    const mode = this.resolvePolicyMode(agent);
    if (mode === "read-only") {
      throw new WslWorktreeError(
        "cannot restore a worktree while the Session's sandbox mode is read-only",
        "WORKTREE_SANDBOX_DENIED",
      );
    }
    if (!posix.isAbsolute(target.path) || !posix.isAbsolute(target.repositoryRoot)) {
      throw new WslWorktreeError("worktree restoration requires absolute remote paths", "WORKTREE_HOST_UNSUPPORTED");
    }
    const poolRelative = this.assertPoolRelative(target.poolRelative);
    const repositoryRoot = posix.normalize(target.repositoryRoot);
    const path = posix.normalize(target.path);
    const existing = await this.runFile({ op: "lstat", path }, "read-only", repositoryRoot, signal, target.timeoutMs);
    if (existing.ok) {
      throw new WslWorktreeError(`worktree path already exists: ${path}`, "WORKTREE_ALREADY_EXISTS");
    }
    if (!isRelativeWorktreeName(target.branch)) {
      throw new WslWorktreeError("worktree branch must be a relative Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    if (!FULL_COMMIT_OID.test(target.baseCommit)) {
      throw new WslWorktreeError("worktree baseCommit must be a full commit object name", "WORKTREE_INVALID_ARGUMENT");
    }
    const pool = posix.join(repositoryRoot, poolRelative);
    if (!linuxPathContains(path, pool) || path === pool) {
      throw new WslWorktreeError(
        "worktree restoration must use a canonical directory inside the configured pool of the source checkout root",
        "WORKTREE_INVALID_ARGUMENT",
      );
    }
    const repoReal = await this.canonicalizeRemotePath(repositoryRoot, repositoryRoot, signal, target.timeoutMs);
    const top = await this.runGit(["rev-parse", "--show-toplevel"], repositoryRoot, "read-only", repositoryRoot, signal, [0], [], target.timeoutMs);
    const actualRoot = await this.canonicalizeRemotePath(top.stdout.replace(/\r?\n$/u, ""), repositoryRoot, signal, target.timeoutMs);
    if (actualRoot !== repoReal) {
      throw new WslWorktreeError(
        "worktree restoration must use a canonical directory inside the configured pool of the source checkout root",
        "WORKTREE_INVALID_ARGUMENT",
      );
    }
    const checked = await this.runGit(
      ["check-ref-format", `${LOCAL_REFS}${target.branch}`],
      repositoryRoot, "read-only", repositoryRoot, signal, [0, 1], [], target.timeoutMs,
    );
    if (checked.exitCode !== 0) {
      throw new WslWorktreeError("worktree branch must be a valid Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    await this.runGit(
      ["rev-parse", "--verify", "--end-of-options", `${target.baseCommit}^{commit}`],
      repositoryRoot, "read-only", repositoryRoot, signal, [0], [], target.timeoutMs,
    );
    const listing = await this.runGit(["worktree", "list", "--porcelain", "-z"], repositoryRoot, "read-only", repositoryRoot, signal, [0], [], target.timeoutMs);
    const entry = parseWorktreeList(listing.stdout).find((item) => posix.normalize(item.path) === path);
    if (entry !== undefined) {
      if (entry.fields.some((field) => field === "locked" || field.startsWith("locked "))) {
        throw new WslWorktreeError(`worktree is locked: ${path}`, "WORKTREE_LOCKED");
      }
      const recheck = await this.runFile({ op: "lstat", path }, "read-only", repositoryRoot, signal, target.timeoutMs);
      if (recheck.ok) {
        throw new WslWorktreeError(`worktree path already exists: ${path}`, "WORKTREE_ALREADY_EXISTS");
      }
      await this.runGit(["worktree", "remove", "--", path], repositoryRoot, mode, repositoryRoot, signal, [0], [], target.timeoutMs);
    }
    const branchRef = await this.runGit(
      ["show-ref", "--verify", "--quiet", `${LOCAL_REFS}${target.branch}`],
      repositoryRoot, "read-only", repositoryRoot, signal, [0, 1], [], target.timeoutMs,
    );
    const branchRecreated = branchRef.exitCode !== 0;
    let allocated = false;
    try {
      const prepared = await this.runFile({ op: "prepare", poolPath: pool, destination: path }, mode, repositoryRoot, signal, target.timeoutMs);
      if (!prepared.ok) {
        if (prepared.code === "EEXIST") {
          throw new WslWorktreeError(`worktree path already exists: ${path}`, "WORKTREE_ALREADY_EXISTS");
        }
        throw new WslWorktreeError(
          `could not allocate worktree directory ${path}: ${prepared.code ?? "unknown error"}`,
          "WORKTREE_COMMAND_FAILED",
        );
      }
      allocated = true;
      await this.runGit(
        [
          "--work-tree", repositoryRoot, "worktree", "add", "--no-checkout",
          ...(branchRecreated ? ["-b", target.branch, "--", path, target.baseCommit] : ["--", path, target.branch]),
        ],
        repositoryRoot, mode, repositoryRoot, signal, [0], [], target.timeoutMs,
      );
      const overrides = await this.filterOverrides(path, repositoryRoot, mode, signal, target.timeoutMs);
      target.onPhase?.("checkout");
      await this.runGit(
        ["--work-tree", path, "reset", "--hard", "--no-recurse-submodules", "HEAD"],
        path, mode, repositoryRoot, signal, [0], overrides, target.timeoutMs,
      );
      return { path, branchRecreated };
    } catch (error) {
      if (!allocated) throw error;
      const code = error instanceof WslWorktreeError ? error.code : "WORKTREE_COMMAND_FAILED";
      const message = error instanceof Error ? error.message : String(error);
      const wrapped = new WslWorktreeError(
        `Could not restore worktree ${target.branch} at ${path}. Any created checkout and branch are retained. ${message}`,
        code,
        { cause: error },
      );
      if (signal?.aborted === true && error instanceof Error && error.name === "AbortError") wrapped.name = "AbortError";
      throw wrapped;
    }
  }

  /**
   * Inspect a remote worktree for archive cleanup and remove it without force
   * when clean and still admitted. Runs unconfined (`danger-full-access`) to
   * match upstream archive authorization.
   */
  async removeCleanWorktree(
    target: WslRemoveTarget,
    signal: AbortSignal | undefined,
    admit: () => boolean,
  ): Promise<boolean> {
    signal?.throwIfAborted();
    if (!posix.isAbsolute(target.path) || !posix.isAbsolute(target.repositoryRoot)) return false;
    const poolRelative = this.assertPoolRelative(target.poolRelative);
    const repositoryRoot = posix.normalize(target.repositoryRoot);
    const path = posix.normalize(target.path);
    const pool = posix.join(repositoryRoot, poolRelative);
    if (!linuxPathContains(path, pool) || path === pool) return false;
    const repoReal = await this.canonicalizeRemotePath(repositoryRoot, repositoryRoot, signal, target.timeoutMs);
    const top = await this.runGit(["rev-parse", "--show-toplevel"], repositoryRoot, "danger-full-access", repositoryRoot, signal, [0], [], target.timeoutMs);
    const actualRoot = await this.canonicalizeRemotePath(top.stdout.replace(/\r?\n$/u, ""), repositoryRoot, signal, target.timeoutMs);
    if (actualRoot !== repoReal) return false;
    const info = await this.runFile({ op: "lstat", path }, "danger-full-access", repositoryRoot, signal, target.timeoutMs);
    if (!info.ok || info.type !== "directory") return false;
    const listing = await this.runGit(["worktree", "list", "--porcelain", "-z"], repositoryRoot, "danger-full-access", repositoryRoot, signal, [0], [], target.timeoutMs);
    const entry = parseWorktreeList(listing.stdout).find((item) => posix.normalize(item.path) === path);
    if (entry === undefined
      || !entry.fields.includes(`branch ${LOCAL_REFS}${target.branch}`)
      || entry.fields.some((field) => field === "detached" || field.startsWith("locked") || field.startsWith("prunable"))) {
      return false;
    }
    const head = await this.runGit(["symbolic-ref", "HEAD"], path, "danger-full-access", repositoryRoot, signal, [0], [], target.timeoutMs);
    if (head.stdout.trim() !== `${LOCAL_REFS}${target.branch}`) return false;
    try {
      const status = await this.runGit(
        ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
        path, "danger-full-access", repositoryRoot, signal, [0], [], target.timeoutMs,
      );
      if (status.stdout.length > 0) return false;
    } catch (error) {
      if (error instanceof WslWorktreeError && error.code === "WORKTREE_OUTPUT_TOO_LARGE") return false;
      throw error;
    }
    const modules = await this.runGit(["rev-parse", "--git-path", "modules"], path, "danger-full-access", repositoryRoot, signal, [0], [], target.timeoutMs);
    const modulesPath = modules.stdout.replace(/\r?\n$/u, "");
    const resolvedModules = posix.isAbsolute(modulesPath) ? modulesPath : posix.resolve(path, modulesPath);
    const modulesInfo = await this.runFile({ op: "lstat", path: resolvedModules }, "danger-full-access", repositoryRoot, signal, target.timeoutMs);
    if (modulesInfo.ok || modulesInfo.code !== "ENOENT") return false;
    signal?.throwIfAborted();
    if (!admit()) return false;
    await this.runGit(["worktree", "remove", "--", path], repositoryRoot, "danger-full-access", repositoryRoot, signal, [0], [], target.timeoutMs);
    return true;
  }
}

/** Minimal AbortError-shaped wrapper for a non-Error abort reason. */
class WorktreeErrorLikeAbort extends Error {
  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = "AbortError";
  }
}
