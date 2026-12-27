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
 *   `execHostPolicy.setCurrentHost` (or `workingDirectory.setHost`), leaving
 *   the local placeholder untouched. Exit derives the source checkout from the
 *   pool path, so reload/resume keeps working without a new session record.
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

/** Minimal workingDirectory slice used when `execHostPolicy` is unavailable. */
export interface WorktreeWorkingDirectorySlice {
  host?: (session: unknown) => { id?: unknown; cwd?: unknown } | undefined;
  get?: (session: unknown) => unknown;
  setHost?: (agent: unknown, host: { id: string; cwd: string } | null, signal?: AbortSignal) => Promise<unknown>;
}

/** Options for {@link WslWorktreeBridge}. */
export interface WslWorktreeBridgeOptions {
  readonly ctx: WorktreeBridgeContext;
  readonly workingDirectory?: WorktreeWorkingDirectorySlice;
  readonly execHosts: Pick<ExecHostRegistry, "define" | "handle">;
  readonly handleId: string;
  /** Per-Git-command deadline; defaults to 60s. */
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
const MAX_STDERR_IN_MESSAGE = 600;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

/** Whether a value is a safe relative worktree name/branch inside the pool. */
export function isRelativeWorktreeName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.startsWith("-") || value.includes("\\") || value.includes(":") || value.includes("\0")) return false;
  return value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

/**
 * Generate a branch/checkout name like upstream `generatedWorktreeName`:
 * `dsh-`, the first eight hexadecimal digits of the first UUID in the Session
 * id, a hyphen, and four random hexadecimal digits.
 */
export function generatedWorktreeName(sessionId: unknown): string {
  const id = typeof sessionId === "string" ? sessionId : "";
  const uuid = UUID.exec(id)?.[0];
  return uuid === undefined
    ? `dsh-${randomBytes(4).toString("hex")}`
    : `dsh-${uuid.slice(0, 8).toLowerCase()}-${randomBytes(2).toString("hex")}`;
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
  private readonly workingDirectory: WorktreeWorkingDirectorySlice | undefined;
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
    this.workingDirectory = options.workingDirectory;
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

  private resolvePolicyMode(agent: unknown): SandboxMode {
    const policyService = this.serviceOf("sandboxPolicy") as {
      resolve?: (input: { session?: unknown }) => { mode?: unknown } | undefined;
    } | undefined;
    if (policyService === undefined || policyService === null || typeof policyService.resolve !== "function") {
      throw new WslWorktreeError(
        "worktree bridge cannot resolve this Session's sandbox policy; refusing to run git without a confinement mode",
        "WORKTREE_SANDBOX_UNAVAILABLE",
      );
    }
    let resolved: { mode?: unknown } | undefined;
    try {
      resolved = policyService.resolve({ session: (agent as { session?: unknown } | undefined)?.session });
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
    return mode;
  }

  private async runGit(
    args: readonly string[],
    cwd: string,
    mode: SandboxMode,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
    allowedExitCodes: readonly number[] = [0],
    overrides: ReadonlyArray<{ key: string; value: string }> = [],
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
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
        throw new WslWorktreeError(`worktree git command timed out after ${this.timeoutMs}ms`, "WORKTREE_TIMEOUT", { cause: error });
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
  ): Promise<{ ok: boolean; code?: string; type?: string; path?: string }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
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
        throw new WslWorktreeError(`worktree file operation timed out after ${this.timeoutMs}ms`, "WORKTREE_TIMEOUT", { cause: error });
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
    if (this.workingDirectory?.setHost !== undefined) {
      await this.workingDirectory.setHost(agent, { id: this.handleName, cwd: target }, signal);
      return;
    }
    throw new WslWorktreeError(
      "worktree bridge cannot switch the Session's execution-host directory: neither execHostPolicy.setCurrentHost nor workingDirectory.setHost is available",
      "WORKTREE_UNAVAILABLE",
    );
  }

  private async repositoryRootOf(cwd: string, mode: SandboxMode, workspaceRoot: string, signal: AbortSignal | undefined): Promise<string> {
    const toplevel = await this.runGit(["rev-parse", "--show-toplevel"], cwd, mode, workspaceRoot, signal, [0]);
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
  ): Promise<string[] | undefined> {
    const poolReal = await this.runFile({ op: "realpath", path: pool }, "read-only", workspaceRoot, signal);
    if (!poolReal.ok || poolReal.path === undefined) return undefined;
    const target = await this.runFile({ op: "realpath", path: candidate }, "read-only", workspaceRoot, signal);
    if (!target.ok || target.path === undefined) return undefined;
    if (!linuxPathContains(target.path, poolReal.path)) return undefined;
    const listing = await this.runGit(["worktree", "list", "--porcelain", "-z"], repositoryRoot, mode, workspaceRoot, signal, [0]);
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
  ): Promise<Array<{ key: string; value: string }>> {
    const configured = await this.runGit(
      ["config", "--null", "--name-only", "--get-regexp", "^filter\\."],
      target, mode, workspaceRoot, signal, [0, 1],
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
   * Enter an existing pool worktree, or create a new branch/worktree and enter
   * it. Mirrors `enter_worktree` semantics on the WSL execution host.
   */
  async enterWorktree(
    agent: unknown,
    binding: WslWorktreeBinding,
    input: EnterWorktreeInput,
    signal?: AbortSignal,
  ): Promise<EnteredWorktreeResult> {
    signal?.throwIfAborted();
    if (input.name !== undefined && input.from === undefined) {
      if (!isRelativeWorktreeName(input.name)) {
        throw new WslWorktreeError("worktree name must be a relative path inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
      }
      try {
        return await this.enterExisting(agent, binding, input.name, signal);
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

  private async requireRepositoryRoot(
    hostCwd: string,
    workspaceRoot: string,
    signal: AbortSignal | undefined,
  ): Promise<string> {
    const repositoryRoot = await this.repositoryRootOf(hostCwd, "read-only", workspaceRoot, signal);
    if (repositoryRoot !== workspaceRoot) {
      throw new WslWorktreeError(
        `worktree bridge supports only worktrees of the remote workspace root ${JSON.stringify(workspaceRoot)}; git reports repository root ${JSON.stringify(repositoryRoot)}`,
        "WORKTREE_OUTSIDE_WORKSPACE",
      );
    }
    return repositoryRoot;
  }

  private async enterExisting(
    agent: unknown,
    binding: WslWorktreeBinding,
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<EnteredWorktreeResult> {
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const repositoryRoot = await this.requireRepositoryRoot(hostCwd, workspaceRoot, signal);
    const pool = posix.join(repositoryRoot, WORKTREE_POOL_RELATIVE);
    const candidate = posix.normalize(posix.join(pool, name));
    if (!linuxPathContains(candidate, pool) || candidate === pool) {
      throw new WslWorktreeError("worktree name must remain inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
    }
    const fields = await this.poolRegistration(repositoryRoot, pool, candidate, workspaceRoot, "read-only", signal);
    if (fields === undefined) {
      throw new WslWorktreeError(
        `cannot enter worktree ${JSON.stringify(name)}: ${pool} holds no registered worktree of that name`,
        "WORKTREE_NOT_FOUND",
      );
    }
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const target = await this.runFile({ op: "realpath", path: candidate }, "read-only", workspaceRoot, signal);
    if (!target.ok || target.path === undefined) {
      throw new WslWorktreeError(`cannot resolve worktree ${JSON.stringify(name)}`, "WORKTREE_NOT_FOUND");
    }
    const path = posix.normalize(target.path);
    await this.setHostCwd(agent, path, signal);
    return {
      path,
      ...(branch === undefined || branch.length === 0 ? {} : { branch }),
      repositoryRoot,
      created: false,
    };
  }

  private async createCheckout(
    agent: unknown,
    binding: WslWorktreeBinding,
    input: EnterWorktreeInput,
    signal: AbortSignal | undefined,
  ): Promise<EnteredWorktreeResult> {
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    const mode = this.resolvePolicyMode(agent);
    if (mode === "read-only") {
      throw new WslWorktreeError(
        "cannot create a worktree while the Session's sandbox mode is read-only",
        "WORKTREE_SANDBOX_DENIED",
      );
    }
    const sessionId = (agent as { session?: { id?: unknown } } | undefined)?.session?.id;
    const branch = input.name ?? generatedWorktreeName(sessionId);
    if (!isRelativeWorktreeName(branch)) {
      throw new WslWorktreeError("worktree name must be a relative Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    const from = input.from ?? "HEAD";
    if (typeof from !== "string" || from.length === 0) {
      throw new WslWorktreeError("worktree from must name a local commit, branch, or tag", "WORKTREE_INVALID_ARGUMENT");
    }
    const repositoryRoot = await this.requireRepositoryRoot(hostCwd, workspaceRoot, signal);
    const pool = posix.join(repositoryRoot, WORKTREE_POOL_RELATIVE);
    const destination = posix.normalize(posix.join(pool, branch));
    if (!linuxPathContains(destination, pool) || destination === pool) {
      throw new WslWorktreeError("worktree name must remain inside the worktree pool", "WORKTREE_INVALID_ARGUMENT");
    }
    const checked = await this.runGit(
      ["check-ref-format", `refs/heads/${branch}`],
      repositoryRoot, "read-only", workspaceRoot, signal, [0, 1],
    );
    if (checked.exitCode !== 0) {
      throw new WslWorktreeError("worktree name must be a valid Git branch name", "WORKTREE_INVALID_ARGUMENT");
    }
    const base = await this.runGit(
      ["rev-parse", "--verify", "--end-of-options", `${from}^{commit}`],
      repositoryRoot, "read-only", workspaceRoot, signal, [0, 1, 128],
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
      repositoryRoot, "read-only", workspaceRoot, signal, [0, 1],
    );
    if (existingBranch.exitCode === 0) {
      throw new WslWorktreeError(`worktree branch already exists: ${branch}`, "WORKTREE_ALREADY_EXISTS");
    }
    const existingPath = await this.runFile({ op: "lstat", path: destination }, "read-only", workspaceRoot, signal);
    if (existingPath.ok) {
      throw new WslWorktreeError(`worktree path already exists: ${destination}`, "WORKTREE_ALREADY_EXISTS");
    }
    let allocated = false;
    try {
      const prepared = await this.runFile({ op: "prepare", poolPath: pool, destination }, mode, workspaceRoot, signal);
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
        repositoryRoot, mode, workspaceRoot, signal, [0],
      );
      const overrides = await this.filterOverrides(destination, workspaceRoot, mode, signal);
      await this.runGit(
        ["--work-tree", destination, "reset", "--hard", "--no-recurse-submodules", baseCommit],
        destination, mode, workspaceRoot, signal, [0], overrides,
      );
      const canonical = await this.runFile({ op: "realpath", path: destination }, "read-only", workspaceRoot, signal);
      const path = canonical.ok && canonical.path !== undefined ? posix.normalize(canonical.path) : destination;
      await this.setHostCwd(agent, path, signal);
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

  /**
   * Return the Session to the source checkout of the pool worktree that
   * contains its current execution-host directory. The worktree and branch
   * remain.
   */
  async exitWorktree(
    agent: unknown,
    binding: WslWorktreeBinding,
    signal?: AbortSignal,
  ): Promise<ExitedWorktreeResult> {
    signal?.throwIfAborted();
    const { hostCwd, workspaceRoot } = this.assertBinding(binding);
    this.resolvePolicyMode(agent);
    const repositoryRoot = await this.requireRepositoryRoot(workspaceRoot, workspaceRoot, signal);
    const pool = posix.join(repositoryRoot, WORKTREE_POOL_RELATIVE);
    const poolPrefix = `${pool}/`;
    if (!hostCwd.startsWith(poolPrefix)) {
      throw new WslWorktreeError(
        `cannot exit a worktree: no recorded worktree contains the working directory ${JSON.stringify(hostCwd)}`,
        "WORKTREE_NOT_ENTERED",
      );
    }
    const fields = await this.poolRegistration(repositoryRoot, pool, hostCwd, workspaceRoot, "read-only", signal);
    if (fields === undefined) {
      throw new WslWorktreeError(
        `cannot exit a worktree: no registered worktree contains the working directory ${JSON.stringify(hostCwd)}`,
        "WORKTREE_NOT_ENTERED",
      );
    }
    const branch = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    const targetReal = await this.runFile({ op: "realpath", path: hostCwd }, "read-only", workspaceRoot, signal);
    const path = targetReal.ok && targetReal.path !== undefined ? posix.normalize(targetReal.path) : hostCwd;
    const head = await this.runGit(["rev-parse", "HEAD"], path, "read-only", workspaceRoot, signal, [0, 1]);
    const baseCommit = head.exitCode === 0 ? head.stdout.trim() : undefined;
    await this.setHostCwd(agent, repositoryRoot, signal);
    return {
      path,
      ...(branch === undefined || branch.length === 0 ? {} : { branch }),
      ...(baseCommit === undefined || baseCommit.length === 0 ? {} : { baseCommit }),
      repositoryRoot,
    };
  }
}

/** Minimal AbortError-shaped wrapper for a non-Error abort reason. */
class WorktreeErrorLikeAbort extends Error {
  constructor(reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = "AbortError";
  }
}
