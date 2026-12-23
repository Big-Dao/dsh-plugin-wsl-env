/**
 * WSL-aware `ctx.fileReferences` provider for `@` completion.
 *
 * Upstream exposes the service-level contract (`FileReferenceService.list`),
 * not the local provider's filesystem traversal helpers. This provider
 * subclasses `LocalFileReferenceService` so host workspaces keep the upstream
 * implementation, prompt wiring and lifecycle, while WSL workspaces search
 * through the plugin's routed `ctx.fs` (the resident agent on ext4) instead of
 * walking the 9p share from Windows.
 *
 * The index/ranking semantics mirror `@deepseek-ai/dsh-file-reference-local`
 * 0.3.0-rc.1: direct directory queries stay live, bare fuzzy queries share a
 * bounded index, symlinks are skipped, and invalidation lets the stale index
 * answer while its replacement builds behind the caret.
 *
 * This is a TypeScript source built to `lib/file-reference-wsl.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/file-reference-wsl
 */

import LocalFileReferenceService, { type Config as LocalFileReferenceConfig } from "@deepseek-ai/dsh-file-reference-local";
import z from "@deepseek-ai/schemastery";
import type { FileReferenceCandidate } from "@deepseek-ai/dsh-file-reference";
import type { Context } from "@deepseek-ai/cordis";
import type { FileSystem, FsDirEntry, FsTarget } from "@deepseek-ai/dsh-fs";
import { isWslUnc, linuxPathContains, normalizeLinuxPath, posixToUnc, uncToPosix } from "./paths.js";
import { mountTakeover } from "./service-takeover.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";

/** Upstream defaults, which its package entrypoint does not export as values. */
const DEFAULT_MAX_RESULTS = 20;
const DEFAULT_MAX_ENTRIES = 50_000;
const DEFAULT_EXCLUDED_DIRECTORIES = [
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
] as const;

/** Resolved limits and exclusions for one WSL workspace index. */
export interface WslFileSearchConfig {
  /** Maximum ranked candidates returned for one query. */
  maxResults: number;
  /** Maximum indexed files and directories. */
  maxEntries: number;
  /** Directory basenames never traversed or offered. */
  excludedDirectories: readonly string[];
}

/** Upstream-compatible config plus the optional remote-workspace placeholder store. */
export interface WslFileReferenceConfig extends LocalFileReferenceConfig {
  /** Same official remote-workspace store as fs-routing/subprocess; empty leaves upstream local service in charge. */
  remoteWorkspaceStore?: string;
}

/** A listing row of a remote-workspace placeholder directory carries the daemon's explicit link flag. */
type ReferenceDirEntry = FsDirEntry & { readonly symlink?: boolean };

/** The subset of `ctx.fs` the WSL search uses. */
type ReferenceFs = Pick<FileSystem, "resolve" | "listDir" | "lstat"> & { contains?: FileSystem["contains"] };

interface IndexedPath extends FileReferenceCandidate {}

interface RankedPath {
  candidate: FileReferenceCandidate;
  score: number;
}

interface IndexGeneration {
  controller: AbortController;
  promise: Promise<IndexedPath[]>;
}

interface SettledIndex {
  entries: IndexedPath[];
  startedAt: number;
}

/**
 * Lexically normalize a `/`-separated display directory against the root.
 * Internal `..` segments fold, while escaping above the root is refused.
 *
 * @param displayDirectory - the query text before the fragment.
 * @returns the normalized segments, or undefined when it escapes the root.
 */
export function normalizeDisplaySegments(displayDirectory: string): string[] | undefined {
  const segments: string[] = [];
  for (const segment of displayDirectory.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return undefined;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * Whether a WSL directory entry is a known symlink rather than its advertised kind.
 * The routed fs follows links in `FsDirEntry.type`/`targetKey`, so a followed
 * link's canonical key differs from the unconverted child path. Upstream's
 * `readdir` Dirent leaves symlinks neither file nor directory; skipping them
 * here preserves that rule and prevents a link from escaping the workspace.
 * A remote-workspace placeholder row always carries the joined child key, so
 * only the daemon's explicit `symlink` flag identifies a link there; callers
 * probe such rows with {@link WslWorkspaceFileSearch.lstatIsLink} instead.
 *
 * @param parent - the directory target that was listed.
 * @param entry - one listed child.
 * @returns true when the child row is a known symlink, false when it is not,
 *   and undefined when a placeholder row without the flag still needs a probe.
 */
function isSymlinkEntry(parent: FsTarget, entry: ReferenceDirEntry): boolean | undefined {
  if (entry.symlink === true) return true;
  const coords = uncToPosix(parent.targetKey);
  // A placeholder root: the row's key cannot reveal a followed link.
  if (coords === undefined) return entry.symlink === false ? false : undefined;
  const base = coords.linuxPath === "/" ? "" : coords.linuxPath.replace(/\/+$/u, "");
  return String(entry.target.targetKey) !== posixToUnc(coords.distro, `${base}/${entry.name}`);
}

/**
 * Whether a resolved child stays inside the workspace root's own distro.
 * The routed fs is a multi-world provider, so containment is checked in the
 * WSL coordinate system rather than delegated to a host path helper.
 *
 * @param root - the workspace root target.
 * @param candidate - the resolved candidate target.
 * @returns true when both name the same distro and the candidate is contained.
 */
function containsWslTarget(root: FsTarget, candidate: FsTarget): boolean {
  const parent = uncToPosix(root.targetKey);
  const child = uncToPosix(candidate.targetKey);
  if (parent === undefined || child === undefined || parent.distro.toLowerCase() !== child.distro.toLowerCase()) return false;
  return linuxPathContains(normalizeLinuxPath(child.linuxPath), normalizeLinuxPath(parent.linuxPath));
}

/** Generic containment for local placeholder targets; UNC targets keep distro-coordinate checking. */
function containsSearchTarget(fs: ReferenceFs, root: FsTarget, candidate: FsTarget): boolean {
  if (uncToPosix(root.targetKey) !== undefined) return containsWslTarget(root, candidate);
  return fs.contains?.(root, candidate) ?? false;
}

/**
 * Cancellable, reusable fuzzy index rooted at one WSL working directory.
 * Directory-scoped queries list live state; bare fuzzy queries share one
 * bounded traversal. Only the first query waits for that traversal — an
 * invalidated index keeps answering while its replacement builds behind it.
 */
export class WslWorkspaceFileSearch {
  private readonly excludedDirectories: ReadonlySet<string>;
  private settled: SettledIndex | undefined;
  private generation: IndexGeneration | undefined;
  private invalidations = 0;
  private disposed = false;

  /**
   * @param fs - the routed root filesystem; WSL targets run on the resident agent.
   * @param root - the workspace UNC root.
   * @param config - limits and excluded directory basenames.
   */
  constructor(
    private readonly fs: ReferenceFs,
    private readonly root: string,
    private readonly config: WslFileSearchConfig,
  ) {
    if (!Number.isSafeInteger(config.maxResults) || config.maxResults <= 0) {
      throw new Error("file search maxResults must be a positive safe integer");
    }
    if (!Number.isSafeInteger(config.maxEntries) || config.maxEntries <= 0) {
      throw new Error("file search maxEntries must be a positive safe integer");
    }
    if (config.excludedDirectories.some((name) => name.length === 0 || name.includes("/") || name.includes("\\"))) {
      throw new Error("file search excludedDirectories entries must be non-empty directory basenames");
    }
    this.excludedDirectories = new Set(config.excludedDirectories);
  }

  /**
   * Return ranked path candidates for the current token.
   * @param rawQuery - path text following `@` or `@"`.
   * @param signal - cancels this caller's wait without killing a shared index.
   * @returns at most `maxResults` deterministic candidates.
   */
  async list(rawQuery: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    signal.throwIfAborted();
    if (this.disposed) return [];
    const query = rawQuery.replaceAll("\\", "/");
    const slash = query.lastIndexOf("/");
    if (query === "" || slash >= 0) {
      const directory = slash < 0 ? "" : query.slice(0, slash + 1);
      const fragment = slash < 0 ? "" : query.slice(slash + 1);
      return this.listDirectory(directory, fragment, signal);
    }
    const indexed = await this.indexFor(signal);
    return rankCandidates(
      indexed.filter((candidate) => visibleForGlobalQuery(candidate.path, query)),
      query,
      this.config.maxResults,
    );
  }

  /** Mark the index stale so the next bare fuzzy query rebuilds it. */
  invalidate(): void {
    this.invalidations += 1;
  }

  /** Abort traversal and make later queries return no candidates. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation?.controller.abort(new Error("file search index disposed"));
    this.generation = undefined;
    this.settled = undefined;
  }

  /**
   * The entries a bare fuzzy query ranks. The first query waits for the
   * traversal; a stale index answers immediately while its replacement builds.
   *
   * @param signal - cancels this caller's wait without killing a shared traversal.
   * @returns indexed paths, at most one invalidation behind the tree.
   */
  private async indexFor(signal: AbortSignal): Promise<readonly IndexedPath[]> {
    const settled = this.settled;
    if (settled === undefined) return waitForPromise(this.ensureIndex(), signal);
    if (settled.startedAt < this.invalidations) {
      void this.ensureIndex().catch(() => {
        // A background refresh failure keeps the stale entries and lets the
        // next bare query start a fresh attempt.
      });
    }
    return settled.entries;
  }

  private ensureIndex(): Promise<IndexedPath[]> {
    if (this.generation !== undefined) return this.generation.promise;
    const controller = new AbortController();
    const startedAt = this.invalidations;
    const generation = {
      controller,
      promise: Promise.resolve([] as IndexedPath[]),
    } satisfies IndexGeneration;
    generation.promise = this.scanWorkspace(controller.signal).then(
      (entries) => {
        if (this.disposed) return entries;
        this.generation = undefined;
        this.settled = { entries, startedAt };
        return entries;
      },
      (error: unknown) => {
        if (this.generation === generation) this.generation = undefined;
        throw error;
      },
    );
    this.generation = generation;
    return generation.promise;
  }

  /**
   * Read one directory's rows through the routed fs. A subdirectory failure
   * contributes no candidates; a root failure rejects so a live index is never
   * replaced with an empty workspace.
   *
   * @param target - the directory target.
   * @param signal - cancellation.
   * @param root - whether this is the workspace root.
   * @returns the listed rows.
   */
  private async readEntries(target: FsTarget, signal: AbortSignal, root: boolean): Promise<ReferenceDirEntry[]> {
    try {
      const entries = await this.fs.listDir(target, signal);
      signal.throwIfAborted();
      return [...entries].sort((left, right) => compareText(left.name, right.name));
    } catch (error) {
      signal.throwIfAborted();
      if (root) throw error;
      return [];
    }
  }

  /**
   * Resolve the symlink verdict of one listed row. A UNC row is decided from
   * its key, a flagged row from its flag, and a placeholder row without a flag
   * by an `lstat` probe of the entry itself — the probe never follows the
   * link, so a link out of the workspace is seen and never descended into.
   *
   * @param parent - the directory target that was listed.
   * @param entry - one listed child.
   * @param relative - the child's path relative to the workspace root.
   * @param signal - cancellation.
   * @returns true when the row is a symlink and must be skipped.
   */
  private async lstatIsLink(parent: FsTarget, entry: ReferenceDirEntry, relative: string, signal: AbortSignal): Promise<boolean> {
    const decided = isSymlinkEntry(parent, entry);
    if (decided !== undefined) return decided;
    try {
      const info = await this.fs.lstat(relative, { cwd: this.root }, signal);
      signal.throwIfAborted();
      return info?.type === "symlink";
    } catch {
      signal.throwIfAborted();
      // An entry that cannot be probed is not proven to be a plain file: skip it.
      return true;
    }
  }

  private async scanWorkspace(signal: AbortSignal): Promise<IndexedPath[]> {
    const indexed: IndexedPath[] = [];
    const rootTarget = await this.fs.resolve(this.root, { signal });
    const directories: Array<{ target: FsTarget; relative: string }> = [{ target: rootTarget, relative: "" }];
    for (let cursor = 0; cursor < directories.length && indexed.length < this.config.maxEntries; cursor += 1) {
      signal.throwIfAborted();
      const directory = directories[cursor];
      if (directory === undefined) throw new Error("file search selected a missing directory");
      const entries = await this.readEntries(directory.target, signal, cursor === 0);
      for (const entry of entries) {
        signal.throwIfAborted();
        const path = directory.relative === "" ? entry.name : `${directory.relative}/${entry.name}`;
        if (await this.lstatIsLink(directory.target, entry, path, signal)) continue;
        if (entry.type === "directory") {
          if (this.excludedDirectories.has(entry.name)) continue;
          indexed.push({ path, kind: "directory" });
          directories.push({ target: entry.target, relative: path });
        } else if (entry.type === "file") {
          indexed.push({ path, kind: "file" });
        }
        if (indexed.length >= this.config.maxEntries) break;
      }
    }
    return indexed;
  }

  /**
   * Resolve the display directory without following symlinks, matching the
   * upstream per-segment lstat walk.
   *
   * @param displayDirectory - the query directory text.
   * @param signal - cancellation.
   * @returns the resolved target, or undefined for an escaping/missing/non-directory path.
   */
  private async resolveDisplayTarget(displayDirectory: string, signal: AbortSignal): Promise<FsTarget | undefined> {
    const segments = normalizeDisplaySegments(displayDirectory);
    if (segments === undefined) return undefined;
    let rootTarget: FsTarget;
    try {
      rootTarget = await this.fs.resolve(this.root, { signal });
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
    if (segments.length === 0) return rootTarget;
    let relative = "";
    for (const segment of segments) {
      signal.throwIfAborted();
      relative = relative === "" ? segment : `${relative}/${segment}`;
      try {
        const info = await this.fs.lstat(relative, { cwd: this.root }, signal);
        signal.throwIfAborted();
        if (info?.type !== "directory") return undefined;
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
    }
    try {
      const target = await this.fs.resolve(relative, { cwd: this.root, signal });
      return containsSearchTarget(this.fs, rootTarget, target) ? target : undefined;
    } catch {
      signal.throwIfAborted();
      return undefined;
    }
  }

  private async listDirectory(displayDirectory: string, fragment: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    if (displayDirectory.split("/").some((segment) => this.excludedDirectories.has(segment))) return [];
    const segments = normalizeDisplaySegments(displayDirectory);
    if (segments === undefined) return [];
    const target = await this.resolveDisplayTarget(displayDirectory, signal);
    if (target === undefined) return [];
    const relative = segments.join("/");
    const entries = await this.readEntries(target, signal, false);
    const candidates: FileReferenceCandidate[] = [];
    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.name.startsWith(".") && !fragment.startsWith(".")) continue;
      const child = relative.length === 0 ? entry.name : `${relative}/${entry.name}`;
      if (await this.lstatIsLink(target, entry, child, signal)) continue;
      if (entry.type === "directory") {
        if (this.excludedDirectories.has(entry.name)) continue;
        candidates.push({ path: `${displayDirectory}${entry.name}`, kind: "directory" });
      } else if (entry.type === "file") {
        candidates.push({ path: `${displayDirectory}${entry.name}`, kind: "file" });
      }
    }
    return rankCandidates(candidates, fragment, this.config.maxResults);
  }
}

function visibleForGlobalQuery(path: string, query: string): boolean {
  if (query.startsWith(".") || query.includes("/.")) return true;
  return !path.split("/").some((segment) => segment.startsWith("."));
}

function rankCandidates(
  candidates: readonly FileReferenceCandidate[],
  query: string,
  limit: number,
): FileReferenceCandidate[] {
  const ranked: RankedPath[] = [];
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate, query);
    if (score !== undefined) ranked.push({ candidate, score });
  }
  ranked.sort((left, right) =>
    right.score - left.score
    || kindRank(left.candidate.kind) - kindRank(right.candidate.kind)
    || (query === "" ? 0 : left.candidate.path.length - right.candidate.path.length)
    || compareText(left.candidate.path, right.candidate.path));
  return ranked.slice(0, limit).map((entry) => entry.candidate);
}

function scoreCandidate(candidate: FileReferenceCandidate, query: string): number | undefined {
  if (query === "") return 0;
  const path = candidate.path.toLowerCase();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const needle = query.toLowerCase();
  const directoryBonus = candidate.kind === "directory" ? 25 : 0;
  if (name === needle) return 1_000 + directoryBonus;
  if (name.startsWith(needle)) return 900 + directoryBonus;
  if (name.includes(needle)) return 700 + directoryBonus;
  if (path.includes(needle)) return 500 + directoryBonus;
  const subsequence = subsequenceScore(path, needle);
  return subsequence === undefined ? undefined : 300 + subsequence + directoryBonus;
}

function subsequenceScore(target: string, query: string): number | undefined {
  let targetIndex = 0;
  let gap = 0;
  for (const character of query) {
    const found = target.indexOf(character, targetIndex);
    if (found < 0) return undefined;
    gap += found - targetIndex;
    targetIndex = found + 1;
  }
  return Math.max(0, 100 - gap);
}

function kindRank(kind: FileReferenceCandidate["kind"]): number {
  return kind === "directory" ? 0 : 1;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function errorReason(reason: unknown, fallback: string): Error {
  return reason instanceof Error ? reason : new Error(fallback, { cause: reason });
}

function waitForPromise<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(errorReason(signal.reason, "file search aborted"));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = (): void => { rejectPromise(errorReason(signal.reason, "file search aborted")); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(errorReason(error, "file search index failed"));
      },
    );
  });
}

type ReferenceAgent = Parameters<LocalFileReferenceService["list"]>[0];

interface WorkingDirectorySlice {
  ensure(agent: ReferenceAgent, signal?: AbortSignal): Promise<string>;
}

/**
 * File-reference provider routing WSL workspaces to the resident agent's
 * routed filesystem while keeping `LocalFileReferenceService` for host
 * workspaces, prompts, and agent lifecycle handling.
 */
export class WslFileReferenceService extends LocalFileReferenceService {
  static inject = ["agents", "workingDirectory", "fs"];

  private readonly wslConfig: WslFileSearchConfig;
  private readonly remoteWorkspaceStore: string;
  private readonly wslSearches = new Map<ReferenceAgent, { cwd: string; search: WslWorkspaceFileSearch }>();

  /**
   * @param ctx - the row's context.
   * @param config - upstream-compatible discovery tunables.
   */
  constructor(ctx: Context, config: WslFileReferenceConfig = {}) {
    super(ctx, config);
    this.remoteWorkspaceStore = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
    this.wslConfig = {
      maxResults: config.maxResults ?? DEFAULT_MAX_RESULTS,
      maxEntries: config.maxEntries ?? DEFAULT_MAX_ENTRIES,
      excludedDirectories: config.excludedDirectories ?? DEFAULT_EXCLUDED_DIRECTORIES,
    };
    ctx.on("agent/disposed", ({ agent }) => {
      this.wslSearches.get(agent)?.search.dispose();
      this.wslSearches.delete(agent);
    });
    ctx.on("session/event", (session, event) => {
      if (event.type !== "tool/result") return;
      for (const [agent, cached] of this.wslSearches) {
        if (agent.session === session || agent.session.id === session.id) cached.search.invalidate();
      }
    });
    ctx.effect(() => async () => {
      for (const cached of this.wslSearches.values()) cached.search.dispose();
      this.wslSearches.clear();
    }, "file-reference-wsl: search cache");
  }

  override async list(agent: ReferenceAgent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    const workingDirectory = this.ctx.get("workingDirectory") as WorkingDirectorySlice | undefined;
    if (workingDirectory === undefined) {
      throw new Error("file-reference-wsl: workingDirectory service is unavailable");
    }
    const cwd = await workingDirectory.ensure(agent, signal);
    const remotePlaceholder = mapRemoteWorkspaceLocalPathSync(this.remoteWorkspaceStore, cwd) !== undefined;
    if (!isWslUnc(cwd) && !remotePlaceholder) {
      const stale = this.wslSearches.get(agent);
      if (stale !== undefined) {
        stale.search.dispose();
        this.wslSearches.delete(agent);
      }
      return super.list(agent, query, signal);
    }
    const existing = this.wslSearches.get(agent);
    if (existing !== undefined && existing.cwd === cwd) return existing.search.list(query, signal);
    existing?.search.dispose();
    const created = { cwd, search: new WslWorkspaceFileSearch(this.ctx.fs, cwd, this.wslConfig) };
    this.wslSearches.set(agent, created);
    return created.search.list(query, signal);
  }
}

/**
 * The row the loader mounts: register {@link WslFileReferenceService} under
 * the `fileReferences` service name, waiting for an outgoing provider on live
 * recomposition.
 */
export default class WslFileReferenceRow {
  static Config: z<WslFileReferenceConfig> = z.intersect([
    LocalFileReferenceService.Config,
    z.object({ remoteWorkspaceStore: z.string().default("") }),
  ]);
  static inject = WslFileReferenceService.inject;

  /**
   * @param ctx - the row's context.
   * @param config - upstream-compatible discovery tunables.
   */
  constructor(ctx: Context, config: WslFileReferenceConfig = {}) {
    mountTakeover(ctx, "fileReferences", () => { new WslFileReferenceService(ctx, config); });
  }
}
