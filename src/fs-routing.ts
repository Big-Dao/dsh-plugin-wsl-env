/**
 * The root-plane filesystem with coordinate routing: targets under a
 * `\\wsl.localhost\<distro>` identity are served by the distro substrate
 * (the resident agent, on ext4); every other target — drive-letter paths,
 * the deployment cwd — is served by the host `LocalFileSystem` this class
 * extends, unchanged.
 *
 * ## Why a router, and why here
 *
 * The root `ctx.fs` is session-less: it cannot be switched per session the
 * way a preset's isolated `fs` can, so the two workspace kinds share one
 * backend — and the stock backend serves the distro workspace across the 9p
 * share, in its slow direction, with no usable change notifications. Routing
 * by coordinate makes every root consumer (the workspace-files change feed
 * among them) correct on both workspace kinds without per-consumer patches.
 *
 * The design note is `docs/root-fs-routing.md` (the operation routing table,
 * the intended behavior differences, and the dormant-root-fence rationale).
 *
 * ## What is intentionally not here
 *
 * No write fence: the root plane has no write consumers (the model's writes
 * ride the per-session preset filesystems, which enforce their own
 * containment — the distro side kernel-enforced). If a root-plane write
 * consumer appears, its fence rides with that consumer.
 *
 * This is a TypeScript source built to `lib/fs-routing.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/fs-routing
 */

import { isPosixAbsolute, isWslUnc, linuxMountToWindows, linuxPathContains, normalizeLinuxPath, posixToUnc, uncToPosix } from "./paths.js";
import { isAbsolute, join, posix } from "node:path";
import type { SocketIsolation } from "./socket-isolation.js";
import { PLUGIN_PROVIDER } from "./provider-marker.js";
import z from "@deepseek-ai/schemastery";
import { LocalFileSystem } from "@deepseek-ai/dsh-fs-local";
import { WslFileSystem } from "./wsl-filesystem.js";
import { FsCodedError } from "./fsio-text.js";
import { effectiveMaskWindowsDrive } from "./provider-common.js";
import type { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import type { FileSystem, FsDirEntry, FsEditRequest, FsErrorCode, FsInfo, FsPathInfo, FsTarget, FsVersion, FsWriteIntent } from "@deepseek-ai/dsh-fs";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { mountTakeover } from "./service-takeover.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { isDeniedReadPath } from "./deny-reads.js";
import { prepareWslLspConfinement, resolveLspWslPath, type WslLspEnvironmentPolicy } from "./lsp-confinement.js";
import { getCachedWslWatchRuntime, startAdaptiveRemotePoll, WslRemoteWatchPool } from "./remote-watch.js";
import { mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceFilesRouter, RemoteWorkspaceMarkerError, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";

/**
 * The 0.2.2-rc.1 patch/move parameter shapes, derived from the peer's abstract
 * surface so this file needs no dependency on `@deepseek-ai/dsh-fs-patch`.
 */
type PatchHunks = Parameters<FileSystem["patchText"]>[1];
type MoveFileOptions = Parameters<FileSystem["moveFile"]>[2];

/**
 * The router's config: the host backend's own knobs plus the distro knobs the
 * routed backend reads. The distro keys are `??`-defaulted, so a host-only
 * config stays valid.
 */
interface RoutingConfig {
  /** The host backend's base directory. */
  cwd?: string;
  /** The host backend's overwrite-diff byte bound. */
  diffBasisMaxBytes?: number;
  /**
   * The distro mode for routed targets: empty/`"auto"` follows each target's
   * UNC distro, `"default"` forces WSL's default, and an explicit name pins.
   */
  distro?: string;
  /** The `wsl.exe` path, used only to resolve the default distro. */
  wslPath?: string;
  /** The routed backend's default workdir. */
  distroCwd?: string;
  /** Whether the routed backend fences mutations by `ctx.sandboxPolicy`. */
  sandbox?: boolean;
  /** The interop stance; `visible` or unset leaves `/mnt` untouched. */
  interopVisibility?: "visible" | "masked" | "disabled";
  /** Which socket surfaces the routed backend's confined resident cannot reach. */
  socketIsolation?: SocketIsolation;
  /** Whether the routed backend refuses paths outside the distro. */
  restrictToDistro?: boolean;
  /** How deep the in-distro watch scan walks. */
  watchMaxDepth?: number;
  /** Official remote-workspace placeholder store; empty disables remote file routing. */
  remoteWorkspaceStore?: string;
}

/** Stable metadata token for a remote-workspace file at the read-only seam. */
function remoteVersion(path: string, type?: string, size?: number, version?: string): FsVersion {
  return (version !== undefined ? `remote:${version}:${path}` : `remote:${type ?? "missing"}:${size ?? "-"}:${path}`) as FsVersion;
}

/**
 * Give a peer-free remote filesystem refusal the peer's `FsError` identity at
 * the provider boundary; callers of `ctx.fs` route on that dialect.
 *
 * @param error - the value a remote file operation rejected with.
 * @returns the peer-facing error.
 */
function asPeerFsError(error: unknown): unknown {
  if (error instanceof FsError) return error;
  if (error instanceof FsCodedError) {
    return new FsError(error.message, error.code as FsErrorCode, { cause: error });
  }
  // Placeholder markers are local metadata failures, not peer FsErrors: they
  // must still close as FS_IO_ERROR on every ctx.fs file surface. Match by
  // class identity or name so a cross-realm marker failure also matches.
  if (error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError")) {
    const cause = error instanceof Error ? error : new Error(String(error));
    const coded = new FsCodedError(cause.message, "FS_IO_ERROR", cause);
    return new FsError(coded.message, coded.code as FsErrorCode, { cause: coded });
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.startsWith("FS_") && (error.name === "FsCodedError" || error.name === "FsError")) {
      return new FsError(error.message, code as FsErrorCode, { cause: error });
    }
    // Sandbox confinement unavailability is an environment policy failure the
    // exec-host layer deliberately passes through unchanged.
    if (code === "SANDBOX_UNAVAILABLE") return error;
    const coded = new FsCodedError(error.message || "remote workspace file operation failed", "FS_IO_ERROR", error);
    return new FsError(coded.message, "FS_IO_ERROR", { cause: coded });
  }
  return error;
}

/** Await one remote file operation, mapping its peer-free refusal to `FsError`. */
async function peerFs<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw asPeerFsError(error);
  }
}

/**
 * Whether a distro target contains another, comparing BOTH the distro
 * coordinate and the normalized Linux path. A child in another distro's
 * share is never contained, even when its Linux spelling is a prefix match —
 * the textual check this replaces said yes there.
 *
 * @param parentKey - the parent's UNC identity.
 * @param childKey - the child's UNC identity.
 * @returns true when the child is the parent or lies under it in the same distro.
 */
export function distroContains(parentKey: string, childKey: string): boolean {
  const parent = uncToPosix(parentKey);
  const child = uncToPosix(childKey);
  if (parent === undefined || child === undefined) return false;
  if (parent.distro.toLowerCase() !== child.distro.toLowerCase()) return false;
  const base = normalizeLinuxPath(parent.linuxPath);
  const full = normalizeLinuxPath(child.linuxPath);
  return linuxPathContains(full, base);
}

export function targetIsDistro(targetKey: string): boolean {
  return isWslUnc(targetKey);
}

/**
 * Whether a raw path-or-cwd input names the distro (used by the operations
 * that take paths before a target exists: resolve, lstat).
 *
 * A UNC names the distro on every host. On a Windows host a POSIX absolute
 * path is the displayPath coordinate of a distro path — the host would
 * resolve it against the process drive (`C:\home\...`), a different space —
 * so it routes to the distro too. On a POSIX host the same spelling is an
 * ordinary host path and stays with the host backend.
 *
 * @param value - a path in any coordinate system, or undefined.
 * @param platform - the host platform; defaults to this process's.
 * @returns true when the input names a distro path.
 */
export function inputIsDistro(value: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (value === undefined) return false;
  if (isWslUnc(value)) return true;
  return platform === "win32" && isPosixAbsolute(value);
}

/**
 * Whether a raw path is explicitly in the Windows host's coordinate system,
 * independent of the working directory: a drive-letter path or a non-WSL UNC
 * share. A mapped WSL drive (`Z:\home\…`) is such a host path even when the
 * Session's working directory is a distro UNC; sending it to the Linux
 * backend would ask the distro to resolve a drive letter it cannot see.
 *
 * @param value - a path in any coordinate system, or undefined.
 * @param platform - the host platform; defaults to this process's.
 * @returns true for an explicit host drive or foreign UNC path.
 */
export function inputIsExplicitHostPath(value: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof value !== "string" || value.length === 0 || inputIsDistro(value, platform)) return false;
  return /^[A-Za-z]:[\\/]/u.test(value) || /^[\\/]{2}/u.test(value);
}

/**
 * Choose the backend for a raw path or a relative path under `cwd`.
 *
 * An explicit distro path wins, and an explicit host path wins over a distro
 * `cwd`; only a relative path inherits its working directory's world. This is
 * the resolve/lstat routing rule; resolved targets continue to follow their
 * `targetKey`.
 *
 * @param path - caller-supplied path.
 * @param cwd - optional caller-supplied base directory.
 * @param platform - host platform, injectable for tests.
 * @returns true when the distro backend must serve the call.
 */
export function rawPathRoutesToDistro(path: string | undefined, cwd: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (inputIsDistro(path, platform)) return true;
  if (inputIsExplicitHostPath(path, platform)) return false;
  return inputIsDistro(cwd, platform);
}

/**
 * The root-plane filesystem with coordinate routing.
 *
 * The distro backend is built lazily on the first routed target, sharing this
 * context (the root `sandboxPolicy` service provides the deployment default
 * mode the distro side reports through `sandboxMode`).
 */
export class WslRoutingFileSystem extends LocalFileSystem {
  /** Brand for the in-app takeover report; see `provider-marker`. */
  get [PLUGIN_PROVIDER](): "fs" {
    return "fs";
  }

  static Config: z<RoutingConfig> = z.intersect([
    LocalFileSystem.Config,
    z.object({
      distro: z.string().default(""),
      wslPath: z.string().default("wsl.exe"),
      distroCwd: z.string().default(""),
      sandbox: z.boolean().default(true),
      interopVisibility: z.union(["visible", "masked", "disabled"]),
      socketIsolation: z.union(["off", "session-bus", "strict"]).default("off"),
      restrictToDistro: z.boolean().default(true),
      watchMaxDepth: z.natural().default(0),
      remoteWorkspaceStore: z.string().default(""),
    }),
  ]);
  /**
   * The routed backend's constructor reads the deployment default mode from
   * `ctx.sandboxPolicy`, exactly as the shipped `fs-sandbox` row this class
   * replaces does. The service is provided by a sibling row, not an ancestor,
   * so the fiber must declare the dependency; without it the lazy backend
   * construction fails with "cannot get property sandboxPolicy without inject".
   */
  static inject = ["sandboxPolicy"];

  /**
   * The lazy distro backend, built on first routed use, typed as the concrete
   * class: these routing calls are that class's own surface, and the
   * `processPathFromHostPath` seam it once could not satisfy (async against the
   * peer interface's synchronous contract) is closed — the backend maps
   * synchronously now, from what it already knows.
   *
   * Plain fields on purpose: cordis invokes a service method with a shadow
   * receiver (the traceable proxy `ReflectService` builds), and `#private`
   * members do not cross it — every routed root call then fails with "Cannot
   * read private member #distro from an object whose class did not declare it".
   * The host backend this class extends keeps its own state plain (`config`,
   * `locks`) for the same reason.
   */
  private distroBackend: WslFileSystem | undefined;
  /** The distro knobs, verbatim from the row config. */
  private distroConfig: { distro: string, wslPath: string, cwd: string, diffBasisMaxBytes: number | undefined, sandbox: boolean, maskWindowsDrive: boolean, socketIsolation: SocketIsolation, restrictToDistro: boolean, watchMaxDepth: number, sessionSandbox: boolean, remoteWorkspaceStore: string };
  /**
   * The context this router was constructed with. `this.ctx` inside a method is
   * the CALLER's context (cordis re-binds it for dependency tracing), so the
   * backend's scope must not be derived from it: the first routed call may come
   * from any consumer fiber.
   */
  private routeContext: Context;
  /** Official remote-workspace store; empty leaves root-plane reads local. */
  private remoteWorkspaceStore: string;
  /** Lazy router for local placeholder paths that stand for a remote WSL workspace. */
  private remoteFiles: RemoteWorkspaceFilesRouter | undefined;
  /** Registry identity used to build {@link remoteFiles}; a reload creates a new router. */
  private remoteFilesRegistry: unknown;
  /** Multiplexed in-distro Node `fs.watch` pool for Layer B remote placeholders. */
  private remoteWatchPool: WslRemoteWatchPool | undefined;

  /**
   * @param ctx - the cordis context.
   * @param config - the row config, host knobs plus distro knobs.
   */
  constructor(ctx: Context, config: RoutingConfig) {
    super(ctx, config);
    this.routeContext = ctx;
    this.remoteWorkspaceStore = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    this.distroConfig = {
      distro: config.distro ?? "",
      wslPath: config.wslPath ?? "wsl.exe",
      cwd: config.distroCwd ?? "",
      diffBasisMaxBytes: config.diffBasisMaxBytes,
      sandbox: config.sandbox ?? true,
      maskWindowsDrive: effectiveMaskWindowsDrive(config),
      socketIsolation: config.socketIsolation ?? "off",
      restrictToDistro: config.restrictToDistro ?? true,
      watchMaxDepth: config.watchMaxDepth ?? 0,
      remoteWorkspaceStore: config.remoteWorkspaceStore ?? "",
      // The root router is app-level, not session-owned: its backend must not
      // acquire a session runtime (that would live for the app, not the
      // session). Preset-scoped `wsl-fs` is the owner of the session runtime.
      sessionSandbox: false,
    };
    if (typeof ctx.effect === "function") {
      ctx.effect(() => () => this.disposeRemoteWatchers().catch(() => {}), "fs-routing remote watchers");
    }
  }

  /** Close any active Layer B multiplexed remote watch hubs. */
  async disposeRemoteWatchers(): Promise<void> {
    const pool = this.remoteWatchPool;
    this.remoteWatchPool = undefined;
    if (pool !== undefined) await pool.dispose();
  }

  /** The distro backend for routed targets, built on first use. */
  distro(): WslFileSystem {
    // The backend is a `Service` that registers itself as `fs`. Constructing it
    // with this router's own context would collide with the router's
    // registration ("service fs has been registered"), so it gets a scope of its
    // own: the backend is used directly through this field, never resolved as
    // the context's `fs`. Isolation re-keys only `fs`; `sandboxPolicy`, which
    // the backend reads, still resolves from the parent scope.
    return (this.distroBackend ??= new WslFileSystem(this.routeContext.isolate("fs"), this.distroConfig));
  }

  /** Lazy remote-workspace router once both the store config and exec-host registry exist. */
  private remoteWorkspaceFiles(): RemoteWorkspaceFilesRouter | undefined {
    const registry = this.routeContext.get("execHosts") as { define?: unknown; handle?: unknown } | undefined;
    if (registry === undefined || typeof registry.define !== "function" || typeof registry.handle !== "function") return undefined;
    if (this.remoteFilesRegistry !== registry || this.remoteFiles === undefined) {
      this.remoteFiles = new RemoteWorkspaceFilesRouter(registry as never, this.remoteWorkspaceStore);
      this.remoteFilesRegistry = registry;
    }
    return this.remoteFiles;
  }

  /** Read-only refusal for writes aimed at a local placeholder of a remote workspace. */
  private async refuseRemoteMutation(target: FsTarget): Promise<void> {
    const router = this.remoteWorkspaceFiles();
    if (router === undefined) return;
    if (await peerFs(router.resolve(String(target.targetKey))) !== undefined) {
      throw new FsError(`"${target.displayPath}" is a read-only WSL remote workspace; mutate it through the execution-host file tools`, "FS_PERMISSION_DENIED");
    }
  }

  /** Resolve the WSL distro name for a registered execution-host handle. */
  private resolveRemoteDistro(host: string): string {
    const inferred = distroFromWslHandle(host);
    if (inferred.length > 0) return inferred;
    const execHosts = this.routeContext?.get?.("execHosts") as { get?: (handle: string) => { displayName?: unknown } | undefined } | undefined;
    const display = execHosts?.get?.(host)?.displayName;
    if (typeof display === "string" && display.trim().length > 0 && !/\s/u.test(display.trim())) {
      return display.trim();
    }
    return "";
  }

  /** Read the optional `wslEnvironmentPolicy` published by `environment-wsl-config`. */
  private remoteWatchPolicy(): (WslLspEnvironmentPolicy & { readonly sandboxMode?: string; readonly confined?: boolean }) | undefined {
    const lookup = this.routeContext?.get;
    if (typeof lookup !== "function") return undefined;
    try {
      const value = lookup.call(this.routeContext, "wslEnvironmentPolicy");
      return value !== null && typeof value === "object"
        ? value as WslLspEnvironmentPolicy & { readonly sandboxMode?: string; readonly confined?: boolean }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Translate a Layer B placeholder cwd to its real WSL UNC cwd for POSIX inputs. */
  private remotePlaceholderUncCwd(cwd: string | undefined): string | undefined {
    if (cwd === undefined || isWslUnc(cwd) || this.remoteWorkspaceStore.length === 0) return undefined;
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(this.remoteWorkspaceStore, cwd);
      if (mapped === undefined) return undefined;
      const distro = this.resolveRemoteDistro(mapped.host);
      return distro.length > 0 ? posixToUnc(distro, mapped.remotePath) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * @param path - the requested path.
   * @param opts - the resolve options.
   */
  async resolve(path: string, opts?: { cwd?: string, signal?: AbortSignal }) {
    if (rawPathRoutesToDistro(path, opts?.cwd)) {
      const uncCwd = this.remotePlaceholderUncCwd(opts?.cwd);
      return (await this.distro()).resolve(path, uncCwd === undefined ? opts : { ...opts, cwd: uncCwd });
    }
    return super.resolve(path, opts);
  }

  /**
   * @param path - the requested path.
   * @param opts - the lstat options.
   * @param signal - cancels the round trip.
   */
  async lstat(path: string, opts?: { cwd?: string }, signal?: AbortSignal) {
    if (rawPathRoutesToDistro(path, opts?.cwd)) {
      const uncCwd = this.remotePlaceholderUncCwd(opts?.cwd);
      return (await this.distro()).lstat(path, uncCwd === undefined ? opts : { ...opts, cwd: uncCwd }, signal);
    }
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const absolute = isAbsolute(path) ? path : join(opts?.cwd ?? process.cwd(), path);
      const info = await peerFs(router.lstatPath(absolute, signal ?? new AbortController().signal));
      if (info !== undefined) {
        return info.exists
          ? { version: remoteVersion(info.path, info.type, info.size, info.version), type: info.type ?? "other", ...(info.size === undefined ? {} : { size: info.size }) } satisfies FsPathInfo
          : undefined;
      }
    }
    return super.lstat(path, opts, signal);
  }

  /**
   * @param target - the resolved target.
   * @param signal - cancels the round trip.
   */
  async stat(target: FsTarget, signal?: AbortSignal) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).stat(target, signal);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const info = await peerFs(router.statPath(String(target.targetKey), signal ?? new AbortController().signal));
      if (info !== undefined) {
        return info.exists
          ? { version: remoteVersion(info.path, info.type, info.size, info.version), type: info.type ?? "other", ...(info.size === undefined ? {} : { size: info.size }) } satisfies FsInfo
          : undefined;
      }
    }
    return super.stat(target, signal);
  }

  /**
   * @param target - the resolved target.
   * @param signal - cancels the round trip.
   */
  async readText(target: FsTarget, signal?: AbortSignal) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).readText(target, signal);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const result = await peerFs(router.readText(String(target.targetKey), {
        maxBytes: Number.MAX_SAFE_INTEGER,
        signal: signal ?? new AbortController().signal,
      }));
      if (result !== undefined) {
        if (result.kind === "text") return result.text;
        if (result.kind === "missing") throw new FsError(`no file at "${target.displayPath}"`, "FS_NOT_FOUND");
        if (result.kind === "not-file") throw new FsError(`"${target.displayPath}" is a ${result.type}, not a regular file`, "FS_NOT_REGULAR_FILE");
        throw new FsError(`"${target.displayPath}" is too large to read as text (${result.size} bytes)`, "FS_TOO_LARGE");
      }
    }
    return super.readText(target, signal);
  }

  /**
   * @param target - the resolved target.
   * @param signal - cancels the stream.
   */
  async streamText(target: FsTarget, signal?: AbortSignal) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).streamText(target, signal);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const mapped = await peerFs(router.resolve(String(target.targetKey)));
      if (mapped !== undefined) {
        const self = this;
        return (async function* () {
          try {
            yield await peerFs(self.readText(target, signal));
          } catch (error) {
            throw asPeerFsError(error);
          }
        })();
      }
    }
    return super.streamText(target, signal);
  }

  /**
   * @param target - the resolved target.
   * @param signal - cancels the read.
   * @param maxBytes - the inclusive byte cap.
   */
  async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).readBytes(target, signal, maxBytes);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const result = await peerFs(router.readBytes(String(target.targetKey), {
        maxBytes,
        signal: signal ?? new AbortController().signal,
      }));
      if (result !== undefined) return result.bytes;
    }
    return super.readBytes(target, signal, maxBytes);
  }

  /**
   * @param target - the resolved target.
   * @param range - the byte window.
   * @param signal - cancels the read.
   */
  async readByteRange(target: FsTarget, range: { offset: number, length: number }, signal?: AbortSignal) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).readByteRange(target, range, signal);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined && range.offset >= 0 && range.length >= 0) {
      const result = await peerFs(router.readByteRange(String(target.targetKey), {
        offset: range.offset,
        length: range.length,
        signal: signal ?? new AbortController().signal,
      }));
      if (result !== undefined) return result.bytes;
    }
    return super.readByteRange(target, range, signal);
  }

  /**
   * @param target - the resolved directory.
   * @param signal - cancels the listing.
   */
  async listDir(target: FsTarget, signal?: AbortSignal) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).listDir(target, signal);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const result = await peerFs(router.listDirectory(String(target.targetKey), signal ?? new AbortController().signal));
      if (result !== undefined) {
        return result.entries.map((entry): FsDirEntry => {
          const child = join(String(target.targetKey), entry.name);
          return {
            name: entry.name,
            type: entry.type,
            target: { targetKey: child as FsTarget["targetKey"], displayPath: child },
            // The remote path is always POSIX; platform `join` would put a
            // backslash into the version token on Windows and disagree with
            // `statPath`'s `remotePath` for the same child.
            version: remoteVersion(posix.join(result.location.remotePath, entry.name), entry.type, entry.size, entry.version),
            ...(entry.size === undefined ? {} : { size: entry.size }),
            // The daemon reports links explicitly here: unlike a UNC row, the
            // child key of a placeholder row never reveals a followed link.
            ...(entry.symlink === true ? { symlink: true } : {}),
          };
        });
      }
    }
    return super.listDir(target, signal);
  }

  /**
   * @param target - the resolved target.
   * @param content - the full new content.
   * @param expected - the guarded-write intent.
   * @param signal - cancels the write.
   * @param sandboxPolicy - the confined policy the distro side honors; the
   *   host backend takes no such parameter.
   */
  async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy) {
    if (targetIsDistro(target.targetKey)) {
      return (await this.distro()).writeText(target, content, expected, signal, sandboxPolicy);
    }
    await this.refuseRemoteMutation(target);
    return super.writeText(target, content, expected, signal);
  }

  /**
   * @param target - the resolved target.
   * @param data - the exact bytes to store.
   * @param expected - the guarded-write intent.
   * @param signal - cancels the write.
   * @param sandboxPolicy - the confined policy the distro side honors; the
   *   host backend takes no such parameter.
   */
  async writeBytes(target: FsTarget, data: Uint8Array, expected?: FsWriteIntent, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy) {
    if (targetIsDistro(target.targetKey)) {
      return (await this.distro()).writeBytes(target, data, expected, signal, sandboxPolicy);
    }
    await this.refuseRemoteMutation(target);
    return super.writeBytes(target, data, expected, signal);
  }

  /**
   * @param target - the resolved target.
   * @param edit - the literal edit.
   * @param expected - the version the edit was based on.
   * @param signal - cancels the edit.
   * @param sandboxPolicy - the confined policy the distro side honors; the
   *   host backend takes no such parameter.
   */
  async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy) {
    if (targetIsDistro(target.targetKey)) {
      return (await this.distro()).editText(target, edit, expected, signal, sandboxPolicy);
    }
    await this.refuseRemoteMutation(target);
    return super.editText(target, edit, expected, signal);
  }

  /**
   * Route the peer's 0.2.2-rc.1 patch operation by the same coordinate rule
   * as {@link editText}: a distro target reaches the distro backend (hunks are
   * applied in-process, then published through the same guarded write), and a
   * Windows target keeps the inherited host implementation.
   *
   * @param target - the resolved target.
   * @param hunks - ordered hunks from the caller's patch parse.
   * @param expected - the version the patch was based on.
   * @param signal - cancels the patch.
   * @param sandboxPolicy - the confined policy the distro side honors; the
   *   host backend takes no such parameter.
   */
  async patchText(target: FsTarget, hunks: PatchHunks, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy) {
    if (targetIsDistro(target.targetKey)) {
      return (await this.distro()).patchText(target, hunks, expected, signal, sandboxPolicy);
    }
    await this.refuseRemoteMutation(target);
    return super.patchText(target, hunks, expected, signal);
  }

  /**
   * Route the peer's 0.2.2-rc.1 delete operation like {@link patchText}:
   * distro targets reach the distro backend's guarded removal, and Windows
   * targets keep the inherited host implementation.
   *
   * @param target - the resolved target.
   * @param expected - the version the removal was based on.
   * @param signal - cancels the removal.
   * @param sandboxPolicy - the confined policy the distro side honors; the
   *   host backend takes no such parameter.
   */
  async deleteFile(target: FsTarget, expected?: { version: FsVersion }, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy) {
    if (targetIsDistro(target.targetKey)) {
      return (await this.distro()).deleteFile(target, expected, signal, sandboxPolicy);
    }
    await this.refuseRemoteMutation(target);
    return super.deleteFile(target, expected, signal);
  }

  /**
   * Route the peer's 0.2.2-rc.1 move operation like {@link patchText}: any
   * distro-side endpoint sends the call to the distro backend's guarded
   * publish-and-remove, and two Windows endpoints keep the inherited host
   * implementation.
   *
   * @param source - the resolved source.
   * @param destination - the resolved destination.
   * @param options - the hunks and the source/destination guards.
   * @param signal - checked before the destination stages.
   * @param sandboxPolicy - the confined policy the distro side honors; the
   *   host backend takes no such parameter.
   */
  async moveFile(source: FsTarget, destination: FsTarget, options: MoveFileOptions, signal?: AbortSignal, sandboxPolicy?: SandboxExecutionPolicy) {
    if (targetIsDistro(source.targetKey) || targetIsDistro(destination.targetKey)) {
      return (await this.distro()).moveFile(source, destination, options, signal, sandboxPolicy);
    }
    await this.refuseRemoteMutation(source);
    await this.refuseRemoteMutation(destination);
    return super.moveFile(source, destination, options, signal);
  }

  /**
   * @param target - the resolved target.
   * @param changed - the change callback.
   * @param signal - cancels the watch.
   */
  async watch(target: FsTarget, changed: (error?: Error) => void, signal: AbortSignal) {
    if (targetIsDistro(target.targetKey)) return (await this.distro()).watch(target, changed, signal);
    const router = this.remoteWorkspaceFiles();
    if (router !== undefined) {
      const local = String(target.targetKey);
      const mapped = await peerFs(router.resolve(local));
      if (mapped !== undefined) {
        if (signal.aborted) throw new FsError("watch aborted", "FS_ABORTED", { cause: signal.reason });
        // A directory's own metadata does not move when an existing child is
        // edited in place. Prefer the single-RPC daemon fingerprint when
        // available; keep the multi-call stat/list path for legacy fake routers.
        const watchFingerprintFn = (router as {
          watchFingerprint?: (localPath: string, probeSignal: AbortSignal) => Promise<{ path: string; exists: boolean; type?: string; fingerprint: string } | undefined>;
        }).watchFingerprint;
        const probeSnapshot = typeof watchFingerprintFn === "function"
          ? async (probeSignal: AbortSignal): Promise<{ exists: boolean; type?: string; path: string; fingerprint: string }> => {
            const snap = await watchFingerprintFn.call(router, local, probeSignal);
            if (snap === undefined) {
              return { exists: false, path: mapped.remotePath, fingerprint: "missing" };
            }
            return {
              exists: snap.exists,
              ...(snap.type === undefined ? {} : { type: snap.type }),
              path: snap.path,
              fingerprint: snap.fingerprint,
            };
          }
          : async (probeSignal: AbortSignal): Promise<{ exists: boolean; type?: string; path: string; fingerprint: string }> => {
            const info = await router.statPath(local, probeSignal);
            if (info === undefined) return { exists: false, path: mapped.remotePath, fingerprint: "missing" };
            if (!info.exists) return { exists: false, path: info.path, fingerprint: `missing:${info.path}` };
            const head = String(remoteVersion(info.path, info.type, info.size, info.version));
            if (info.type !== "directory") {
              return { exists: true, ...(info.type === undefined ? {} : { type: info.type }), path: info.path, fingerprint: head };
            }
            const listed = await router.listDirectory(local, probeSignal);
            if (listed === undefined) {
              return { exists: true, type: "directory", path: info.path, fingerprint: head };
            }
            const rows = listed.entries.map((entry) => [
              entry.name,
              entry.type,
              entry.symlink === true ? "link" : "entry",
              entry.size === undefined ? "-" : String(entry.size),
              entry.version ?? "-",
            ].join("\0")).sort();
            return { exists: true, type: "directory", path: info.path, fingerprint: `${head}\n${rows.join("\n")}` };
          };
        const initial = await peerFs(probeSnapshot(signal));
        if (signal.aborted) throw new FsError("watch aborted", "FS_ABORTED", { cause: signal.reason });

        const distro = this.resolveRemoteDistro(mapped.host);
        const policy = this.remoteWatchPolicy();
        const wslPath = resolveLspWslPath(this.distroConfig?.wslPath, policy);
        if (
          distro.length > 0
          && policy !== undefined
          && policy.sandbox !== false
          && policy.sandboxMode !== "danger-full-access"
          && Array.isArray(policy.denyReads)
          && policy.denyReads.length > 0
        ) {
          let confinement;
          try {
            confinement = await prepareWslLspConfinement({ wslPath, distro, policy, signal });
          } catch (error) {
            if (signal.aborted) throw new FsError("watch aborted", "FS_ABORTED", { cause: signal.reason });
            throw asPeerFsError(error);
          }
          if (signal.aborted) throw new FsError("watch aborted", "FS_ABORTED", { cause: signal.reason });
          if (
            isDeniedReadPath(initial.path, confinement.denyMasks)
            || isDeniedReadPath(mapped.remotePath, confinement.denyMasks)
          ) {
            throw new FsError(`cannot watch "${target.displayPath}": path is hidden by denyReads`, "FS_READ_DENIED" as FsErrorCode);
          }
        }

        const cachedRuntime = distro.length > 0 ? getCachedWslWatchRuntime(wslPath, distro) : undefined;
        const canUseHub = distro.length > 0 && (
          this.remoteWatchPool !== undefined
          || (this.distroConfig !== undefined && (process.platform === "win32" || wslPath.endsWith(".mjs") || cachedRuntime !== undefined))
        );
        if (canUseHub) {
          const pool = (this.remoteWatchPool ??= new WslRemoteWatchPool());
          let disposed = false;
          let stopHub: (() => Promise<void>) | undefined;
          const onAbort = (): void => { void dispose(); };
          const dispose = async (): Promise<void> => {
            if (disposed) return;
            disposed = true;
            signal.removeEventListener("abort", onAbort);
            if (stopHub !== undefined) await stopHub();
          };
          try {
            const watchKind: "file" | "directory" = initial.exists && initial.type === "directory" ? "directory" : "file";
            stopHub = await pool.watch({
              wslPath,
              distro,
              runtime: cachedRuntime,
              linuxPath: initial.path,
              kind: watchKind,
              onChange: () => { if (!disposed) changed(); },
              onError: (error) => {
                if (disposed) return;
                const peerError = asPeerFsError(error);
                changed(peerError instanceof Error ? peerError : new Error(String(peerError)));
              },
              signal,
            });
          } catch {
            if (signal.aborted) {
              throw new FsError("watch aborted", "FS_ABORTED", { cause: signal.reason });
            }
            // Fall through to single-RPC adaptive polling when the event hub cannot arm.
          }
          if (stopHub !== undefined) {
            if (signal.aborted) {
              await dispose();
              throw new FsError("watch aborted", "FS_ABORTED", { cause: signal.reason });
            }
            signal.addEventListener("abort", onAbort, { once: true });
            return dispose;
          }
        }

        return startAdaptiveRemotePoll({
          probe: async (probeSignal) => (await probeSnapshot(probeSignal)).fingerprint,
          initial: initial.fingerprint,
          onChange: () => changed(),
          onError: (error) => {
            const peerError = asPeerFsError(error);
            changed(peerError instanceof Error ? peerError : new Error(String(peerError)));
          },
          signal,
        });
      }
    }
    return super.watch(target, changed, signal);
  }

  /**
   * @param parent - the container.
   * @param child - the contained candidate.
   */
  contains(parent: FsTarget, child: FsTarget): boolean {
    if (targetIsDistro(parent.targetKey)) return distroContains(parent.targetKey, child.targetKey);
    return super.contains(parent, child);
  }

  /**
   * The host spelling for a distro target: its canonical UNC identity.
   *
   * `processPath` answers "the path in this filesystem's execution world", and
   * the routed backend's target key already IS the coordinate the Host I/O
   * stack uses — the same answer the session backend gives, because it inherits
   * the host implementation (`String(targetKey)`). The root router answered in
   * Linux form before this change; that broke every consumer that treats
   * `processPath` as a HOST path. `session.openWorkspacePath` and
   * `session.workspacePathApplications` verify a path by requiring
   * `fs.processPath(await fs.resolve(fs.processPathFromHostPath(hostPath)))`
   * to equal `hostPath` (`packages/api/session-controller`,
   * `verifyDesktopPath`), and `processPathFromHostPath` is the inherited host
   * implementation — so with a Linux answer the round trip could never close
   * and "Open in app" / "Reveal in file manager" refused every distro file
   * with `Path has no verified Host path`. The same equality drives
   * `ui-deliverables`' presented-file route.
   *
   * The Linux path is still the target's `displayPath` (what the model sees),
   * and `contains` still compares POSIX coordinates; only this accessor — the
   * one the Host's path-taking consumers read — speaks host spelling.
   *
   * A target under the Windows drive automount (`/mnt/<drive>/...`) is the
   * exception to the UNC answer: it physically belongs to Windows, so this
   * accessor answers its native `C:\...` spelling (and
   * `processPathFromHostPath` normalizes the UNC alias the same way). Native
   * openers and `verifyDesktopPath` need that drive spelling for files in a
   * Windows-native workspace opened through the WSL preset; the internal
   * `targetKey` still stays UNC for substrate I/O.
   *
   * The share root is deliberately left alone: `posixToUnc(distro, "/")`
   * renders `\\wsl.localhost\<distro>\` with a trailing separator, and the
   * Host's `path.resolve` drops it, so the Host-path check refuses the root
   * instead of passing a share-root spelling to an opener that cannot open it
   * (0.23.0 stripped the separator; Explorer then showed a network error for
   * `file://wsl.localhost/<distro>`). Paths inside the distro are unaffected.
   *
   * @param target - the resolved target.
   * @returns the Windows drive path for a drive-mounted distro target, the
   *   canonical UNC for other distro targets, and the host path otherwise.
   */
  processPath(target: FsTarget): string {
    if (targetIsDistro(target.targetKey)) {
      const parsed = uncToPosix(target.targetKey);
      const windows = parsed === undefined ? undefined : linuxMountToWindows(parsed.linuxPath);
      if (windows !== undefined) return windows;
      return String(target.targetKey);
    }
    return super.processPath(target);
  }

  /**
   * Normalize a Windows drive's UNC alias back to its native Windows spelling
   * before handing the path to a host consumer.
   *
   * `\\wsl.localhost\<distro>\mnt\c\...` names the same file as `C:\...`
   * through the distro view; returning the drive path keeps the
   * `processPath(resolve(processPathFromHostPath(hostPath))) === hostPath`
   * round trip closed for a Windows-native file. Other WSL paths keep the
   * inherited host resolution unchanged.
   *
   * @param hostPath - an absolute host path.
   * @returns the normalized host path, or undefined when it cannot be mapped.
   */
  processPathFromHostPath(hostPath: string): string | undefined {
    const mapped = super.processPathFromHostPath(hostPath);
    if (mapped === undefined) return undefined;
    const parsed = uncToPosix(mapped);
    return (parsed === undefined ? undefined : linuxMountToWindows(parsed.linuxPath)) ?? mapped;
  }
}

/**
 * The row the loader mounts: registers {@link WslRoutingFileSystem} under the
 * `fs` name now, or after an outgoing provision releases (see
 * {@link mountTakeover}). The `sandboxPolicy` inject rides on the row exactly
 * as it did on the provider, so the fiber still waits for its sibling row.
 */
export default class WslRoutingRow {
  static Config = WslRoutingFileSystem.Config;
  static inject = WslRoutingFileSystem.inject;

  /**
   * @param ctx - the row's context; it owns the provider's provision.
   * @param config - the schema-validated row config.
   */
  constructor(ctx: Context, config: RoutingConfig) {
    mountTakeover(ctx, "fs", () => { new WslRoutingFileSystem(ctx, config); });
  }
}
