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
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveDshHome } from "./state-io.js";
import { resolveWslWorkspaceFilePath, WslRemoteWorkspaceFiles } from "./exec-host-files.js";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
import { normalizeLinuxPath } from "./paths.js";
import { distroFromWslHandle } from "./remote-terminal.js";
const ID_RE = /^[0-9a-f]{16}$/u;
/**
 * Canonicalize the existing prefix of a local path so Windows 8.3 aliases and
 * symlinked ancestors compare against the realpath of the placeholder store.
 * Missing trailing segments stay lexical because callers also probe for files
 * that do not exist yet.
 */
function canonicalExistingPathSync(target) {
    let current = resolve(target);
    const suffix = [];
    for (;;) {
        try {
            const real = realpathSync.native(current);
            return suffix.length === 0 ? real : join(real, ...suffix.reverse());
        }
        catch {
            const parent = dirname(current);
            if (parent === current)
                return resolve(target);
            suffix.push(basename(current));
            current = parent;
        }
    }
}
/** Async counterpart of {@link canonicalExistingPathSync}. */
async function canonicalExistingPath(target) {
    let current = resolve(target);
    const suffix = [];
    for (;;) {
        try {
            const real = await realpath(current);
            return suffix.length === 0 ? real : join(real, ...suffix.reverse());
        }
        catch {
            const parent = dirname(current);
            if (parent === current)
                return resolve(target);
            suffix.push(basename(current));
            current = parent;
        }
    }
}
/** Placeholder store shared with the official remote-workspace entry. */
export function defaultRemoteWorkspaceStore(env = process.env, home = homedir()) {
    return join(resolveDshHome(env, home), "data", "client-ui-exec-host", "workspaces");
}
/** Empty config means the internal default store; an explicit path overrides it. */
export function resolveRemoteWorkspaceStore(configured) {
    const explicit = (configured ?? "").trim();
    return explicit.length > 0 ? explicit : defaultRemoteWorkspaceStore();
}
/** A local path inside the remote workspace store has no usable marker. */
export class RemoteWorkspaceMarkerError extends Error {
    code;
    /** @param message - what could not be mapped. @param code - stable failure identity. */
    constructor(message, code) {
        super(message);
        this.name = "RemoteWorkspaceMarkerError";
        this.code = code;
    }
}
/** Read and validate one marker JSON object. */
function parseMarker(value) {
    if (typeof value !== "object" || value === null) {
        throw new RemoteWorkspaceMarkerError("remote workspace marker is not an object", "REMOTE_WORKSPACE_INVALID");
    }
    const { host, cwd, directory } = value;
    if (typeof host !== "string" || host.trim().length === 0
        || typeof cwd !== "string" || typeof directory !== "string"
        || directory.length === 0 || directory === "." || directory === ".."
        || directory.includes("/") || directory.includes("\\") || directory.includes("\0")) {
        throw new RemoteWorkspaceMarkerError("remote workspace marker has an invalid host, cwd or directory", "REMOTE_WORKSPACE_INVALID");
    }
    let remoteRoot;
    try {
        remoteRoot = normalizeWslNativeDirectoryPath(cwd, "", "remote workspace cwd");
    }
    catch (error) {
        throw new RemoteWorkspaceMarkerError(`remote workspace marker has an invalid WSL cwd: ${error instanceof Error ? error.message : String(error)}`, "REMOTE_WORKSPACE_INVALID");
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
/** Shared validation of one candidate path inside a canonicalized placeholder store. */
function parseStoreCandidate(localPath, canonicalStore, absolute) {
    const rel = relative(canonicalStore, absolute);
    if (rel.length === 0 || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
        return undefined;
    const parts = rel.split(sep);
    const id = parts[0] ?? "";
    const directory = parts[1];
    // Consumers such as git-root walks probe ancestors like <store>/<id>/.git
    // or <store>/.git. Those are inside the store but are not placeholders;
    // only an existing candidate directory can be a broken placeholder.
    if (directory === undefined || directory.length === 0)
        return undefined;
    if (!ID_RE.test(id)) {
        throw new RemoteWorkspaceMarkerError(`${JSON.stringify(localPath)} is inside the remote workspace store but is not a workspace placeholder`, "REMOTE_WORKSPACE_UNKNOWN");
    }
    return {
        id,
        directory,
        candidateDirectory: join(canonicalStore, id, directory),
        markerPath: join(canonicalStore, `${id}.json`),
        relativePath: parts.slice(2).join("/"),
    };
}
/** Validate raw marker JSON against the placeholder directory and build the mapped location. */
function resolveMarkerLocation(candidate, raw, readFailed) {
    if (readFailed) {
        if (!existsSync(candidate.candidateDirectory))
            return undefined;
        throw new RemoteWorkspaceMarkerError(`remote workspace marker ${candidate.id}.json is missing or unreadable; add the folder on its host again`, "REMOTE_WORKSPACE_UNKNOWN");
    }
    let marker;
    try {
        marker = parseMarker(raw);
    }
    catch (error) {
        if (!existsSync(candidate.candidateDirectory))
            return undefined;
        throw error;
    }
    if (marker.directory !== candidate.directory) {
        if (!existsSync(candidate.candidateDirectory))
            return undefined;
        throw new RemoteWorkspaceMarkerError(`placeholder directory ${JSON.stringify(candidate.directory)} does not match marker directory ${JSON.stringify(marker.directory)}`, "REMOTE_WORKSPACE_UNKNOWN");
    }
    return {
        ...marker,
        localRoot: candidate.candidateDirectory,
        relativePath: candidate.relativePath,
        remotePath: resolveWslWorkspaceFilePath(marker.cwd, candidate.relativePath.length === 0 ? "." : candidate.relativePath),
    };
}
export async function mapRemoteWorkspaceLocalPath(store, localPath) {
    const absolute = await canonicalExistingPath(localPath);
    let canonicalStore;
    try {
        canonicalStore = await realpath(store);
    }
    catch {
        return undefined;
    }
    const candidate = parseStoreCandidate(localPath, canonicalStore, absolute);
    if (candidate === undefined)
        return undefined;
    let raw;
    let readFailed = false;
    try {
        raw = JSON.parse(await readFile(candidate.markerPath, "utf8"));
    }
    catch {
        readFailed = true;
    }
    return resolveMarkerLocation(candidate, raw, readFailed);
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
export function mapRemoteWorkspaceLocalPathSync(store, localPath) {
    const absolute = canonicalExistingPathSync(localPath);
    let canonicalStore;
    try {
        canonicalStore = realpathSync.native(store);
    }
    catch {
        return undefined;
    }
    const candidate = parseStoreCandidate(localPath, canonicalStore, absolute);
    if (candidate === undefined)
        return undefined;
    let raw;
    let readFailed = false;
    try {
        raw = JSON.parse(readFileSync(candidate.markerPath, "utf8"));
    }
    catch {
        readFailed = true;
    }
    return resolveMarkerLocation(candidate, raw, readFailed);
}
const MARKER_FILE_RE = /^([0-9a-f]{16})\.json$/u;
/** Validate one marker JSON entry against the target distro and existing placeholder dir. */
function normalizeRegisteredWorkspaceMarker(store, id, raw, targetDistroLower) {
    let marker;
    try {
        marker = parseMarker(raw);
    }
    catch {
        return undefined;
    }
    if (distroFromWslHandle(marker.host).toLowerCase() !== targetDistroLower)
        return undefined;
    if (!existsSync(join(store, id, marker.directory)))
        return undefined;
    const normalized = normalizeLinuxPath(marker.cwd);
    if (!normalized.startsWith("/") || normalized === "/")
        return undefined;
    return normalized;
}
/**
 * List normalized Linux paths for all registered Layer B workspaces belonging
 * to `distro` whose placeholder directories exist on disk (#189). Malformed
 * markers, non-WSL handles, `/` roots, and missing stores are skipped cleanly.
 *
 * @param store - absolute remote-workspace placeholder store.
 * @param distro - target WSL distro name (matched case-insensitively).
 * @returns deduplicated Linux paths sorted shortest-first.
 */
export async function listRegisteredWslWorkspaces(store, distro) {
    const target = distro.trim().toLowerCase();
    const root = store.trim();
    if (target.length === 0 || root.length === 0)
        return [];
    let entries;
    try {
        entries = await readdir(root);
    }
    catch {
        return [];
    }
    const paths = new Set();
    for (const name of entries) {
        const match = MARKER_FILE_RE.exec(name);
        if (match === null)
            continue;
        const id = match[1] ?? "";
        let raw;
        try {
            raw = JSON.parse(await readFile(join(root, name), "utf8"));
        }
        catch {
            continue;
        }
        const normalized = normalizeRegisteredWorkspaceMarker(root, id, raw, target);
        if (normalized !== undefined)
            paths.add(normalized);
    }
    return [...paths].sort((a, b) => a.length - b.length || a.localeCompare(b));
}
/**
 * Synchronous counterpart of {@link listRegisteredWslWorkspaces} for advisory
 * doctor checks.
 *
 * @param store - absolute remote-workspace placeholder store.
 * @param distro - target WSL distro name (matched case-insensitively).
 * @returns deduplicated Linux paths sorted shortest-first.
 */
export function listRegisteredWslWorkspacesSync(store, distro) {
    const target = distro.trim().toLowerCase();
    const root = store.trim();
    if (target.length === 0 || root.length === 0)
        return [];
    let entries;
    try {
        entries = readdirSync(root);
    }
    catch {
        return [];
    }
    const paths = new Set();
    for (const name of entries) {
        const match = MARKER_FILE_RE.exec(name);
        if (match === null)
            continue;
        const id = match[1] ?? "";
        let raw;
        try {
            raw = JSON.parse(readFileSync(join(root, name), "utf8"));
        }
        catch {
            continue;
        }
        const normalized = normalizeRegisteredWorkspaceMarker(root, id, raw, target);
        if (normalized !== undefined)
            paths.add(normalized);
    }
    return [...paths].sort((a, b) => a.length - b.length || a.localeCompare(b));
}
/**
 * Read-only router from local placeholder paths to per-workspace WSL file
 * adapters. One adapter is cached per (host, remote cwd) pair.
 */
export class RemoteWorkspaceFilesRouter {
    execHosts;
    store;
    adapters = new Map();
    /**
     * @param execHosts - official execution-host registry.
     * @param store - absolute remote-workspace placeholder store.
     */
    constructor(execHosts, store) {
        this.execHosts = execHosts;
        this.store = store;
    }
    /** @param localPath - local placeholder path. @returns mapping or undefined outside remote store. */
    async resolve(localPath) {
        return mapRemoteWorkspaceLocalPath(this.store, localPath);
    }
    /** @param localDirectory - local placeholder directory path. @param signal - cancellation. */
    async listDirectory(localDirectory, signal) {
        const mapped = await this.resolve(localDirectory);
        if (mapped === undefined)
            return undefined;
        const adapter = this.adapter(mapped);
        return { location: mapped, ...(await adapter.listDirectory(mapped.remotePath, signal)) };
    }
    /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
    async watchFingerprint(localPath, signal) {
        const mapped = await this.resolve(localPath);
        if (mapped === undefined)
            return undefined;
        return { location: mapped, ...(await this.adapter(mapped).watchFingerprint(mapped.remotePath, signal)) };
    }
    /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
    async statPath(localPath, signal) {
        const mapped = await this.resolve(localPath);
        if (mapped === undefined)
            return undefined;
        return { location: mapped, ...(await this.adapter(mapped).statPath(mapped.remotePath, signal)) };
    }
    /** @param localPath - local placeholder file or directory path. @param signal - cancellation. */
    async lstatPath(localPath, signal) {
        const mapped = await this.resolve(localPath);
        if (mapped === undefined)
            return undefined;
        return { location: mapped, ...(await this.adapter(mapped).lstatPath(mapped.remotePath, signal)) };
    }
    /** @param localPath - local placeholder file path. @param options - byte cap and cancellation. */
    async readText(localPath, options) {
        const mapped = await this.resolve(localPath);
        if (mapped === undefined)
            return undefined;
        return { location: mapped, ...(await this.adapter(mapped).readText(mapped.remotePath, options)) };
    }
    /** @param localPath - local placeholder file path. @param options - byte cap and cancellation. */
    async readBytes(localPath, options) {
        const mapped = await this.resolve(localPath);
        if (mapped === undefined)
            return undefined;
        return { location: mapped, ...(await this.adapter(mapped).readBytes(mapped.remotePath, options)) };
    }
    /** @param localPath - local placeholder file path. @param options - byte window and cancellation. */
    async readByteRange(localPath, options) {
        const mapped = await this.resolve(localPath);
        if (mapped === undefined)
            return undefined;
        return { location: mapped, ...(await this.adapter(mapped).readByteRange(mapped.remotePath, options)) };
    }
    /** Return or create the adapter matching one validated host + cwd. */
    adapter(location) {
        const key = `${location.host}\0${location.cwd}`;
        let adapter = this.adapters.get(key);
        if (adapter === undefined) {
            adapter = new WslRemoteWorkspaceFiles(this.execHosts, location.host, location.cwd);
            this.adapters.set(key, adapter);
        }
        return adapter;
    }
}
