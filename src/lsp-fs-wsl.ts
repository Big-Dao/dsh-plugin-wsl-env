/**
 * Scoped `fs` provider for the Layer B WSL LSP isolation group.
 *
 * The upstream `@deepseek-ai/dsh-lsp-stdio` provider reads source files and
 * canonicalizes workspaces through `ctx.fs`, and launches language servers
 * through `ctx.subprocess`; both must serve the same execution world. This
 * adapter is mounted only inside the `wsl-exec-host` preset's isolated LSP
 * group, so the root filesystem service stays untouched:
 *
 * - A remote-workspace placeholder root (or a file below it) maps to the WSL
 *   host and Linux path recorded in its marker.
 * - Targets are identified by their `\\wsl.localhost\<distro>\...` key so the
 *   sibling subprocess adapter can select the same distro for a language
 *   server process; file URIs and process paths use the distro's POSIX form.
 * - Reads go through `WslRemoteWorkspaceFiles` (exec-host daemon, read-only,
 *   physical workspace containment); writes are not implemented because LSP
 *   queries are read-only.
 * - Non-WSL hosts, unreadable markers, and paths outside any known workspace
 *   fail closed instead of falling back to the Windows filesystem.
 *
 * @module dsh-plugin-wsl-env/lsp-fs-wsl
 */

import { posix } from "node:path";
import z from "@deepseek-ai/schemastery";
import { FsError, FsTargetKey, FsVersion } from "@deepseek-ai/dsh-fs";
import type { FileSystem, FsErrorCode, FsInfo, FsTarget } from "@deepseek-ai/dsh-fs";
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import { environmentSnapshot } from "./environment-watch.js";
import { isDeniedReadPath } from "./deny-reads.js";
import { WslRemoteWorkspaceFiles } from "./exec-host-files.js";
import {
  currentWslLspContext,
  prepareWslLspConfinement,
  resolveLspWslPath,
  type ResolvedWslLspConfinement,
  type WslLspEnvironmentPolicy,
} from "./lsp-confinement.js";
import { isWslUnc, linuxPathContains, posixToUnc, uncToPosix, isPosixAbsolute } from "./paths.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore, type RemoteWorkspaceMarker } from "./remote-workspace-files.js";

/** Loader row identity. */
export const name = "lsp-fs-wsl";
/** Optional services read lazily: execHosts, exec-host registry; no eager injections. */
export const inject: string[] = [];
/** @param ctx - isolated preset context. @param config - remote placeholder store. */
export const Config = z.object({ remoteWorkspaceStore: z.string().default("") });

/** Configuration slice this row reads. */
export interface WslLspFsConfig {
  remoteWorkspaceStore: string;
}

interface RootRecord {
  readonly handle: string;
  readonly distro: string;
  readonly root: string;
}

/** Build a POSIX `file:` URI independent of the harness host's platform. */
export function linuxFileUrl(linuxPath: string): string {
  const normalized = posix.normalize(linuxPath);
  const encoded = normalized.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  return `file://${encoded.startsWith("/") ? "" : "/"}${encoded}`;
}

function isWslHost(ctx: Context, host: string): boolean {
  if (/^wsl-/iu.test(host)) return true;
  try {
    return environmentSnapshot(ctx as { get?: (name: string) => unknown }).confinedHandles?.includes(host) === true;
  } catch {
    return false;
  }
}

function resolveDistro(ctx: Context, handle: string): string {
  try {
    const registry = (ctx as { get?: (name: string) => unknown }).get?.("execHosts") as
      | { get?: (value: string) => { displayName?: unknown } | undefined; list?: () => Array<{ handle?: unknown; displayName?: unknown }> }
      | undefined;
    const entry = registry?.get?.(handle) ?? registry?.list?.()?.find((item) => String(item.handle) === handle);
    const display = typeof entry?.displayName === "string" ? entry.displayName.trim() : "";
    if (display.length > 0 && !/\s/u.test(display)) return display;
  } catch {
    // Fall through to the handle convention.
  }
  return distroFromWslHandle(handle);
}

const WORKTREE_RELATIVE_RE = /(?:^|\/)\.agents\/worktrees\/[^/]+$/u;

/**
 * FileSystem subset consumed by `@deepseek-ai/dsh-lsp-stdio`. It deliberately
 * omits write operations: the LSP tool is read-only.
 */
export class WslLspFileSystem {
  private readonly ctx: Context;
  private readonly config: WslLspFsConfig;
  private readonly roots: RootRecord[] = [];
  private readonly clients = new Map<string, WslRemoteWorkspaceFiles>();
  /** Test hook: override the in-distro `denyReads` probe runner. */
  probeDenyReads?: (argv: string[]) => Promise<string>;
  /** Test hook: override the in-distro `socketIsolation` probe runner. */
  probeSockets?: (argv: string[]) => Promise<string>;

  constructor(ctx: Context, config: WslLspFsConfig) {
    this.ctx = ctx;
    this.config = config;
  }

  private serviceOf<T>(serviceName: string): T | undefined {
    const lookup = (this.ctx as { get?: (key: string) => unknown }).get;
    if (typeof lookup !== "function") return undefined;
    try {
      return lookup.call(this.ctx, serviceName) as T | undefined;
    } catch {
      return undefined;
    }
  }

  private async ensureConfinement(distro: string, signal?: AbortSignal): Promise<ResolvedWslLspConfinement> {
    const policy = this.serviceOf<WslLspEnvironmentPolicy>("wslEnvironmentPolicy");
    try {
      return await prepareWslLspConfinement({
        wslPath: resolveLspWslPath(undefined, policy),
        distro,
        policy,
        signal,
        ...(this.probeDenyReads === undefined ? {} : { runDenyReads: this.probeDenyReads }),
        ...(this.probeSockets === undefined ? {} : { runSockets: this.probeSockets }),
      });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw new FsError(
        `WSL LSP confinement failed: ${error instanceof Error ? error.message : String(error)}`,
        "FS_IO_ERROR",
        error instanceof Error ? { cause: error } : undefined,
      );
    }
  }

  private assertNotDenied(linuxPath: string, confinement: ResolvedWslLspConfinement): void {
    if (isDeniedReadPath(linuxPath, confinement.denyMasks)) {
      throw new FsError(`cannot read ${JSON.stringify(linuxPath)}: hidden by denyReads`, "FS_READ_DENIED" as FsErrorCode);
    }
  }

  private registerRoot(handle: string, root: string): RootRecord {
    const normalizedRoot = posix.normalize(root);
    if (!isPosixAbsolute(normalizedRoot)) {
      throw new FsError(`LSP workspace root is not a WSL POSIX path: ${JSON.stringify(root)}`, "FS_IO_ERROR");
    }
    const distro = resolveDistro(this.ctx, handle);
    if (distro.length === 0 || !isWslHost(this.ctx, handle)) {
      throw new FsError(`LSP filesystem only serves WSL execution hosts; ${JSON.stringify(handle)} is not a WSL host`, "FS_IO_ERROR");
    }
    const existing = this.roots.find((record) => record.handle === handle && record.root === normalizedRoot);
    if (existing !== undefined) return existing;
    const record: RootRecord = { handle, distro, root: normalizedRoot };
    this.roots.push(record);
    return record;
  }

  private mapLocal(localPath: string, signal?: AbortSignal, asWorkspaceRoot = false): { record: RootRecord; linuxPath: string } | undefined {
    const store = resolveRemoteWorkspaceStore(this.config.remoteWorkspaceStore);
    let mapped;
    try {
      mapped = mapRemoteWorkspaceLocalPathSync(store, localPath);
    } catch (error) {
      throw new FsError(
        `LSP cannot map remote workspace path ${JSON.stringify(localPath)}: ${error instanceof Error ? error.message : String(error)}`,
        "FS_IO_ERROR",
      );
    }
    if (mapped === undefined) return undefined;
    signal?.throwIfAborted();
    const remotePath = posix.normalize(mapped.remotePath);
    const callCtx = asWorkspaceRoot ? currentWslLspContext() : undefined;
    if (callCtx !== undefined && callCtx.handleId === mapped.host && typeof callCtx.hostCwd === "string" && isPosixAbsolute(callCtx.hostCwd)) {
      const activeCwd = posix.normalize(callCtx.hostCwd);
      const baseWorkspace = posix.normalize(callCtx.workspaceRoot ?? mapped.cwd);
      if (remotePath === baseWorkspace && activeCwd !== baseWorkspace) {
        const record = this.registerRoot(mapped.host, activeCwd);
        return { record, linuxPath: activeCwd };
      }
      if (remotePath === activeCwd && activeCwd !== posix.normalize(mapped.cwd)) {
        const record = this.registerRoot(mapped.host, activeCwd);
        return { record, linuxPath: activeCwd };
      }
    } else if (asWorkspaceRoot && mapped.relativePath.length > 0 && WORKTREE_RELATIVE_RE.test(mapped.relativePath)) {
      const record = this.registerRoot(mapped.host, remotePath);
      return { record, linuxPath: remotePath };
    }
    const record = this.registerRoot(mapped.host, mapped.cwd);
    return { record, linuxPath: remotePath };
  }

  private recordForLinuxPath(linuxPath: string, distro?: string): { record: RootRecord; linuxPath: string } | undefined {
    let best: RootRecord | undefined;
    for (const record of this.roots) {
      if (distro !== undefined && record.distro.toLowerCase() !== distro.toLowerCase()) continue;
      if (!linuxPathContains(linuxPath, record.root)) continue;
      if (best === undefined || record.root.length > best.root.length) best = record;
    }
    return best === undefined ? undefined : { record: best, linuxPath };
  }

  private targetFor(linuxPath: string, record: RootRecord): FsTarget {
    const normalized = posix.normalize(linuxPath);
    return {
      targetKey: FsTargetKey(posixToUnc(record.distro, normalized)),
      displayPath: normalized,
    };
  }

  private linuxOf(target: FsTarget): { linuxPath: string; distro: string } {
    const parsed = uncToPosix(String(target.targetKey));
    if (parsed === undefined) {
      throw new FsError(`LSP target is not a WSL path: ${JSON.stringify(target.displayPath)}`, "FS_IO_ERROR");
    }
    return { linuxPath: posix.normalize(parsed.linuxPath), distro: parsed.distro };
  }

  private clientFor(record: RootRecord): WslRemoteWorkspaceFiles {
    const key = `${record.handle}\0${record.root}`;
    const existing = this.clients.get(key);
    if (existing !== undefined) return existing;
    const execHosts = this.serviceOf<Pick<ExecHostRegistry, "define" | "handle">>("execHosts");
    if (execHosts === undefined || typeof execHosts.define !== "function" || typeof execHosts.handle !== "function") {
      throw new FsError("LSP filesystem cannot reach the WSL execution-host registry", "FS_IO_ERROR");
    }
    const client = new WslRemoteWorkspaceFiles(execHosts, record.handle, record.root);
    this.clients.set(key, client);
    return client;
  }

  private resolveLocation(input: string, cwd?: string, signal?: AbortSignal): { record: RootRecord; linuxPath: string } {
    signal?.throwIfAborted();
    const raw = String(input ?? "");
    if (raw.length === 0 || raw.includes("\0")) {
      throw new FsError(`LSP cannot resolve empty or NUL-containing path`, "FS_IO_ERROR");
    }
    if (isWslUnc(raw)) {
      const parsed = uncToPosix(raw);
      if (parsed === undefined) throw new FsError(`LSP cannot parse WSL path ${JSON.stringify(raw)}`, "FS_IO_ERROR");
      const found = this.recordForLinuxPath(posix.normalize(parsed.linuxPath), parsed.distro);
      if (found === undefined) {
        throw new FsError(`LSP path ${JSON.stringify(raw)} is outside any WSL remote workspace`, "FS_IO_ERROR");
      }
      return found;
    }
    if (isPosixAbsolute(raw) || /^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith("\\\\")) {
      const mappedLocal = this.mapLocal(raw, signal, cwd === undefined);
      if (mappedLocal !== undefined) return mappedLocal;
      if (isPosixAbsolute(raw)) {
        // An absolute Linux path is accepted only inside an already-mapped WSL
        // remote workspace root; anything else fails closed.
        const found = this.recordForLinuxPath(posix.normalize(raw));
        if (found !== undefined) return found;
      }
      throw new FsError(`LSP path ${JSON.stringify(raw)} is outside any WSL remote workspace`, "FS_IO_ERROR");
    }
    // A relative path resolves against the supplied cwd (a placeholder, UNC,
    // or POSIX workspace root).
    if (!isPosixAbsolute(raw)) {
      if (typeof cwd !== "string" || cwd.length === 0) {
        throw new FsError(`LSP cannot resolve relative path ${JSON.stringify(raw)} without a workspace`, "FS_IO_ERROR");
      }
      if (isWslUnc(cwd)) {
        const parsed = uncToPosix(cwd);
        if (parsed === undefined) throw new FsError(`LSP cannot parse WSL cwd ${JSON.stringify(cwd)}`, "FS_IO_ERROR");
        const joined = posix.normalize(posix.join(parsed.linuxPath, raw));
        const found = this.recordForLinuxPath(joined, parsed.distro);
        if (found === undefined) {
          throw new FsError(`LSP path ${JSON.stringify(raw)} escapes the WSL workspace`, "FS_IO_ERROR");
        }
        return found;
      }
      if (isPosixAbsolute(cwd)) {
        const base = posix.normalize(cwd);
        const foundBase = this.recordForLinuxPath(base);
        if (foundBase !== undefined) {
          const joined = posix.normalize(posix.join(base, raw));
          const found = this.recordForLinuxPath(joined, foundBase.record.distro);
          if (found === undefined) {
            throw new FsError(`LSP path ${JSON.stringify(raw)} escapes the WSL workspace`, "FS_IO_ERROR");
          }
          return found;
        }
      }
      const mappedCwd = this.mapLocal(cwd, signal, true);
      if (mappedCwd !== undefined) {
        const joined = posix.normalize(posix.join(mappedCwd.linuxPath, raw));
        const found = this.recordForLinuxPath(joined, mappedCwd.record.distro);
        if (found === undefined) {
          throw new FsError(`LSP path ${JSON.stringify(raw)} escapes the WSL workspace`, "FS_IO_ERROR");
        }
        return found;
      }
      throw new FsError(`LSP cwd ${JSON.stringify(cwd)} is not a WSL remote workspace`, "FS_IO_ERROR");
    }
    throw new FsError(`LSP path ${JSON.stringify(raw)} is not a WSL remote workspace path`, "FS_IO_ERROR");
  }

  async resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    const location = this.resolveLocation(path, opts?.cwd, opts?.signal);
    const confinement = await this.ensureConfinement(location.record.distro, opts?.signal);
    this.assertNotDenied(location.linuxPath, confinement);
    return this.targetFor(location.linuxPath, location.record);
  }

  processPath(target: FsTarget): string {
    return String(target.targetKey);
  }

  fileUrl(target: FsTarget): string {
    const { linuxPath } = this.linuxOf(target);
    return linuxFileUrl(linuxPath);
  }

  contains(parent: FsTarget, child: FsTarget): boolean {
    const left = this.linuxOf(parent);
    const right = this.linuxOf(child);
    if (left.distro.toLowerCase() !== right.distro.toLowerCase()) return false;
    return linuxPathContains(right.linuxPath, left.linuxPath);
  }

  async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    const { linuxPath, distro } = this.linuxOf(target);
    const found = this.recordForLinuxPath(linuxPath, distro);
    if (found === undefined) throw new FsError(`LSP target ${JSON.stringify(target.displayPath)} is outside any WSL workspace`, "FS_IO_ERROR");
    const confinement = await this.ensureConfinement(distro, signal);
    this.assertNotDenied(linuxPath, confinement);
    const info = await this.clientFor(found.record).statPath(linuxPath, signal ?? new AbortController().signal);
    if (typeof info.path === "string" && info.path.length > 0) this.assertNotDenied(info.path, confinement);
    if (!info.exists || info.type === undefined) return undefined;
    return {
      version: FsVersion(String(info.version ?? `${info.type}:${info.size ?? ""}`)),
      type: info.type,
      ...(info.size === undefined ? {} : { size: info.size }),
    };
  }

  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    const { linuxPath, distro } = this.linuxOf(target);
    const found = this.recordForLinuxPath(linuxPath, distro);
    if (found === undefined) throw new FsError(`LSP target ${JSON.stringify(target.displayPath)} is outside any WSL workspace`, "FS_IO_ERROR");
    const effectiveSignal = signal ?? new AbortController().signal;
    const confinement = await this.ensureConfinement(distro, effectiveSignal);
    this.assertNotDenied(linuxPath, confinement);
    let result;
    try {
      result = await this.clientFor(found.record).readText(linuxPath, { maxBytes: 64 * 1024 * 1024, signal: effectiveSignal });
    } catch (error) {
      if (error instanceof FsError) throw error;
      throw new FsError(
        `LSP could not read ${JSON.stringify(linuxPath)}: ${error instanceof Error ? error.message : String(error)}`,
        "FS_IO_ERROR",
        { cause: error },
      );
    }
    if (typeof result.path === "string" && result.path.length > 0) this.assertNotDenied(result.path, confinement);
    if (result.kind === "missing") throw new FsError(`cannot read ${JSON.stringify(linuxPath)}: not found`, "FS_NOT_FOUND");
    if (result.kind === "not-file") throw new FsError(`cannot read ${JSON.stringify(linuxPath)}: not a regular file`, "FS_NOT_REGULAR_FILE");
    if (result.kind === "too-large") throw new FsError(`cannot read ${JSON.stringify(linuxPath)}: file exceeds the LSP limit`, "FS_TOO_LARGE");
    const text = result.text;
    return (async function* () {
      yield text;
    })();
  }

  // Unsupported write/listing/watch operations fail closed explicitly so an
  // accidental local fallback is impossible if another consumer is mounted in
  // the isolated group.
  async readText(): Promise<string> {
    throw new FsError("the LSP WSL filesystem is read-only; use readText through streamText", "FS_IO_ERROR");
  }

  readBytes(): Promise<Uint8Array> {
    return Promise.reject(new FsError("the LSP WSL filesystem is read-only", "FS_IO_ERROR"));
  }

  async writeText(): Promise<never> {
    throw new FsError("the LSP WSL filesystem does not allow writes", "FS_IO_ERROR");
  }
}

/** Cast helper: only the seam methods used by lsp-stdio are implemented. */
export function createWslLspFileSystem(ctx: Context, config: WslLspFsConfig): FileSystem {
  return new WslLspFileSystem(ctx, config) as unknown as FileSystem;
}

/** Cordis row apply. */
export function apply(ctx: Context, config: WslLspFsConfig): void {
  ctx.provide("fs", createWslLspFileSystem(ctx, config));
}

export default class WslLspFsRow {
  static Config = Config;
  constructor(ctx: Context, config: WslLspFsConfig) {
    apply(ctx, config);
  }
}

/** Marker type re-export keeps the structural contract visible to tests. */
export type { RemoteWorkspaceMarker };
