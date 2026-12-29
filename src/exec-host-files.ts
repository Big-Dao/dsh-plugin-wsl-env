/**
 * Read-only WSL workspace file adapter over the official exec-host protocol.
 *
 * File reads, metadata probes and byte windows go through the official
 * `ExecHostFiles` helper from `@deepseek-ai/dsh-fs-exec-host`, so they share
 * the rules of the local filesystem (`fileOperation` from
 * `@deepseek-ai/dsh-util-file-operations`): the same error codes, UTF-8 and
 * binary checks, version tokens, message bounds and cancellation. The adapter
 * adds the workspace boundary — a lexical check on the request path here and a
 * physical (`realpath`) check against the workspace root after the daemon
 * resolves it — plus the directory symlink flags and `runCommand` that the
 * helper does not expose.
 *
 * @module dsh-plugin-wsl-env/exec-host-files
 */

import { posix } from "node:path";
import { z as zod } from "zod";
import { ExecHostFiles, type ExecHostFileOperations } from "@deepseek-ai/dsh-fs-exec-host";
import { FsError, type FsErrorCode } from "@deepseek-ai/dsh-fs";
import type { ExecHostHandle, ExecHostRegistry, ExecHostRunner } from "@deepseek-ai/dsh-exec-host";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { isPosixAbsolute, linuxPathContains } from "./paths.js";

/** The registry slice the adapter needs; a fake registry may omit the connection limits. */
type ExecHostRegistryLike = Pick<ExecHostRegistry, "define" | "handle"> & { limits?: ExecHostRegistry["limits"] };

/** Connection limits fallback for a registry fake that exposes none (matches the official default). */
const DEFAULT_LIMITS = { maxMessageBytes: 64 * 1024 * 1024 };

const entrySchema = zod.object({
  name: zod.string(),
  type: zod.enum(["file", "directory", "other"]),
  /** Set when the entry itself is a symbolic link; `type` then describes its target. */
  symlink: zod.boolean().optional(),
  size: zod.number().optional(),
  version: zod.string().optional(),
});

const listingSchema = zod.object({
  path: zod.string(),
  entries: zod.array(entrySchema),
});

const fingerprintSchema = zod.object({
  path: zod.string(),
  exists: zod.boolean(),
  type: zod.enum(["file", "directory", "other"]).optional(),
  fingerprint: zod.string(),
});

/** Single-RPC watch metadata snapshot for a remote file or directory. */
export type WslRemoteWatchFingerprint = zod.infer<typeof fingerprintSchema>;

/** The connection's structured clone carries the bytes as a `Uint8Array`; no per-byte validation. */
const commandSchema = zod.object({
  exitCode: zod.number().nullable(),
  signal: zod.string().nullable(),
  stdout: zod.string(),
  stderr: zod.string(),
  stdoutTruncated: zod.boolean(),
  stderrTruncated: zod.boolean(),
});

/** Simplified row of one remote directory listing. */
export type WslRemoteFilesEntry = zod.infer<typeof entrySchema>;

/** Result of reading a remote WSL text file for preview. */
export type WslRemoteTextResult =
  | { kind: "text", path: string, text: string }
  | { kind: "missing", path: string }
  | { kind: "not-file", path: string, type: string }
  | { kind: "too-large", path: string, size: number };

/** Collected read-only command facts for remote workspace searches. */
export type WslRemoteCommandResult = zod.infer<typeof commandSchema>;

/** One `ExecHostFiles` helper per registry instance; its constructor defines every runner once. */
const helpers = new WeakMap<object, ExecHostFiles>();

/**
 * @param execHosts - official execution-host registry.
 * @returns the helper bound to that registry.
 */
function execHostFilesFor(execHosts: ExecHostRegistryLike): ExecHostFiles {
  let helper = helpers.get(execHosts);
  if (helper === undefined) {
    helper = new ExecHostFiles({
      define: execHosts.define.bind(execHosts),
      limits: execHosts.limits ?? DEFAULT_LIMITS,
    });
    helpers.set(execHosts, helper);
  }
  return helper;
}

/**
 * Resolve a workspace-relative or absolute WSL path against a validated root
 * and refuse any path that lexically escapes the root. A symlink inside the
 * root can still name a file outside it; every operation repeats the check on
 * the physical path the daemon resolves.
 *
 * @param workspaceRoot - WSL-native workspace root.
 * @param requested - absolute remote path or relative path below the root.
 * @returns normalized absolute WSL path inside the workspace.
 */
export function resolveWslWorkspaceFilePath(workspaceRoot: string, requested: string): string {
  const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
  if (root === undefined) throw new RangeError("exec-host-files: workspaceRoot is required");
  if (requested.includes("\0")) throw new RangeError("exec-host-files: path contains NUL");
  const candidate = isPosixAbsolute(requested) ? posix.normalize(requested) : posix.normalize(posix.join(root, requested));
  if (!isPosixAbsolute(candidate) || !linuxPathContains(candidate, root)) {
    throw new RangeError(`exec-host-files: path ${JSON.stringify(requested)} escapes workspace ${JSON.stringify(root)}`);
  }
  return candidate;
}

/**
 * Unwrap one exec-host run back into the filesystem error the daemon raised.
 * The registry wraps every remote throw in an `ExecHostError`
 * (`EXEC_HOST_RUN_FAILED`) whose `remote.code` carries the daemon's own code;
 * passing that wrapper on hides an absent directory (`FS_NOT_FOUND`) behind
 * the transport code, so callers such as the skill-root preflight cannot tell
 * "missing" from "unreadable". This mirrors the official `ExecHostFiles`
 * mapping for the one custom runner (`list`) that does not go through it.
 *
 * @param error - the value a run rejected with.
 * @param verb - the filesystem verb for the fallback diagnostic.
 * @param path - the requested remote path for the fallback diagnostic.
 * @param signal - cancellation signal of the operation.
 * @returns an `FsError` when the failure is a remote filesystem failure, else the original error.
 */
function normalizeRemoteFsError(error: unknown, verb: string, path: string, signal?: AbortSignal): unknown {
  if (signal?.aborted === true) return new FsError(`${verb} aborted`, "FS_ABORTED", error instanceof Error ? { cause: error } : undefined);
  if (!(error instanceof Error)) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return error;
  // Already a filesystem failure, or a policy the exec host could not enforce.
  if (code === "SANDBOX_UNAVAILABLE" || code.startsWith("FS_")) return error;
  if (code !== "EXEC_HOST_RUN_FAILED") return error;
  const remote = (error as Error & { remote?: { message?: unknown; code?: unknown } }).remote;
  const remoteCode = typeof remote?.code === "string" ? remote.code : "";
  const message = typeof remote?.message === "string" && remote.message.length > 0 ? remote.message : error.message;
  if (remoteCode === "SANDBOX_DENIED") return new FsError(message, "FS_SANDBOX_DENIED", { cause: error });
  if (remoteCode.startsWith("FS_")) return new FsError(message, remoteCode as FsErrorCode, { cause: error });
  return new FsError(`cannot ${verb} "${path}": ${error.message}`, "FS_IO_ERROR", { cause: error });
}

/**
 * Read-only remote workspace files for one registered WSL execution host.
 *
 * Reads and metadata go through `ExecHostFiles`; each operation first resolves
 * the requested path through the daemon and compares its physical target with
 * the workspace root's physical path, failing closed when a symlink resolves
 * outside the workspace. Listings still use one custom run so a link entry
 * keeps its `symlink` flag, and `runCommand` uses one custom run for the
 * search bridge.
 */
export class WslRemoteWorkspaceFiles {
  readonly handle: ExecHostHandle;
  readonly workspaceRoot: string;
  private readonly files: ExecHostFileOperations;
  private readonly listRun: ExecHostRunner<{ path: string; root: string }, { path: string; entries: WslRemoteFilesEntry[] }>;
  private readonly fingerprintRun: ExecHostRunner<{ path: string; root: string }, WslRemoteWatchFingerprint>;
  private readonly commandRun: ExecHostRunner<{ argv: string[]; cwd: string }, WslRemoteCommandResult>;
  private physicalRoot: string | undefined;
  private physicalRootPending: Promise<string> | undefined;

  /**
   * @param execHosts - official execution-host registry.
   * @param handleName - registered WSL execution-host handle.
   * @param workspaceRoot - WSL-native workspace root on that host.
   */
  constructor(execHosts: ExecHostRegistryLike, handleName: string, workspaceRoot: string) {
    const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
    if (root === undefined) throw new RangeError("exec-host-files: workspaceRoot is required");
    this.handle = execHosts.handle(handleName);
    this.workspaceRoot = root;
    this.files = execHostFilesFor(execHosts).files(this.handle);
    this.listRun = execHosts.define(async ({ path, root: targetRoot }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(targetRoot).catch(() => { throw Object.assign(new Error(`cannot list ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot list ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const entries = await env.files.listDir(target, env.signal);
      const rows: WslRemoteFilesEntry[] = [];
      for (const entry of entries) {
        // The daemon row describes a link's target; lstat the entry itself so
        // callers can skip links like upstream's readdir rule.
        const own = await env.fs.lstat(env.path.join(physical, entry.name)).catch(() => undefined);
        rows.push({
          name: entry.name,
          type: entry.type,
          ...(own?.isSymbolicLink() === true ? { symlink: true } : {}),
          ...(entry.size === undefined ? {} : { size: entry.size }),
          ...(entry.version === undefined ? {} : { version: String(entry.version) }),
        });
      }
      return { path: physical, entries: rows };
    }, { result: listingSchema });
    this.fingerprintRun = execHosts.define(async ({ path, root: targetRoot }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(targetRoot).catch(() => { throw Object.assign(new Error(`cannot watch ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot watch ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const info = await env.files.stat(target, env.signal);
      if (info === undefined) {
        return { path: physical, exists: false, fingerprint: `missing:${physical}` };
      }
      const entryType = info.type === "file" || info.type === "directory" ? info.type : "other";
      const head = info.version !== undefined
        ? `remote:${String(info.version)}:${physical}`
        : `remote:${entryType}:${info.size === undefined ? "-" : String(info.size)}:${physical}`;
      if (entryType !== "directory") {
        return { path: physical, exists: true, type: entryType, fingerprint: head };
      }
      const entries = await env.files.listDir(target, env.signal);
      const rows: string[] = [];
      for (const entry of entries) {
        const own = await env.fs.lstat(env.path.join(physical, entry.name)).catch(() => undefined);
        rows.push([
          entry.name,
          entry.type,
          own?.isSymbolicLink() === true ? "link" : "entry",
          entry.size === undefined ? "-" : String(entry.size),
          entry.version === undefined ? "-" : String(entry.version),
        ].join("\0"));
      }
      rows.sort();
      let h1 = 0x811c9dc5;
      let h2 = 5381;
      let totalLen = 0;
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i] ?? "";
        totalLen += row.length + 1;
        for (let j = 0; j < row.length; j += 1) {
          const ch = row.charCodeAt(j);
          h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
          h2 = (Math.imul(h2, 33) ^ ch) >>> 0;
        }
        h1 = Math.imul(h1 ^ 10, 0x01000193) >>> 0;
        h2 = (Math.imul(h2, 33) ^ 10) >>> 0;
      }
      return {
        path: physical,
        exists: true,
        type: entryType,
        fingerprint: `dir:${head}:${String(rows.length)}:${String(totalLen)}:${h1.toString(16)}:${h2.toString(16)}`,
      };
    }, { result: fingerprintSchema });
    this.commandRun = execHosts.define(async ({ argv, cwd }, env) => {
      const result = await env.exec(argv, { cwd });
      return {
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
      };
    }, { result: commandSchema });
  }

  /**
   * @param verb - the operation named in abort diagnostics.
   * @param signal - caller cancellation.
   * @returns the abort refusal.
   */
  private abortError(verb: string, cause?: unknown): FsError {
    return new FsError(`${verb} aborted`, "FS_ABORTED", cause instanceof Error ? { cause } : undefined);
  }

  /**
   * Run one operation, turning an abort that lands before or during it into
   * the peer's `FS_ABORTED` refusal (the registry itself may throw a bare
   * `AbortError` for an already-aborted signal).
   *
   * @param verb - the operation verb.
   * @param signal - cancellation signal.
   * @param run - the operation body.
   * @returns the operation's result.
   */
  private async guarded<T>(verb: string, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw this.abortError(verb);
    try {
      return await run();
    } catch (error) {
      if (signal.aborted) throw this.abortError(verb, error);
      throw error;
    }
  }

  /**
   * The physical workspace root the daemon resolves for this workspace.
   *
   * @param verb - the operation named in a failure diagnostic.
   * @param path - the requested path named in a failure diagnostic.
   * @param signal - caller cancellation.
   * @returns the physical workspace root.
   */
  private async rootPath(verb: string, path: string, signal: AbortSignal): Promise<string> {
    if (this.physicalRoot !== undefined) return this.physicalRoot;
    let pending = this.physicalRootPending;
    if (pending === undefined) {
      pending = (async () => {
        const target = await this.files.resolve(this.workspaceRoot, {});
        const info = await this.files.stat(target);
        if (info === undefined || info.type !== "directory") throw new Error("workspace root is missing or not a directory");
        return this.files.processPath(target);
      })();
      this.physicalRootPending = pending;
      void pending.then((root) => {
        this.physicalRoot = root;
        if (this.physicalRootPending === pending) this.physicalRootPending = undefined;
      }, () => {
        if (this.physicalRootPending === pending) this.physicalRootPending = undefined;
      });
    }
    try {
      return await pending;
    } catch (error) {
      if (signal.aborted) throw this.abortError(verb, error);
      throw new FsError(`cannot ${verb} ${JSON.stringify(path)}: workspace root cannot be resolved`, "FS_IO_ERROR", error instanceof Error ? { cause: error } : undefined);
    }
  }

  /**
   * Resolve one lexical path and refuse a physical target outside the
   * workspace root.
   *
   * @param path - remote absolute or workspace-relative path.
   * @param signal - cancellation.
   * @param verb - the operation verb for diagnostics.
   * @returns the normalized request path, resolved target and physical path.
   */
  private async contained(path: string, signal: AbortSignal, verb: string): Promise<{ remotePath: string; target: Awaited<ReturnType<ExecHostFileOperations["resolve"]>>; physical: string }> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    const physicalRoot = await this.rootPath(verb, remotePath, signal);
    const target = await this.files.resolve(remotePath, { signal });
    const physical = this.files.processPath(target);
    if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) {
      throw new FsError(`cannot ${verb} ${JSON.stringify(remotePath)}: it resolves outside the workspace`, "FS_IO_ERROR");
    }
    return { remotePath, target, physical };
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async listDirectory(path: string, signal: AbortSignal): Promise<{ path: string; entries: WslRemoteFilesEntry[] }> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      return await this.listRun(this.handle, { path: remotePath, root: this.workspaceRoot }, {
        signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
    } catch (error) {
      throw normalizeRemoteFsError(error, "list", remotePath, signal);
    }
  }

  /**
   * Capture a compact metadata fingerprint for a remote file or directory in
   * one daemon RPC (used by the Layer B watch polling fallback).
   *
   * @param path - remote absolute or workspace-relative path.
   * @param signal - cancellation.
   */
  async watchFingerprint(path: string, signal: AbortSignal): Promise<WslRemoteWatchFingerprint> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      return await this.fingerprintRun(this.handle, { path: remotePath, root: this.workspaceRoot }, {
        signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
    } catch (error) {
      throw normalizeRemoteFsError(error, "watch", remotePath, signal);
    }
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async statPath(path: string, signal: AbortSignal): Promise<{ path: string; exists: boolean; type?: "file" | "directory" | "other"; size?: number; version?: string }> {
    return this.guarded("stat", signal, async () => {
      const { target, physical } = await this.contained(path, signal, "stat");
      const info = await this.files.stat(target, signal);
      if (info === undefined) return { path: physical, exists: false };
      return {
        path: physical,
        exists: true,
        type: info.type,
        ...(info.size === undefined ? {} : { size: Number(info.size) }),
        ...(info.version === undefined ? {} : { version: String(info.version) }),
      };
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async lstatPath(path: string, signal: AbortSignal): Promise<{ path: string; exists: boolean; type?: "file" | "directory" | "symlink" | "other"; size?: number; version?: string }> {
    return this.guarded("lstat", signal, async () => {
      const { remotePath } = await this.contained(path, signal, "lstat");
      const info = await this.files.lstat(remotePath, { cwd: this.workspaceRoot }, signal);
      if (info === undefined) return { path: remotePath, exists: false };
      return {
        path: remotePath,
        exists: true,
        type: info.type,
        ...(info.size === undefined ? {} : { size: Number(info.size) }),
        ...(info.version === undefined ? {} : { version: String(info.version) }),
      };
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
  async readText(path: string, options: { maxBytes: number; signal: AbortSignal }): Promise<WslRemoteTextResult> {
    return this.guarded("read", options.signal, async () => {
      const { physical } = await this.contained(path, options.signal, "read");
      const result = await this.files.readRegular(physical, { signal: options.signal, streamMinSize: options.maxBytes + 1 });
      if (result.status === "absent") return { kind: "missing" as const, path: physical };
      if (result.status !== "file") {
        if (result.info.type !== "file") return { kind: "not-file" as const, path: physical, type: result.info.type };
        return { kind: "too-large" as const, path: physical, size: Number(result.info.size) };
      }
      const size = Buffer.byteLength(result.content, "utf8");
      if (size > options.maxBytes) return { kind: "too-large" as const, path: physical, size };
      return { kind: "text" as const, path: physical, text: result.content };
    });
  }

  /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
  async readBytes(path: string, options: { maxBytes: number; signal: AbortSignal }): Promise<{ path: string; bytes: Uint8Array }> {
    return this.guarded("read", options.signal, async () => {
      const { target, physical } = await this.contained(path, options.signal, "read");
      const bytes = await this.files.readBytes(target, options.signal, options.maxBytes);
      return { path: physical, bytes };
    });
  }

  /**
   * Read one byte window `[offset, offset + length)` of a remote regular file
   * without reading the whole file or failing `FS_TOO_LARGE` on a large file.
   * The window is clamped at EOF and empty when `offset` is at or past EOF.
   *
   * @param path - remote absolute or workspace-relative path.
   * @param options - window offset, length and cancellation.
   */
  async readByteRange(path: string, options: { offset: number; length: number; signal: AbortSignal }): Promise<{ path: string; bytes: Uint8Array }> {
    return this.guarded("read", options.signal, async () => {
      if (!Number.isSafeInteger(options.offset) || !Number.isSafeInteger(options.length) || options.offset < 0 || options.length < 0) {
        throw new FsError(`cannot read ${JSON.stringify(path)}: byte range offset and length must be non-negative safe integers`, "FS_IO_ERROR");
      }
      const { target, physical } = await this.contained(path, options.signal, "read");
      const bytes = await this.files.readByteRange(target, { offset: options.offset, length: options.length }, options.signal);
      return { path: physical, bytes };
    });
  }

  /**
   * Run one read-only command inside this workspace root (used by the
   * workspace-files ripgrep search bridge).
   *
   * @param argv - program and arguments inside the WSL distro.
   * @param cwd - absolute or workspace-relative remote working directory.
   * @param options - cancellation.
   * @returns collected daemon output and exit facts.
   */
  async runCommand(argv: readonly string[], cwd: string, options: { signal: AbortSignal }): Promise<WslRemoteCommandResult> {
    if (argv.length === 0 || argv.some((part) => typeof part !== "string" || part.includes("\0"))) {
      throw new RangeError("exec-host-files: command argv must be non-empty NUL-free strings");
    }
    const remoteCwd = resolveWslWorkspaceFilePath(this.workspaceRoot, cwd);
    return this.commandRun(this.handle, { argv: [...argv], cwd: remoteCwd }, {
      signal: options.signal,
      sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
    });
  }
}
