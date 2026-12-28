/**
 * Linked-worktree Git-directory grants for WSL sessions — the distro-side
 * mirror of upstream `@deepseek-ai/dsh-sandbox-policy-git` (9734c86e62, first
 * released in 0.2.3-alpha.3). Upstream registers the shared Git directory of
 * a linked worktree through `ctx.sandboxPolicy.registerWritableRoot`, but its
 * win32 gate skips Windows hosts on the premise that "Windows process
 * confinement ignores additional writable directories". That premise does
 * not hold for this plugin: a distro session's confined commands run under
 * the distro's bwrap, which DOES honor the additional roots
 * (`effectiveWritableRoots` → `writable-roots` UNC→Linux translation). So a
 * Windows+WSL session working in a linked worktree created inside the distro
 * gets the same automatic grant here, registered in the host-canonical UNC
 * spelling the policy and the fence already speak.
 *
 * The lifecycle mirrors upstream's: one grant per live Session, read on
 * `agent/created` and after every `working-directory/access`, released on
 * `workspace-root/change` (prepend, before another observer resolves a
 * policy) and on `agent/disposed`. The detection is reimplemented peer-free
 * from upstream's `linked-worktree.ts` algorithm — the experimental package
 * is not a peer — over the root routed filesystem, with explicit win32 path
 * semantics because the coordinates are Windows UNC spellings on every
 * platform this plugin's tests run on.
 *
 * Advisory by construction: a layout read failure warns once per directory
 * and grants nothing; a cancelled read decides nothing. The row never blocks
 * a command — reads ride the same agent the filesystem uses.
 *
 * This is a TypeScript source built to `lib/worktree-grants.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/worktree-grants
 */

import { win32 } from "node:path";
import z from "@deepseek-ai/schemastery";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import { isWorldPathUnder, isWslUnc, linuxPathContains, posixToUnc, uncToPosix } from "./paths.js";
import { distroOfUnc } from "./distro-route.js";
import { resolveExecHostDistro } from "./provider-common.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { configuredWritableRootsForDistro } from "./writable-roots.js";

export const name = "wsl-worktree-grants";

/** Optional configuration for Layer B placeholder resolution. */
export const Config = z.object({
  remoteWorkspaceStore: z.string().default(""),
});

/** Validated config shape for {@link apply}. */
export interface WorktreeGrantsConfig {
  /** Official remote-workspace placeholder store; empty selects the default store. */
  remoteWorkspaceStore?: string;
}

/**
 * The services the row consumes. Cordis 4 refuses an undeclared read, so all
 * three are named; a composition without one fails this row's activation
 * loudly (a missing service is a composition error, not a degradation).
 */
export const inject = ["fs", "sandboxPolicy", "workingDirectory"];

/** The Session identity the grant table keys on; only identity is read. */
type SessionLike = object;

/** The Agent shape the lifecycle events carry. */
interface AgentLike {
  session: SessionLike;
}

/** The working-directory slice: the committed directory of a Session. */
interface WorkingDirectorySlice {
  get: (session: SessionLike) => string;
}

/** The sandbox-policy slice: the session grants and the registration seam. */
interface SandboxPolicySlice {
  resolve: (query?: { session?: SessionLike }) => { additionalWritableRoots?: readonly string[] };
  registerWritableRoot: (session: SessionLike, directory: string) => () => void;
}

/** The cordis context slice this service consumes. */
interface WorktreeGrantsContext {
  fs: FileSystem;
  sandboxPolicy: SandboxPolicySlice;
  workingDirectory: WorkingDirectorySlice;
  get?: (name: string) => unknown;
  logger?: { warn?: (message: string) => void, debug?: (message: string) => void };
  on: {
    (event: "agent/created", listener: (payload: { agent: AgentLike, signal?: AbortSignal }) => void | Promise<void>): () => void;
    (event: "working-directory/access", listener: (payload: { agent: AgentLike, signal?: AbortSignal }, next: () => Promise<string>) => Promise<string>): () => void;
    (event: "session/event", listener: (session: SessionLike, event: { type: string, data?: { cwd?: string } }) => void, options?: { prepend?: boolean }): () => void;
    (event: "agent/disposed", listener: (payload: { agent: AgentLike }) => void): () => void;
  };
  effect: (setup: () => () => void | Promise<void>) => void;
}

/** One Session's registered Git directory, with the directory it was read for. */
interface Grant {
  readonly root: string;
  readonly directory: string;
  readonly dispose: () => void;
}

/** A linked worktree's shared Git directory and the directory inside it that names the worktree. */
interface LinkedWorktree {
  /** Canonical Git directory shared by every checkout of the repository. */
  readonly common: string;
  /** Canonical `<common>/worktrees/<name>` directory whose pointer files name the worktree. */
  readonly administration: string;
}

/** The `gitdir:` line of a linked worktree's `.git` file. */
const GITDIR_POINTER = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m;

/** Byte cap of one pointer file, which holds one path line. */
const POINTER_BYTES = 8192;

/**
 * Whether canonical `path` is canonical `root` or lies below it. The
 * coordinates are UNC spellings, but the Linux portion behind the share is
 * ext4 (case-sensitive), so only the share prefix is folded: a sibling whose
 * path differs only by letter case is a different directory. `win32.relative`
 * would fold the whole path and mistake one for the other.
 *
 * @param root - canonical absolute directory.
 * @param path - canonical absolute path.
 * @returns whether `root` contains `path`.
 */
function within(root: string, path: string): boolean {
  return isWorldPathUnder(path, root);
}

/**
 * The temp areas every `workspace-write` confinement makes writable, in the
 * Linux spelling `uncToPosix` answers for a WSL coordinate.
 */
const SCRATCH_AREA_ROOTS = ["/tmp", "/var/tmp", "/dev/shm"] as const;

/**
 * Whether a WSL coordinate lies inside a temp area. A Git directory there is
 * one the model can author wholesale and whose pointer files it can rewrite
 * afterwards, so a grant for it can never be told from a forged one.
 *
 * @param path - the canonical UNC path.
 * @returns true when the path is below `/tmp`, `/var/tmp` or `/dev/shm`.
 */
function inScratchArea(path: string): boolean {
  const parsed = uncToPosix(path);
  if (parsed === undefined) return false;
  return SCRATCH_AREA_ROOTS.some((root) => linuxPathContains(parsed.linuxPath, root));
}

/**
 * The trimmed text of the regular file `name` in `directory`; undefined when
 * it is not a regular file or is blank.
 *
 * @param fs - the routed root filesystem.
 * @param name - the file name.
 * @param directory - the directory it lives in.
 * @param signal - cancellation.
 * @returns the pointer text, or undefined.
 */
async function pointer(fs: FileSystem, name: string, directory: string, signal: AbortSignal): Promise<string | undefined> {
  if ((await fs.lstat(name, { cwd: directory }, signal))?.type !== "file") return undefined;
  const bytes = await fs.readBytes(await fs.resolve(name, { cwd: directory, signal }), signal, POINTER_BYTES);
  const text = new TextDecoder().decode(bytes).trim();
  return text.length === 0 ? undefined : text;
}

/**
 * Resolve a path to the existing directory it names.
 *
 * @param fs - the routed root filesystem.
 * @param path - directory, absolute or relative to `cwd`.
 * @param cwd - directory a relative `path` resolves from.
 * @param signal - cancellation.
 * @returns the canonical directory, or undefined.
 */
async function directoryAt(fs: FileSystem, path: string, cwd: string, signal: AbortSignal): Promise<string | undefined> {
  const target = await fs.resolve(path, { cwd, signal });
  return (await fs.stat(target, signal))?.type === "directory" ? fs.processPath(target) : undefined;
}

/**
 * Whether `common` holds the entries Git requires of a repository's Git
 * directory: `HEAD`, `objects`, and `refs`.
 *
 * @param fs - the routed root filesystem.
 * @param common - the candidate Git directory.
 * @param signal - cancellation.
 * @returns whether the layout is a Git directory.
 */
async function gitDirectory(fs: FileSystem, common: string, signal: AbortSignal): Promise<boolean> {
  const [head, objects, refs] = await Promise.all([
    fs.lstat("HEAD", { cwd: common }, signal),
    fs.lstat("objects", { cwd: common }, signal),
    fs.lstat("refs", { cwd: common }, signal),
  ]);
  return head?.type === "file" && objects?.type === "directory" && refs?.type === "directory";
}

/**
 * Find the Git directory that the linked worktree at `root` shares with its
 * repository — upstream `linked-worktree.ts`'s algorithm, peer-free:
 * `<root>/.git` points at `<common>/worktrees/<name>`, whose `commondir`
 * resolves to `<common>` and whose `gitdir` resolves to `<root>/.git`, and
 * `<common>` holds `HEAD`, `objects`, and `refs`. A `<common>` that contains
 * `root` or lies inside it yields nothing; the main checkout, a subdirectory
 * of a checkout, and a submodule checkout yield nothing.
 *
 * @param fs - the routed root filesystem.
 * @param root - absolute directory a Session works in.
 * @param signal - cancellation.
 * @returns the canonical directories, or undefined when `root` is not such a worktree.
 */
async function linkedWorktree(fs: FileSystem, root: string, signal: AbortSignal): Promise<LinkedWorktree | undefined> {
  const checkout = await directoryAt(fs, root, root, signal);
  if (checkout === undefined) return undefined;
  const target = GITDIR_POINTER.exec(await pointer(fs, ".git", checkout, signal) ?? "")?.[1];
  if (target === undefined) return undefined;
  const administration = await directoryAt(fs, target, checkout, signal);
  if (administration === undefined || win32.basename(win32.dirname(administration)) !== "worktrees") return undefined;
  const common = win32.dirname(win32.dirname(administration));
  const commonPointer = await pointer(fs, "commondir", administration, signal);
  if (commonPointer === undefined || await directoryAt(fs, commonPointer, administration, signal) !== common) return undefined;
  const back = await pointer(fs, "gitdir", administration, signal);
  if (back === undefined) return undefined;
  if (fs.processPath(await fs.resolve(back, { cwd: administration, signal })) !== win32.join(checkout, ".git")) return undefined;
  if (within(common, checkout) || within(checkout, common)) return undefined;
  return await gitDirectory(fs, common, signal) ? { common, administration } : undefined;
}

/**
 * Resolve a linked worktree's shared Git directory for reuse by callers
 * outside the root lifecycle row (for example, WSL execution-host sandbox
 * grants). Refuses layouts in temp scratch areas and any directory the caller
 * flags as already writable.
 *
 * @param fs - routed filesystem serving `root`.
 * @param root - absolute directory to inspect (UNC coordinate).
 * @param signal - cancellation signal.
 * @param isAlreadyGranted - optional forgery check for the administration dir.
 * @returns canonical shared Git directory (UNC), or undefined.
 */
export async function findLinkedWorktreeCommonDir(
  fs: FileSystem,
  root: string,
  signal: AbortSignal,
  isAlreadyGranted?: (administration: string) => Promise<boolean>,
): Promise<string | undefined> {
  const found = await linkedWorktree(fs, root, signal);
  if (found === undefined) return undefined;
  if (inScratchArea(found.common) || inScratchArea(found.administration)) return undefined;
  if (isAlreadyGranted !== undefined && await isAlreadyGranted(found.administration)) return undefined;
  return found.common;
}

/**
 * Mount the grant lifecycle.
 *
 * @param ctx - the cordis context (the composition root, where the routed
 *   filesystem, the sandbox policy, and the working-directory service live).
 */
export function apply(ctx: WorktreeGrantsContext, config: WorktreeGrantsConfig = {}): void {
  const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  const grants = new Map<SessionLike, Grant>();
  const warned = new WeakMap<SessionLike, string>();
  const disposed = new WeakSet<AgentLike>();
  const reads = new Set<Promise<void>>();
  const lifetime = new AbortController();
  ctx.effect(() => async () => {
    lifetime.abort(new Error("worktree-grants disposed"));
    await Promise.allSettled(reads);
    for (const session of [...grants.keys()]) release(session);
  });

  /**
   * Drop one Session's grant, if any.
   *
   * @param session - the Session whose grant ends.
   */
  function release(session: SessionLike): void {
    grants.get(session)?.dispose();
    grants.delete(session);
  }

  /**
   * Whether the Session can already write the pointer files that name
   * `found.common` through a directory another party granted it.
   *
   * A layout inside a temp area is forgeable by construction: the temp areas
   * are writable in every confinement, so no operator grant is needed to
   * rewrite the pointer files — the grant is refused outright, and the
   * registered directory is checked beside the administering one so a
   * `common` under `/var/tmp` is never registered as an additional root.
   *
   * @param session - the Session asking for the grant.
   * @param found - the detected layout.
   * @param signal - cancellation.
   * @returns whether an existing grant already covers the administration directory.
   */
  async function forgeable(session: SessionLike, found: LinkedWorktree, signal: AbortSignal): Promise<boolean> {
    if (grants.get(session)?.directory === found.common) return false;
    if (inScratchArea(found.common) || inScratchArea(found.administration)) return true;
    for (const granted of ctx.sandboxPolicy.resolve({ session }).additionalWritableRoots ?? []) {
      const directory = await directoryAt(ctx.fs, granted, granted, signal);
      if (directory !== undefined && within(directory, found.administration)) return true;
    }
    const distro = distroOfUnc(found.common);
    if (distro !== undefined) {
      // Row-level `writableRoots` / `writableRootsByDistro` grants are part of
      // the command plane's effective writable set too. If one of them
      // already covers the shared Git directory (or its administering child),
      // the session can rewrite the pointer files and forging is possible;
      // do not add a grant that makes the attack indistinguishable from a
      // legitimate one — the same refusal applies as for policy grants.
      for (const linuxRoot of await configuredWritableRootsForDistro(distro, signal)) {
        const granted = posixToUnc(distro, linuxRoot);
        const directory = await directoryAt(ctx.fs, granted, granted, signal);
        if (directory !== undefined && within(directory, found.administration)) return true;
      }
    }
    return false;
  }

  /**
   * Read the layout of `inspectRoot` (UNC) and replace the Session's grant for
   * `root` (the Session's working-directory key) with its result; never rejects.
   *
   * @param agent - the Session's agent.
   * @param root - the directory key recorded by `workingDirectory.get`.
   * @param inspectRoot - the UNC coordinate of the checkout to inspect.
   * @param caller - the caller's cancellation, if any.
   */
  async function read(agent: AgentLike, root: string, inspectRoot: string, caller: AbortSignal | undefined): Promise<void> {
    const session = agent.session;
    // A grant read for another directory ends before this directory is read.
    if (grants.get(session)?.root !== root) release(session);
    const signal = caller === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, caller]);
    let directory: string | undefined;
    try {
      const found = await linkedWorktree(ctx.fs, inspectRoot, signal);
      directory = found === undefined || await forgeable(session, found, signal) ? undefined : found.common;
    } catch (error) {
      // A cancelled read decides nothing: the grant the Session holds for
      // this directory stays.
      if (signal.aborted) return;
      if (warned.get(session) !== root) {
        warned.set(session, root);
        ctx.logger?.warn?.(`worktree-grants: could not read the Git layout of ${JSON.stringify(inspectRoot)}; its Git directory is not writable: ${String(error)}`);
      }
    }
    // A directory change during the read has its own read after it.
    if (signal.aborted || disposed.has(agent) || ctx.workingDirectory.get(session) !== root) return;
    if (grants.get(session)?.directory === directory) return;
    release(session);
    if (directory === undefined) return;
    try {
      grants.set(session, { root, directory, dispose: ctx.sandboxPolicy.registerWritableRoot(session, directory) });
    } catch (error) {
      // The policy service may refuse new effects from the start of its
      // unload, before `lifetime` aborts.
      ctx.logger?.debug?.(`worktree-grants: could not register ${JSON.stringify(directory)}: ${String(error)}`);
    }
  }

  /**
   * Start one read that the row's unload waits for. Reads both Layer A UNC
   * workspaces and Layer B remote-workspace placeholder paths that map to a
   * WSL execution host; drive-letter sessions keep the shipped Windows
   * confinement.
   *
   * @param agent - the Session's agent.
   * @param root - the directory the Session works in.
   * @param caller - the caller's cancellation, if any.
   */
  function sync(agent: AgentLike, root: string, caller: AbortSignal | undefined): void {
    let inspectRoot: string | undefined;
    if (isWslUnc(root)) {
      inspectRoot = root;
    } else if (store.length > 0) {
      try {
        const mapped = mapRemoteWorkspaceLocalPathSync(store, root);
        if (mapped !== undefined) {
          const distro = resolveExecHostDistro(ctx, mapped.host);
          if (distro.length > 0) inspectRoot = posixToUnc(distro, mapped.remotePath);
        }
      } catch {
        // Broken placeholder markers grant nothing.
      }
    }
    if (inspectRoot === undefined) {
      release(agent.session);
      return;
    }
    const pending = read(agent, root, inspectRoot, caller).finally(() => reads.delete(pending));
    reads.add(pending);
  }

  ctx.on("agent/created", async ({ agent, signal }) => {
    sync(agent, ctx.workingDirectory.get(agent.session), signal);
  });
  // Every Host move and the validation before each model request pass
  // through this waterfall.
  ctx.on("working-directory/access", async ({ agent, signal }, next) => {
    const directory = await next();
    sync(agent, directory, signal);
    return directory;
  });
  // A grant ends in the step that commits the Session's move, before another
  // observer of the move resolves a policy.
  ctx.on("session/event", (session, event) => {
    if (event.type === "workspace-root/change" && grants.get(session)?.root !== event.data?.cwd) release(session);
  }, { prepend: true });
  ctx.on("agent/disposed", ({ agent }) => {
    disposed.add(agent);
    release(agent.session);
  });
}
