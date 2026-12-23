/**
 * Read-only WSL workspace file adapter over the official exec-host protocol.
 *
 * Uses `ctx.execHosts.define` and the daemon-side `env.files` API available in
 * rc.4. rc.4 also ships an `ExecHostFiles` helper package (not installed in
 * this plugin's dev graph); this adapter keeps the narrower read-only,
 * workspace-contained surface and a zero-extra-peer implementation.
 * Every run is read-only and every request is contained under one validated
 * WSL-native workspace root — lexically on the origin, and again on the
 * daemon by the physical path, because a symlink inside the root can name a
 * file outside it and the daemon's read-only policy fences writes only.
 *
 * @module dsh-plugin-wsl-env/exec-host-files
 */

import { posix } from "node:path";
import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry, ExecHostRunner } from "@deepseek-ai/dsh-exec-host";
import { FsCodedError } from "./fsio-text.js";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { isPosixAbsolute, linuxPathContains } from "./paths.js";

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

const statSchema = zod.object({
  path: zod.string(),
  exists: zod.boolean(),
  type: zod.enum(["file", "directory", "other"]).optional(),
  size: zod.number().optional(),
  version: zod.string().optional(),
});

const pathInfoSchema = zod.object({
  path: zod.string(),
  exists: zod.boolean(),
  type: zod.enum(["file", "directory", "symlink", "other"]).optional(),
  size: zod.number().optional(),
  version: zod.string().optional(),
});

const textSchema = zod.union([
  zod.object({ kind: zod.literal("text"), path: zod.string(), text: zod.string() }),
  zod.object({ kind: zod.literal("missing"), path: zod.string() }),
  zod.object({ kind: zod.literal("not-file"), path: zod.string(), type: zod.string() }),
  zod.object({ kind: zod.literal("too-large"), path: zod.string(), size: zod.number() }),
]);

/** The connection's structured clone carries the bytes as a `Uint8Array`; no per-byte validation. */
const bytesSchema = zod.object({
  path: zod.string(),
  bytes: zod.instanceof(Uint8Array),
});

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
export type WslRemoteTextResult = zod.infer<typeof textSchema>;

/** Collected read-only command facts for remote workspace searches. */
export type WslRemoteCommandResult = zod.infer<typeof commandSchema>;

/**
 * Resolve a workspace-relative or absolute WSL path against a validated root
 * and refuse any path that lexically escapes the root. A symlink inside the
 * root can still name a file outside it; every daemon-side run of
 * {@link WslRemoteWorkspaceFiles} repeats the check on the physical path.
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
 * Unwrap an exec-host filesystem run back into the filesystem error the
 * daemon raised. The registry wraps every remote throw in an
 * `ExecHostError` (`EXEC_HOST_RUN_FAILED`) whose `remote.code` carries the
 * daemon's own code; passing that wrapper on hides an absent directory
 * (`FS_NOT_FOUND`) behind the transport code, so callers such as the
 * skill-root preflight cannot tell "missing" from "unreadable". Mirrors the
 * official `ExecHostFiles.runError` mapping.
 *
 * @param error - the value a run rejected with.
 * @param verb - the filesystem verb for the fallback diagnostic.
 * @param path - the requested remote path for the fallback diagnostic.
 * @param signal - cancellation signal of the operation.
 * @returns an `FsCodedError` when the failure is a remote filesystem failure, else the original error.
 */
function normalizeRemoteFsError(error: unknown, verb: string, path: string, signal?: AbortSignal): unknown {
  if (signal?.aborted === true) return new FsCodedError(`${verb} aborted`, "FS_ABORTED", error instanceof Error ? error : undefined);
  if (!(error instanceof Error)) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return error;
  // Already a filesystem failure, or a policy the exec host could not enforce.
  if (code === "SANDBOX_UNAVAILABLE" || code.startsWith("FS_")) return error;
  if (code !== "EXEC_HOST_RUN_FAILED") return error;
  const remote = (error as Error & { remote?: { message?: unknown; code?: unknown } }).remote;
  const remoteCode = typeof remote?.code === "string" ? remote.code : "";
  const message = typeof remote?.message === "string" && remote.message.length > 0 ? remote.message : error.message;
  if (remoteCode === "SANDBOX_DENIED") return new FsCodedError(message, "FS_SANDBOX_DENIED", error);
  if (remoteCode.startsWith("FS_")) {
    return new FsCodedError(message, remoteCode, error);
  }
  return new FsCodedError(`cannot ${verb} "${path}": ${error.message}`, "FS_IO_ERROR", error);
}

/**
 * Read-only remote workspace files for one registered WSL execution host.
 *
 * Each run carries the validated `root` and repeats a physical containment
 * guard: the registry serializes a run's function source into a `vm` context
 * on the daemon, where no module closure or helper is reachable, so the guard
 * is spelled out in every run. `env.files.resolve` reports physical
 * (`realpath`) target keys, which are compared against the physical root; an
 * unresolvable root or a target outside it fails closed as `FS_IO_ERROR`.
 */
export class WslRemoteWorkspaceFiles {
  readonly handle: ExecHostHandle;
  readonly workspaceRoot: string;
  private readonly listRun: ExecHostRunner<{ path: string; root: string }, { path: string; entries: WslRemoteFilesEntry[] }>;
  private readonly statRun: ExecHostRunner<{ path: string; root: string }, { path: string; exists: boolean; type?: "file" | "directory" | "other"; size?: number; version?: string }>;
  private readonly lstatRun: ExecHostRunner<{ path: string; root: string }, { path: string; exists: boolean; type?: "file" | "directory" | "symlink" | "other"; size?: number; version?: string }>;
  private readonly textRun: ExecHostRunner<{ path: string; maxBytes: number; root: string }, WslRemoteTextResult>;
  private readonly bytesRun: ExecHostRunner<{ path: string; maxBytes: number; root: string }, { path: string; bytes: Uint8Array }>;
  private readonly rangeRun: ExecHostRunner<{ path: string; offset: number; length: number; root: string }, { path: string; bytes: Uint8Array }>;
  private readonly commandRun: ExecHostRunner<{ argv: string[]; cwd: string }, WslRemoteCommandResult>;

  /**
   * @param execHosts - official execution-host registry.
   * @param handleName - registered WSL execution-host handle.
   * @param workspaceRoot - WSL-native workspace root on that host.
   */
  constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string, workspaceRoot: string) {
    const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
    if (root === undefined) throw new RangeError("exec-host-files: workspaceRoot is required");
    this.handle = execHosts.handle(handleName);
    this.workspaceRoot = root;
    this.listRun = execHosts.define(async ({ path, root }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(root).catch(() => { throw Object.assign(new Error(`cannot list ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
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
    this.statRun = execHosts.define(async ({ path, root }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(root).catch(() => { throw Object.assign(new Error(`cannot stat ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot stat ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const info = await env.files.stat(target, env.signal);
      if (info === undefined) return { path: physical, exists: false };
      return {
        path: physical,
        exists: true,
        type: info.type,
        ...(info.size === undefined ? {} : { size: info.size }),
        ...(info.version === undefined ? {} : { version: String(info.version) }),
      };
    }, { result: statSchema });
    this.lstatRun = execHosts.define(async ({ path, root }, env) => {
      // Resolve (which follows links) only to refuse a path whose physical
      // target leaves the root; the entry itself is then lstat unchanged.
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(root).catch(() => { throw Object.assign(new Error(`cannot lstat ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot lstat ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const info = await env.files.lstat(path, undefined, env.signal);
      if (info === undefined) return { path, exists: false };
      return {
        path,
        exists: true,
        type: info.type,
        ...(info.size === undefined ? {} : { size: info.size }),
        ...(info.version === undefined ? {} : { version: String(info.version) }),
      };
    }, { result: pathInfoSchema });
    this.textRun = execHosts.define(async ({ path, maxBytes, root }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(root).catch(() => { throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const info = await env.files.stat(target, env.signal);
      if (info === undefined) return { kind: "missing" as const, path: physical };
      if (info.type !== "file") return { kind: "not-file" as const, path: physical, type: info.type };
      if (info.size !== undefined && info.size > maxBytes) return { kind: "too-large" as const, path: physical, size: info.size };
      // Read at most maxBytes rather than the whole file the size probe
      // described: a file that grew in between reports too-large.
      let bytes: Uint8Array;
      try {
        bytes = await env.files.readBytes(target, env.signal, maxBytes);
      } catch (error) {
        if ((error as { code?: unknown }).code === "FS_TOO_LARGE") return { kind: "too-large" as const, path: physical, size: info.size ?? maxBytes + 1 };
        throw error;
      }
      if (bytes.subarray(0, 8192).includes(0)) throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: binary file`), { name: "FsError", code: "FS_NOT_TEXT" });
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch (invalid) {
        throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: invalid UTF-8 text`), { name: "FsError", code: "FS_NOT_TEXT", cause: invalid });
      }
      return { kind: "text" as const, path: physical, text };
    }, { result: textSchema });
    this.bytesRun = execHosts.define(async ({ path, maxBytes, root }, env) => {
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(root).catch(() => { throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const bytes = await env.files.readBytes(target, env.signal, maxBytes);
      return { path: physical, bytes };
    }, { result: bytesSchema });
    // `env.files.readBytes` has no offset parameter and `env.files` exposes no
    // `readByteRange`, so windowed reads open the physical path through
    // `env.fs.open` after the same physical containment check as `bytesRun` and
    // read at most `length` bytes starting at `offset` (clamped at EOF).
    this.rangeRun = execHosts.define(async ({ path, offset, length, root }, env) => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
        throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: byte range offset and length must be non-negative safe integers`), { name: "FsError", code: "FS_IO_ERROR" });
      }
      const target = await env.files.resolve(path, { signal: env.signal });
      const physical = String(env.files.processPath(target));
      const physicalRoot = await env.fs.realpath(root).catch(() => { throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: workspace root cannot be resolved`), { name: "FsError", code: "FS_IO_ERROR" }); });
      if (physicalRoot !== "/" && physical !== physicalRoot && !physical.startsWith(`${physicalRoot}/`)) throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: it resolves outside the workspace`), { name: "FsError", code: "FS_IO_ERROR" });
      const info = await env.files.stat(target, env.signal);
      if (info === undefined) throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: no such file`), { name: "FsError", code: "FS_NOT_FOUND" });
      if (info.type !== "file") throw Object.assign(new Error(`cannot read ${JSON.stringify(path)}: not a regular file`), { name: "FsError", code: "FS_NOT_REGULAR_FILE" });
      if (length === 0 || (info.size !== undefined && offset >= info.size)) return { path: physical, bytes: new Uint8Array(0) };
      const handle = await env.fs.open(physical, "r");
      try {
        const chunks: Uint8Array[] = [];
        let total = 0;
        let position = offset;
        while (total < length) {
          if (env.signal.aborted) throw Object.assign(new Error("read aborted"), { name: "FsError", code: "FS_ABORTED" });
          const buffer = new Uint8Array(Math.min(length - total, 65536));
          const result = await handle.read(buffer, 0, buffer.length, position);
          if (result.bytesRead === 0) break;
          chunks.push(buffer.subarray(0, result.bytesRead));
          total += result.bytesRead;
          position += result.bytesRead;
        }
        const bytes = new Uint8Array(total);
        let at = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, at);
          at += chunk.length;
        }
        return { path: physical, bytes };
      } finally {
        await handle.close().catch(() => {});
      }
    }, { result: bytesSchema });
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

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async statPath(path: string, signal: AbortSignal): Promise<{ path: string; exists: boolean; type?: "file" | "directory" | "other"; size?: number; version?: string }> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      return await this.statRun(this.handle, { path: remotePath, root: this.workspaceRoot }, {
        signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
    } catch (error) {
      throw normalizeRemoteFsError(error, "stat", remotePath, signal);
    }
  }

  /** @param path - remote absolute or workspace-relative path. @param signal - cancellation. */
  async lstatPath(path: string, signal: AbortSignal): Promise<{ path: string; exists: boolean; type?: "file" | "directory" | "symlink" | "other"; size?: number; version?: string }> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      return await this.lstatRun(this.handle, { path: remotePath, root: this.workspaceRoot }, {
        signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
    } catch (error) {
      throw normalizeRemoteFsError(error, "lstat", remotePath, signal);
    }
  }

  /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
  async readText(path: string, options: { maxBytes: number; signal: AbortSignal }): Promise<WslRemoteTextResult> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      return await this.textRun(this.handle, { path: remotePath, maxBytes: options.maxBytes, root: this.workspaceRoot }, {
        signal: options.signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
    } catch (error) {
      throw normalizeRemoteFsError(error, "read", remotePath, options.signal);
    }
  }

  /** @param path - remote absolute or workspace-relative path. @param options - byte cap and cancellation. */
  async readBytes(path: string, options: { maxBytes: number; signal: AbortSignal }): Promise<{ path: string; bytes: Uint8Array }> {
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      const result = await this.bytesRun(this.handle, { path: remotePath, maxBytes: options.maxBytes, root: this.workspaceRoot }, {
        signal: options.signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
      return { path: result.path, bytes: result.bytes };
    } catch (error) {
      throw normalizeRemoteFsError(error, "read", remotePath, options.signal);
    }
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
    const remotePath = resolveWslWorkspaceFilePath(this.workspaceRoot, path);
    try {
      const result = await this.rangeRun(this.handle, { path: remotePath, offset: options.offset, length: options.length, root: this.workspaceRoot }, {
        signal: options.signal,
        sandbox: { mode: "read-only", workspaceRoot: this.workspaceRoot },
      });
      return { path: result.path, bytes: result.bytes };
    } catch (error) {
      throw normalizeRemoteFsError(error, "read", remotePath, options.signal);
    }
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
