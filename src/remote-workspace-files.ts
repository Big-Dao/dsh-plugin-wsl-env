/**
 * Map the official remote-workspace placeholder tree to a WSL execution host.
 *
 * Upstream remote workspaces keep an empty local placeholder at
 * `<store>/<id>/<directory>` with metadata in `<store>/<id>.json` naming the
 * execution host and its canonical cwd. UI file surfaces receive local paths
 * under that placeholder; this router recognizes them, validates the marker
 * and translates them into read-only WSL remote file requests.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-files
 */

import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import { resolveWslWorkspaceFilePath, WslRemoteWorkspaceFiles } from "./exec-host-files.js";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";

const ID_RE = /^[0-9a-f]{16}$/u;

/** Internal default placeholder store beneath the DSH home (no user config needed). */
export function defaultRemoteWorkspaceStore(env: Readonly<Record<string, string | undefined>> = process.env, home: string = homedir()): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
  return join(dshHome, "remote-workspaces");
}

/** Empty config means the internal default store; an explicit path overrides it. */
export function resolveRemoteWorkspaceStore(configured: string | undefined): string {
  const explicit = (configured ?? "").trim();
  return explicit.length > 0 ? explicit : defaultRemoteWorkspaceStore();
}


/** Why a local path inside the remote workspace store cannot be mapped. */
export type RemoteWorkspaceMarkerErrorCode = "REMOTE_WORKSPACE_UNKNOWN" | "REMOTE_WORKSPACE_INVALID";

/** A local path inside the remote workspace store has no usable marker. */
export class RemoteWorkspaceMarkerError extends Error {
  readonly code: RemoteWorkspaceMarkerErrorCode;

  /** @param message - what could not be mapped. @param code - stable failure identity. */
  constructor(message: string, code: RemoteWorkspaceMarkerErrorCode) {
    super(message);
    this.name = "RemoteWorkspaceMarkerError";
    this.code = code;
  }
}

/** Official remote-workspace metadata stored beside its placeholder directory. */
export interface RemoteWorkspaceMarker {
  readonly host: string;
  readonly cwd: string;
  readonly directory: string;
}

/** One local placeholder path mapped to its WSL execution host path. */
export interface RemoteWorkspaceFileLocation extends RemoteWorkspaceMarker {
  /** POSIX path relative to the remote workspace root (empty for the root). */
  readonly relativePath: string;
  /** Normalized WSL path under {@link cwd} for the same file or directory. */
  readonly remotePath: string;
}

/** Read and validate one marker JSON object. */
function parseMarker(value: unknown): RemoteWorkspaceMarker {
  if (typeof value !== "object" || value === null) {
    throw new RemoteWorkspaceMarkerError("remote workspace marker is not an object", "REMOTE_WORKSPACE_INVALID");
  }
  const { host, cwd, directory } = value as Record<string, unknown>;
  if (typeof host !== "string" || host.trim().length === 0
    || typeof cwd !== "string" || typeof directory !== "string"
    || directory.length === 0 || directory === "." || directory === ".."
    || directory.includes("/") || directory.includes("\\") || directory.includes("\0")) {
    throw new RemoteWorkspaceMarkerError("remote workspace marker has an invalid host, cwd or directory", "REMOTE_WORKSPACE_INVALID");
  }
  let remoteRoot: string | undefined;
  try {
    remoteRoot = normalizeWslNativeDirectoryPath(cwd, "", "remote workspace cwd");
  } catch (error) {
    throw new RemoteWorkspaceMarkerError(
      `remote workspace marker has an invalid WSL cwd: ${error instanceof Error ? error.message : String(error)}`,
      "REMOTE_WORKSPACE_INVALID",
    );
  }
  if (remoteRoot === undefined) {
    throw new RemoteWorkspaceMarkerError("remote workspace marker has no remote cwd", "REMOTE_WORKSPACE_INVALID");
  }
  return { host, cwd: remoteRoot, directory };
}

/**
 * Map one local file/directory path under the remote-workspace placeholder
 * store to its remote WSL path. Paths outside the store (or the store itself)
 * return undefined so ordinary local workspaces keep their existing reader.
 *
 * @param store - absolute remote-workspace placeholder store.
 * @param localPath - local path a UI file surface wants to read.
 * @returns mapped metadata, or undefined for a non-remote path.
 * @throws {RemoteWorkspaceMarkerError} when the path is inside the store but
 *   its marker is missing, malformed or names another placeholder directory.
 */
export async function mapRemoteWorkspaceLocalPath(store: string, localPath: string): Promise<RemoteWorkspaceFileLocation | undefined> {
  let canonicalStore: string;
  try {
    canonicalStore = await realpath(store);
  } catch {
    return undefined;
  }
  const absolute = resolve(localPath);
  const rel = relative(canonicalStore, absolute);
  if (rel.length === 0) return undefined;
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  const parts = rel.split(sep);
  const id = parts[0] ?? "";
  const directory = parts[1];
  if (!ID_RE.test(id) || directory === undefined || directory.length === 0) {
    throw new RemoteWorkspaceMarkerError(
      `${JSON.stringify(localPath)} is inside the remote workspace store but is not a workspace placeholder`,
      "REMOTE_WORKSPACE_UNKNOWN",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(canonicalStore, `${id}.json`), "utf8"));
  } catch {
    throw new RemoteWorkspaceMarkerError(
      `remote workspace marker ${id}.json is missing or unreadable; add the folder on its host again`,
      "REMOTE_WORKSPACE_UNKNOWN",
    );
  }
  const marker = parseMarker(raw);
  if (marker.directory !== directory) {
    throw new RemoteWorkspaceMarkerError(
      `placeholder directory ${JSON.stringify(directory)} does not match marker directory ${JSON.stringify(marker.directory)}`,
      "REMOTE_WORKSPACE_UNKNOWN",
    );
  }
  const relativePath = parts.slice(2).join("/");
  return {
    ...marker,
    relativePath,
    remotePath: resolveWslWorkspaceFilePath(marker.cwd, relativePath.length === 0 ? "." : relativePath),
  };
}

/**
 * Synchronous counterpart of {@link mapRemoteWorkspaceLocalPath}. `spawn()` is
 * synchronous, so the subprocess router must identify a remote placeholder cwd
 * before it can return a live handle.
 *
 * @param store - absolute remote-workspace placeholder store.
 * @param localPath - local cwd a subprocess asks to start in.
 * @returns mapped metadata, or undefined outside the remote store.
 */
export function mapRemoteWorkspaceLocalPathSync(store: string, localPath: string): RemoteWorkspaceFileLocation | undefined {
  let canonicalStore: string;
  try {
    canonicalStore = realpathSync(store);
  } catch {
    return undefined;
  }
  const absolute = resolve(localPath);
  const rel = relative(canonicalStore, absolute);
  if (rel.length === 0) return undefined;
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
  const parts = rel.split(sep);
  const id = parts[0] ?? "";
  const directory = parts[1];
  if (!ID_RE.test(id) || directory === undefined || directory.length === 0) {
    throw new RemoteWorkspaceMarkerError(
      `${JSON.stringify(localPath)} is inside the remote workspace store but is not a workspace placeholder`,
      "REMOTE_WORKSPACE_UNKNOWN",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(canonicalStore, `${id}.json`), "utf8"));
  } catch {
    throw new RemoteWorkspaceMarkerError(
      `remote workspace marker ${id}.json is missing or unreadable; add the folder on its host again`,
      "REMOTE_WORKSPACE_UNKNOWN",
    );
  }
  const marker = parseMarker(raw);
  if (marker.directory !== directory) {
    throw new RemoteWorkspaceMarkerError(
      `placeholder directory ${JSON.stringify(directory)} does not match marker directory ${JSON.stringify(marker.directory)}`,
      "REMOTE_WORKSPACE_UNKNOWN",
    );
  }
  const relativePath = parts.slice(2).join("/");
  return {
    ...marker,
    relativePath,
    remotePath: resolveWslWorkspaceFilePath(marker.cwd, relativePath.length === 0 ? "." : relativePath),
  };
}

/**
 * Read-only router from local placeholder paths to per-workspace WSL file
 * adapters. One adapter is cached per (host, remote cwd) pair.
 */
export class RemoteWorkspaceFilesRouter {
  private readonly adapters = new Map<string, WslRemoteWorkspaceFiles>();

  /**
   * @param execHosts - official execution-host registry.
   * @param store - absolute remote-workspace placeholder store.
   */
  constructor(
    private readonly execHosts: Pick<ExecHostRegistry, "define" | "handle">,
    private readonly store: string,
  ) {}

  /** @param localPath - local placeholder path. @returns mapping or undefined outside remote store. */
  async resolve(localPath: string): Promise<RemoteWorkspaceFileLocation | undefined> {
    return mapRemoteWorkspaceLocalPath(this.store, localPath);
  }

  /** @param localDirectory - local placeholder directory path. @param signal - cancellation. */
  async listDirectory(localDirectory: string, signal: AbortSignal) {
    const mapped = await this.resolve(localDirectory);
    if (mapped === undefined) return undefined;
    const adapter = this.adapter(mapped);
    return { location: mapped, ...(await adapter.listDirectory(mapped.remotePath, signal)) };
  }

  /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
  async statPath(localPath: string, signal: AbortSignal) {
    const mapped = await this.resolve(localPath);
    if (mapped === undefined) return undefined;
    return { location: mapped, ...(await this.adapter(mapped).statPath(mapped.remotePath, signal)) };
  }

  /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
  async lstatPath(localPath: string, signal: AbortSignal) {
    const mapped = await this.resolve(localPath);
    if (mapped === undefined) return undefined;
    return { location: mapped, ...(await this.adapter(mapped).lstatPath(mapped.remotePath, signal)) };
  }

  /** @param localPath - local placeholder file path. @param options - byte cap and cancellation. */
  async readText(localPath: string, options: { maxBytes: number; signal: AbortSignal }) {
    const mapped = await this.resolve(localPath);
    if (mapped === undefined) return undefined;
    return { location: mapped, ...(await this.adapter(mapped).readText(mapped.remotePath, options)) };
  }

  /** @param localPath - local placeholder file path. @param options - byte cap and cancellation. */
  async readBytes(localPath: string, options: { maxBytes: number; signal: AbortSignal }) {
    const mapped = await this.resolve(localPath);
    if (mapped === undefined) return undefined;
    return { location: mapped, ...(await this.adapter(mapped).readBytes(mapped.remotePath, options)) };
  }

  /** Return or create the adapter matching one validated host + cwd. */
  private adapter(location: RemoteWorkspaceMarker): WslRemoteWorkspaceFiles {
    const key = `${location.host}\0${location.cwd}`;
    let adapter = this.adapters.get(key);
    if (adapter === undefined) {
      adapter = new WslRemoteWorkspaceFiles(this.execHosts, location.host, location.cwd);
      this.adapters.set(key, adapter);
    }
    return adapter;
  }
}
