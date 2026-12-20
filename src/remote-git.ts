/**
 * Remote git snapshot/diff primitives for WSL workspaces (B1 diff foundation).
 *
 * All scratch data stays on the execution host: a private index/object store
 * is created under /tmp inside the distro, `git add` writes only there, and
 * diff/blob reads use those private object directories. Host Node never opens
 * the remote work tree. Commands run with danger-full-access solely because
 * the private scratch directory must be writable; every mutating git command
 * carries explicit GIT_INDEX_FILE/GIT_OBJECT_DIRECTORY and optional locks are
 * disabled so the repository's own index/objects are never modified.
 *
 * @module dsh-plugin-wsl-env/remote-git
 */

import { z as zod } from "zod";
import type { ExecHostHandle, ExecHostRegistry, ExecHostRunner } from "@deepseek-ai/dsh-exec-host";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";

const snapshotSchema = zod.object({
  root: zod.string(),
  gitDir: zod.string(),
  objects: zod.string(),
  scratch: zod.string(),
  tree: zod.string(),
});

const diffSchema = zod.object({
  stdout: zod.string(),
  truncated: zod.boolean(),
});

const blobSchema = zod.object({
  stdout: zod.string(),
  truncated: zod.boolean(),
  size: zod.number().optional(),
});

const blobLocationSchema = zod.union([
  zod.object({ kind: zod.literal("blob"), oid: zod.string(), size: zod.number() }),
  zod.object({ kind: zod.literal("absent") }),
  zod.object({ kind: zod.literal("other") }),
]);

/** Private snapshot locations and resulting tree id on one WSL host. */
export type RemoteGitSnapshot = zod.infer<typeof snapshotSchema>;

/** Collected diff output and truncation fact. */
export type RemoteGitDiff = zod.infer<typeof diffSchema>;

/** Location of one path in a remote snapshot tree. */
export type RemoteGitBlobLocation = zod.infer<typeof blobLocationSchema>;

/** Remote snapshot/diff engine bound to one registered execution host. */
export class RemoteGitSnapshots {
  private readonly handle: ExecHostHandle;
  private readonly snapshotRun: ExecHostRunner<{ root: string }, RemoteGitSnapshot>;
  private readonly diffRun: ExecHostRunner<{ root: string; beforeObjects: string; afterObjects: string; beforeTree: string; afterTree: string }, RemoteGitDiff>;
  private readonly blobRun: ExecHostRunner<{ root: string; objects: string; oid: string; maxBytes: number }, zod.infer<typeof blobSchema>>;
  private readonly locateRun: ExecHostRunner<{ root: string; objects: string; tree: string; path: string }, RemoteGitBlobLocation>;
  private readonly cleanupRun: ExecHostRunner<{ scratch: string }, { removed: boolean }>;

  /**
   * @param execHosts - official execution-host registry.
   * @param handleName - registered WSL execution-host handle.
   */
  constructor(execHosts: Pick<ExecHostRegistry, "define" | "handle">, handleName: string) {
    this.handle = execHosts.handle(handleName);
    this.snapshotRun = execHosts.define(async ({ root }, env) => {
      const mk = await env.exec(["mktemp", "-d", "/tmp/dsh-wsl-snapshot-XXXXXX"]);
      if (mk.exitCode !== 0) throw new Error(`remote snapshot: mktemp failed: ${mk.stderr.trim()}`);
      const scratch = mk.stdout.trim();
      const cleanup = async () => { await env.exec(["rm", "-rf", scratch]); };
      let objects = `${scratch}/objects`;
      const index = `${scratch}/index`;
      try {
        const mkdir = await env.exec(["mkdir", "-p", objects]);
        if (mkdir.exitCode !== 0) throw new Error(`remote snapshot: mkdir failed: ${mkdir.stderr.trim()}`);
        const found = await env.exec(["git", "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-path", "objects"], { cwd: root });
        let repoRoot: string;
        let gitDir: string;
        let privateGit = false;
        let repoObjects: string | undefined;
        const head = ["env", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0"];
        if (found.exitCode !== 0) {
          // A workspace need not be a git repository. Capture it into a private
          // bare repository under the scratch directory; the user's folder gets
          // no .git directory and its files are only read by git add.
          privateGit = true;
          repoRoot = root;
          gitDir = `${scratch}/gitdir`;
          objects = `${gitDir}/objects`;
          const initialized = await env.exec(["git", "init", "--bare", "--quiet", gitDir], { cwd: root });
          if (initialized.exitCode !== 0) throw new Error(`remote snapshot: initializing private gitdir failed: ${initialized.stderr.trim()}`);
        } else {
          const lines = found.stdout.trim().split("\n").map((line) => line.trim());
          repoRoot = lines[0] ?? "";
          gitDir = lines[1] ?? "";
          const objectPath = lines[2] ?? "";
          if (!repoRoot.startsWith("/") || !gitDir.startsWith("/") || objectPath.length === 0) {
            throw new Error("remote snapshot: git rev-parse returned an unexpected path");
          }
          repoObjects = objectPath.startsWith("/") ? objectPath : `${root.replace(/\/$/u, "")}/${objectPath}`;
          const copied = await env.exec(["cp", `${gitDir}/index`, index]);
          if (copied.exitCode !== 0 && !/No such file|not found|ENOENT/iu.test(copied.stderr)) {
            throw new Error(`remote snapshot: copying the repository index failed: ${copied.stderr.trim()}`);
          }
          const base = [...head, `GIT_INDEX_FILE=${index}`, `GIT_OBJECT_DIRECTORY=${objects}`, `GIT_ALTERNATE_OBJECT_DIRECTORIES=${repoObjects}`];
          // The copied index carries cached stat data from the host repo. Clear
          // only the private index's entries; the repository's index is untouched.
          const cleared = await env.exec([...base, "git", "rm", "--cached", "-r", "--quiet", "--ignore-unmatch", "."], { cwd: repoRoot });
          if (cleared.exitCode !== 0) throw new Error(`remote snapshot: clearing the private index failed: ${cleared.stderr.trim()}`);
        }
        const base = [...head, `GIT_INDEX_FILE=${index}`, `GIT_OBJECT_DIRECTORY=${objects}`, ...(repoObjects === undefined ? [] : [`GIT_ALTERNATE_OBJECT_DIRECTORIES=${repoObjects}`])];
        const gitArgs = privateGit ? [`--git-dir=${gitDir}`, `--work-tree=${repoRoot}`] : [];
        const added = await env.exec([...base, "git", ...gitArgs, "add", "--all", "--ignore-errors"], { cwd: repoRoot });
        if (added.exitCode !== 0 && added.exitCode !== 1) {
          throw new Error(`remote snapshot: git add failed: ${added.stderr.trim()}`);
        }
        const written = await env.exec([...base, "git", ...gitArgs, "write-tree"], { cwd: repoRoot });
        if (written.exitCode !== 0) throw new Error(`remote snapshot: git write-tree failed: ${written.stderr.trim()}`);
        const tree = written.stdout.trim();
        if (!/^[0-9a-f]{40,64}$/u.test(tree)) throw new Error("remote snapshot: git write-tree returned no tree id");
        return { root: repoRoot, gitDir, objects, scratch, tree };
      } catch (error) {
        // Preserve the original snapshot failure even when cancellation or a
        // dropped daemon also makes the best-effort scratch cleanup fail.
        await cleanup().catch(() => {});
        throw error;
      }
    }, { result: snapshotSchema });

    this.diffRun = execHosts.define(async ({ root, beforeObjects, afterObjects, beforeTree, afterTree }, env) => {
      if (!beforeObjects.startsWith("/tmp/dsh-wsl-snapshot-") || !afterObjects.startsWith("/tmp/dsh-wsl-snapshot-")) {
        throw new Error("remote diff: snapshot object directories must be private /tmp/dsh-wsl-snapshot-* paths");
      }
      const privateGitDir = beforeObjects.endsWith("/gitdir/objects") ? beforeObjects.slice(0, -"/objects".length) : undefined;
      const result = await env.exec([
        "env", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0",
        `GIT_ALTERNATE_OBJECT_DIRECTORIES=${beforeObjects}:${afterObjects}`,
        ...(privateGitDir === undefined ? [] : [`GIT_DIR=${privateGitDir}`]),
        "git", "diff-tree", "-r", "-M", "-z", "--numstat", beforeTree, afterTree,
      ], { cwd: root });
      if (result.exitCode !== 0) throw new Error(`remote diff: git diff-tree failed: ${result.stderr.trim()}`);
      return { stdout: result.stdout, truncated: result.stdoutTruncated };
    }, { result: diffSchema });

    this.blobRun = execHosts.define(async ({ root, objects, oid, maxBytes }, env) => {
      if (!objects.startsWith("/tmp/dsh-wsl-snapshot-")) {
        throw new Error("remote blob: object directory must be a private /tmp/dsh-wsl-snapshot-* path");
      }
      const base = ["env", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", `GIT_ALTERNATE_OBJECT_DIRECTORIES=${objects}`, ...(objects.endsWith("/gitdir/objects") ? [`GIT_DIR=${objects.slice(0, -"/objects".length)}`] : [])];
      const sized = await env.exec([...base, "git", "cat-file", "-s", oid], { cwd: root });
      if (sized.exitCode !== 0) throw new Error(`remote blob: git cat-file -s failed: ${sized.stderr.trim()}`);
      const size = Number(sized.stdout.trim());
      if (!Number.isFinite(size) || size < 0) throw new Error("remote blob: git returned no usable blob size");
      if (size > maxBytes) return { stdout: "", truncated: true, size };
      const result = await env.exec([...base, "git", "cat-file", "blob", oid], { cwd: root });
      if (result.exitCode !== 0) throw new Error(`remote blob: git cat-file blob failed: ${result.stderr.trim()}`);
      return { stdout: result.stdout, truncated: result.stdoutTruncated, size };
    }, { result: blobSchema });

    this.locateRun = execHosts.define(async ({ root, objects, tree, path }, env) => {
      if (!objects.startsWith("/tmp/dsh-wsl-snapshot-")) {
        throw new Error("remote locate: object directory must be a private /tmp/dsh-wsl-snapshot-* path");
      }
      const result = await env.exec([
        "env", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0",
        `GIT_ALTERNATE_OBJECT_DIRECTORIES=${objects}`,
        ...(objects.endsWith("/gitdir/objects") ? [`GIT_DIR=${objects.slice(0, -"/objects".length)}`] : []),
        "git", "ls-tree", "-z", "-l", tree, "--", path,
      ], { cwd: root });
      if (result.exitCode !== 0) throw new Error(`remote locate: git ls-tree failed: ${result.stderr.trim()}`);
      const entry = result.stdout.split("\0")[0] ?? "";
      if (entry.length === 0) return { kind: "absent" };
      const match = /^\d+ (\S+) ([0-9a-f]+) +([0-9]+|-)\t/u.exec(entry);
      if (match === null) throw new Error("remote locate: git ls-tree returned a malformed entry");
      if (match[1] !== "blob" || match[3] === "-") return { kind: "other" };
      const size = Number(match[3]);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("remote locate: git ls-tree returned no usable blob size");
      return { kind: "blob", oid: match[2] ?? "", size };
    }, { result: blobLocationSchema });

    this.cleanupRun = execHosts.define(async ({ scratch }, env) => {
      if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+$/u.test(scratch) || scratch.includes("..")) {
        throw new Error("remote git cleanup: refusing a path outside /tmp/dsh-wsl-snapshot-*");
      }
      const result = await env.exec(["rm", "-rf", scratch]);
      if (result.exitCode !== 0) throw new Error(`remote git cleanup failed: ${result.stderr.trim()}`);
      return { removed: true };
    }, { result: zod.object({ removed: zod.boolean() }) });
  }

  /** Snapshot the whole worktree into private objects/index on the execution host. */
  async snapshot(workspaceRoot: string, signal: AbortSignal): Promise<RemoteGitSnapshot> {
    const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
    if (root === undefined) throw new RangeError("remote-git: workspaceRoot is required");
    return this.snapshotRun(this.handle, { root }, {
      signal,
      sandbox: { mode: "danger-full-access", workspaceRoot: root },
    });
  }

  /** Return `git diff-tree --numstat -z` output between two remote snapshots. */
  async diffTrees(root: string, before: RemoteGitSnapshot, after: RemoteGitSnapshot, signal: AbortSignal): Promise<RemoteGitDiff> {
    return this.diffRun(this.handle, {
      root,
      beforeObjects: before.objects,
      afterObjects: after.objects,
      beforeTree: before.tree,
      afterTree: after.tree,
    }, { signal, sandbox: { mode: "danger-full-access", workspaceRoot: root } });
  }

  /** Read one snapshot blob on the execution host, capped by maxBytes. */
  async blobText(root: string, snapshot: RemoteGitSnapshot, oid: string, maxBytes: number, signal: AbortSignal) {
    if (!/^[0-9a-f]{40,64}$/u.test(oid)) throw new RangeError("remote-git: invalid blob id");
    return this.blobRun(this.handle, { root, objects: snapshot.objects, oid, maxBytes }, {
      signal,
      sandbox: { mode: "danger-full-access", workspaceRoot: root },
    });
  }

  /** Locate one path in a remote snapshot tree and return its blob id/size or absent/other. */
  async findBlob(root: string, snapshot: RemoteGitSnapshot, path: string, signal: AbortSignal): Promise<RemoteGitBlobLocation> {
    if (typeof path !== "string" || path.length === 0 || path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) {
      throw new RangeError("remote-git: snapshot path must be relative and NUL/..-free");
    }
    return this.locateRun(this.handle, { root, objects: snapshot.objects, tree: snapshot.tree, path }, {
      signal,
      sandbox: { mode: "danger-full-access", workspaceRoot: root },
    });
  }

  /** Delete one private snapshot scratch directory after diffing. */
  async disposeSnapshot(scratch: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    return this.cleanupRun(this.handle, { scratch }, {
      signal,
      sandbox: { mode: "danger-full-access", workspaceRoot: "/" },
    });
  }
}
