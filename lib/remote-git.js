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
 * The workspace is untrusted input: its `.git/config` may name a program to
 * run (`core.fsmonitor`, `filter.<name>.clean/process`, `core.hooksPath`,
 * `diff.<name>.textconv`). With no sandbox around these calls that program
 * would execute at every turn boundary, so no git invocation here loads a
 * config file the workspace controls. System and global config are switched
 * off (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`, and `HOME` inside
 * the scratch directory for git releases older than 2.32); fsmonitor and hooks
 * are forced off; and the snapshot runs from a private gitdir under the
 * scratch directory whose config holds only the inert `core.*` basics copied
 * from the repository (file mode, symlink, case and line-ending handling).
 * The repository's hooks, filters, fsmonitor, external diff and aliases never
 * run; the work tree, its `.gitignore` and `.git/info/exclude` still apply.
 *
 * Each `execHosts.define` runner is serialized to the daemon as source, so
 * every runner below is self-contained: nothing outside its own body is in
 * scope remotely, and the git guards and inert `core.*` allow-list are spelled
 * out inline in each runner.
 *
 * @module dsh-plugin-wsl-env/remote-git
 */
import { z as zod } from "zod";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";
const snapshotSchema = zod.object({
    root: zod.string(),
    /** Private bare gitdir the snapshot ran from; its config is this module's own. */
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
const sweepSchema = zod.object({
    scanned: zod.number(),
    removed: zod.number(),
});
/** Default cap on unignored files allowed in a non-git fallback snapshot. */
export const DEFAULT_MAX_NON_GIT_FILES = 10_000;
/** Default cap on total unignored regular-file bytes in a non-git fallback snapshot (128 MiB). */
export const DEFAULT_MAX_NON_GIT_BYTES = 128 * 1024 * 1024;
/** Default minimum age before an unreferenced `/tmp/dsh-wsl-snapshot-*` directory is swept (24 hours). */
export const DEFAULT_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Default maximum number of orphan scratch directories removed per sweep pass. */
export const DEFAULT_ORPHAN_MAX_REMOVALS = 64;
/** Remote snapshot/diff engine bound to one registered execution host. */
export class RemoteGitSnapshots {
    handle;
    maxNonGitFiles;
    maxNonGitBytes;
    orphanMaxAgeMs;
    orphanMaxRemovals;
    snapshotRun;
    diffRun;
    blobRun;
    locateRun;
    cleanupRun;
    sweepOrphansRun;
    /**
     * @param execHosts - official execution-host registry.
     * @param handleName - registered WSL execution-host handle.
     * @param options - optional non-git guardrail and orphan sweep limits.
     */
    constructor(execHosts, handleName, options = {}) {
        this.handle = execHosts.handle(handleName);
        this.maxNonGitFiles = validateNonNegativeInt(options.maxNonGitFiles, DEFAULT_MAX_NON_GIT_FILES, "maxNonGitFiles");
        this.maxNonGitBytes = validateNonNegativeInt(options.maxNonGitBytes, DEFAULT_MAX_NON_GIT_BYTES, "maxNonGitBytes");
        this.orphanMaxAgeMs = validateNonNegativeInt(options.orphanMaxAgeMs, DEFAULT_ORPHAN_MAX_AGE_MS, "orphanMaxAgeMs");
        this.orphanMaxRemovals = validateNonNegativeInt(options.orphanMaxRemovals, DEFAULT_ORPHAN_MAX_REMOVALS, "orphanMaxRemovals");
        this.snapshotRun = execHosts.define(async ({ root, maxNonGitFiles, maxNonGitBytes }, env) => {
            const mk = await env.exec(["mktemp", "-d", "/tmp/dsh-wsl-snapshot-XXXXXX"]);
            if (mk.exitCode !== 0)
                throw new Error(`remote snapshot: mktemp failed: ${mk.stderr.trim()}`);
            const scratch = mk.stdout.trim();
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+$/u.test(scratch) || scratch.includes("..")) {
                throw new Error("remote snapshot: mktemp returned a path outside /tmp/dsh-wsl-snapshot-*");
            }
            const cleanup = async () => { await env.exec(["rm", "-rf", scratch]); };
            // Every git call carries this prefix: system and global config switched
            // off (HOME and XDG_CONFIG_HOME inside the scratch directory cover git
            // releases older than 2.32), then fsmonitor and hooks forced off.
            const gitEnv = (home) => ["env", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", `HOME=${home}`, `XDG_CONFIG_HOME=${home}`];
            const guards = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
            const gitDir = `${scratch}/gitdir`;
            // One private object store for both layouts: the bare gitdir git
            // initializes. A repository's own objects join it through
            // objects/info/alternates, never through an environment variable a
            // caller could mis-set.
            const objects = `${gitDir}/objects`;
            let linkedRepository = false;
            try {
                // A private bare gitdir is the only config either the snapshot or the
                // later reads ever loads. It is created the same way for a repository
                // and for a plain folder; for a repository only the inert `core.*`
                // basics are copied in afterwards.
                const initialized = await env.exec([...gitEnv(scratch), "git", ...guards, "init", "--bare", "--quiet", gitDir], { cwd: root });
                if (initialized.exitCode !== 0)
                    throw new Error(`remote snapshot: initializing private gitdir failed: ${initialized.stderr.trim()}`);
                const found = await env.exec([...gitEnv(scratch), "git", ...guards, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-path", "objects"], { cwd: root });
                let repoRoot;
                if (found.exitCode !== 0) {
                    // A workspace need not be a git repository. Capture it into the private
                    // bare repository under the scratch directory; the user's folder gets
                    // no .git directory and its files are only read by git add.
                    repoRoot = root;
                }
                else {
                    const lines = found.stdout.trim().split("\n").map((line) => line.trim());
                    // Exactly three lines: a newline inside any path is pathological.
                    if (lines.length !== 3)
                        throw new Error("remote snapshot: git rev-parse returned an unexpected path");
                    repoRoot = lines[0] ?? "";
                    const repoGitDir = lines[1] ?? "";
                    const objectPath = lines[2] ?? "";
                    if (!repoRoot.startsWith("/") || !repoGitDir.startsWith("/") || objectPath.length === 0) {
                        throw new Error("remote snapshot: git rev-parse returned an unexpected path");
                    }
                    const repoObjects = objectPath.startsWith("/") ? objectPath : `${root.replace(/\/$/u, "")}/${objectPath}`;
                    if (repoObjects.includes("\n") || repoObjects.includes("\0")) {
                        throw new Error("remote snapshot: git object directory contains a newline");
                    }
                    // Point the private object store at the repository's objects through
                    // the standard alternates file inside the private gitdir — never at
                    // anything outside it.
                    const alternatesDir = `${objects}/info`;
                    const alternatesInfo = await env.fs.lstat(alternatesDir).catch(() => undefined);
                    if (alternatesInfo === undefined)
                        await env.fs.mkdir(alternatesDir, { recursive: true });
                    const alternates = `${alternatesDir}/alternates`;
                    const existingAlternates = await env.fs.lstat(alternates).catch(() => undefined);
                    if (existingAlternates !== undefined && !existingAlternates.isFile()) {
                        throw new Error("remote snapshot: private alternates path is not a regular file");
                    }
                    await env.fs.writeFile(alternates, `${repoObjects}\n`, "utf8");
                    linkedRepository = true;
                    // Copy only the inert `core.*` basics, through `git config` so no
                    // value is ever parsed or re-quoted here. Everything else the
                    // repository configured — filters, fsmonitor, hooks, external diff,
                    // aliases, credential helpers, URLs — stays out of the private
                    // gitdir, and so is never consulted by a command that could run it.
                    const listed = await env.exec([...gitEnv(scratch), "git", ...guards, "config", "--local", "--null", "--list"], { cwd: repoRoot });
                    if (listed.exitCode !== 0)
                        throw new Error(`remote snapshot: reading the repository config failed: ${listed.stderr.trim()}`);
                    const inertCoreKeys = new Set(["core.filemode", "core.symlinks", "core.ignorecase", "core.precomposeunicode", "core.autocrlf", "core.eol", "core.safecrlf", "core.quotepath", "core.checkroundtrip", "core.bigfilethreshold"]);
                    // `git config --null --list` prints each entry as `key\nvalue\0`;
                    // the first newline inside an entry separates key from value.
                    const entries = listed.stdout.split("\0");
                    for (const entry of entries) {
                        if (entry.length === 0)
                            continue;
                        const separator = entry.indexOf("\n");
                        const key = separator === -1 ? entry : entry.slice(0, separator);
                        const value = separator === -1 ? "" : entry.slice(separator + 1);
                        if (!inertCoreKeys.has(key))
                            continue;
                        const written = await env.exec([...gitEnv(scratch), "git", ...guards, "config", "--file", `${gitDir}/config`, "--", key, value], { cwd: repoRoot });
                        if (written.exitCode !== 0)
                            throw new Error(`remote snapshot: writing the private gitdir config failed: ${written.stderr.trim()}`);
                    }
                    // The repository's own ignore rules beside `.gitignore`: a pattern
                    // file, so it crosses over and decides what `git add --all` sees.
                    // lstat never follows a repository-controlled symlink, and the copy
                    // is capped so an outsized file cannot stall the daemon. A missing
                    // file is the normal case.
                    const excludeSource = `${repoGitDir}/info/exclude`;
                    const excludeInfo = await env.fs.lstat(excludeSource).catch(() => undefined);
                    if (excludeInfo !== undefined && excludeInfo.isFile() && excludeInfo.size <= 1048576) {
                        await env.fs.writeFile(`${gitDir}/info/exclude`, await env.fs.readFile(excludeSource));
                    }
                }
                const base = [...gitEnv(scratch), `GIT_DIR=${gitDir}`, `GIT_INDEX_FILE=${gitDir}/index`, `GIT_OBJECT_DIRECTORY=${objects}`];
                const gitArgs = ["--work-tree", repoRoot];
                if (linkedRepository) {
                    const tracked = await env.exec([...gitEnv(scratch), "git", ...guards, "ls-files", "--stage", "-z"], { cwd: repoRoot });
                    if (tracked.exitCode !== 0)
                        throw new Error(`remote snapshot: reading tracked repository entries failed: ${tracked.stderr.trim()}`);
                    if (tracked.stdoutTruncated)
                        throw new Error("remote snapshot: tracked repository file list was truncated");
                    const seedLines = [];
                    for (const record of tracked.stdout.split("\0")) {
                        if (record.length === 0)
                            continue;
                        const tab = record.indexOf("\t");
                        if (tab < 0)
                            continue;
                        const meta = record.slice(0, tab).trim().split(/\s+/u);
                        const path = record.slice(tab + 1);
                        const mode = meta[0];
                        const oid = meta[1];
                        const stage = meta[2];
                        if (stage !== "0" || mode === undefined || oid === undefined || path.length === 0)
                            continue;
                        if (!/^(?:100755|100644|120000|160000)$/u.test(mode) || !/^[0-9a-f]{40,64}$/u.test(oid))
                            continue;
                        seedLines.push(`${mode} ${oid}\t${path}\0`);
                    }
                    if (seedLines.length > 0) {
                        const seeded = await env.exec([...base, "git", ...guards, "update-index", "-z", "--index-info"], {
                            cwd: repoRoot,
                            input: seedLines.join(""),
                        });
                        if (seeded.exitCode !== 0)
                            throw new Error(`remote snapshot: seeding tracked repository entries failed: ${seeded.stderr.trim()}`);
                    }
                }
                else {
                    // Pre-flight guardrails for non-git fallback folders: prevent unignored
                    // huge trees (such as node_modules) from filling /tmp or stalling the daemon.
                    const listed = await env.exec([...base, "git", ...guards, ...gitArgs, "ls-files", "--others", "--exclude-standard", "-z"], { cwd: repoRoot });
                    if (listed.exitCode !== 0)
                        throw new Error(`remote snapshot: listing non-git workspace files failed: ${listed.stderr.trim()}`);
                    if (listed.stdoutTruncated) {
                        throw new Error("remote snapshot: non-git workspace file list exceeded capture limit; initialize git or add a .gitignore");
                    }
                    const candidates = listed.stdout.split("\0").filter((entry) => entry.length > 0);
                    if (candidates.length > maxNonGitFiles) {
                        throw new Error(`remote snapshot: non-git workspace has ${candidates.length} unignored files (limit ${maxNonGitFiles}); initialize git or add a .gitignore`);
                    }
                    const rootPrefix = repoRoot === "/" ? "" : repoRoot;
                    let totalBytes = 0;
                    for (const relPath of candidates) {
                        const stat = await env.fs.lstat(`${rootPrefix}/${relPath}`).catch(() => undefined);
                        if (stat === undefined || !stat.isFile())
                            continue;
                        const size = typeof stat.size === "number" && Number.isFinite(stat.size) && stat.size > 0 ? stat.size : 0;
                        totalBytes += size;
                        if (totalBytes > maxNonGitBytes) {
                            throw new Error(`remote snapshot: non-git workspace exceeds ${maxNonGitBytes} bytes of unignored files; initialize git or add a .gitignore`);
                        }
                    }
                }
                const added = await env.exec([...base, "git", ...guards, ...gitArgs, "add", "--all", "--ignore-errors"], { cwd: repoRoot });
                if (added.exitCode !== 0 && added.exitCode !== 1) {
                    throw new Error(`remote snapshot: git add failed: ${added.stderr.trim()}`);
                }
                const written = await env.exec([...base, "git", ...guards, ...gitArgs, "write-tree"], { cwd: repoRoot });
                if (written.exitCode !== 0)
                    throw new Error(`remote snapshot: git write-tree failed: ${written.stderr.trim()}`);
                const tree = written.stdout.trim();
                if (!/^[0-9a-f]{40,64}$/u.test(tree))
                    throw new Error("remote snapshot: git write-tree returned no tree id");
                // Keep `objects/info/alternates` pointing at the repository's object store
                // (zero-copy, matching upstream dsh-workspace-changes) instead of running a
                // full-repo `git repack` every turn. Recursive alternates preserve
                // non-git -> git transitions, and dirty worktree blobs already live in this
                // private object directory across `.git` removal.
                return { root: repoRoot, gitDir, objects, scratch, tree };
            }
            catch (error) {
                // Preserve the original snapshot failure even when cancellation or a
                // dropped daemon also makes the best-effort scratch cleanup fail.
                await cleanup().catch(() => { });
                throw error;
            }
        }, { result: snapshotSchema });
        this.diffRun = execHosts.define(async ({ root, beforeGitDir, beforeObjects, afterObjects, beforeTree, afterTree }, env) => {
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/gitdir$/u.test(beforeGitDir) || beforeGitDir.includes("..")) {
                throw new Error("remote diff: snapshot gitdir must be a private /tmp/dsh-wsl-snapshot-*/gitdir path");
            }
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/(?:gitdir\/)?objects$/u.test(beforeObjects)
                || !/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/(?:gitdir\/)?objects$/u.test(afterObjects)
                || beforeObjects.includes("..") || afterObjects.includes("..")) {
                throw new Error("remote diff: snapshot object directories must be private /tmp/dsh-wsl-snapshot-* paths");
            }
            if (!/^[0-9a-f]{40,64}$/u.test(beforeTree) || !/^[0-9a-f]{40,64}$/u.test(afterTree)) {
                throw new Error("remote diff: tree ids must be hexadecimal object names");
            }
            const result = await env.exec([
                // Runs from the snapshot's private gitdir, so the workspace's config
                // is never loaded; system/global config off, fsmonitor and hooks off.
                "env", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0",
                `HOME=${beforeGitDir}`,
                `GIT_DIR=${beforeGitDir}`,
                `GIT_ALTERNATE_OBJECT_DIRECTORIES=${beforeObjects}:${afterObjects}`,
                "git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                "diff-tree", "-r", "-M", "-z", "--numstat", beforeTree, afterTree,
            ], { cwd: root });
            if (result.exitCode !== 0)
                throw new Error(`remote diff: git diff-tree failed: ${result.stderr.trim()}`);
            return { stdout: result.stdout, truncated: result.stdoutTruncated };
        }, { result: diffSchema });
        this.blobRun = execHosts.define(async ({ root, gitDir, objects, oid, maxBytes }, env) => {
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/gitdir$/u.test(gitDir) || gitDir.includes("..")) {
                throw new Error("remote blob: snapshot gitdir must be a private /tmp/dsh-wsl-snapshot-*/gitdir path");
            }
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/(?:gitdir\/)?objects$/u.test(objects) || objects.includes("..")) {
                throw new Error("remote blob: object directory must be a private /tmp/dsh-wsl-snapshot-* path");
            }
            if (!/^[0-9a-f]{40,64}$/u.test(oid))
                throw new Error("remote blob: invalid blob id");
            // Same private-gitdir prefix as the diff: no config the workspace controls.
            const base = ["env", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", `HOME=${gitDir}`, `GIT_DIR=${gitDir}`, `GIT_ALTERNATE_OBJECT_DIRECTORIES=${objects}`];
            const sized = await env.exec([...base, "git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "cat-file", "-s", oid], { cwd: root });
            if (sized.exitCode !== 0)
                throw new Error(`remote blob: git cat-file -s failed: ${sized.stderr.trim()}`);
            const size = Number(sized.stdout.trim());
            if (!Number.isFinite(size) || size < 0)
                throw new Error("remote blob: git returned no usable blob size");
            if (size > maxBytes)
                return { stdout: "", truncated: true, size };
            const result = await env.exec([...base, "git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "cat-file", "blob", oid], { cwd: root });
            if (result.exitCode !== 0)
                throw new Error(`remote blob: git cat-file blob failed: ${result.stderr.trim()}`);
            return { stdout: result.stdout, truncated: result.stdoutTruncated, size };
        }, { result: blobSchema });
        this.locateRun = execHosts.define(async ({ root, gitDir, objects, tree, path }, env) => {
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/gitdir$/u.test(gitDir) || gitDir.includes("..")) {
                throw new Error("remote locate: snapshot gitdir must be a private /tmp/dsh-wsl-snapshot-*/gitdir path");
            }
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/(?:gitdir\/)?objects$/u.test(objects) || objects.includes("..")) {
                throw new Error("remote locate: object directory must be a private /tmp/dsh-wsl-snapshot-* path");
            }
            if (!/^[0-9a-f]{40,64}$/u.test(tree))
                throw new Error("remote locate: invalid tree id");
            if (typeof path !== "string" || path.length === 0 || path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) {
                throw new Error("remote locate: snapshot path must be relative and NUL/..-free");
            }
            // Same private-gitdir prefix as the diff: no config the workspace controls.
            const result = await env.exec([
                "env", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0",
                `HOME=${gitDir}`,
                `GIT_DIR=${gitDir}`,
                `GIT_ALTERNATE_OBJECT_DIRECTORIES=${objects}`,
                "git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                "ls-tree", "-z", "-l", tree, "--", path,
            ], { cwd: root });
            if (result.exitCode !== 0)
                throw new Error(`remote locate: git ls-tree failed: ${result.stderr.trim()}`);
            const entry = result.stdout.split("\0")[0] ?? "";
            if (entry.length === 0)
                return { kind: "absent" };
            const match = /^(\d+) (\S+) ([0-9a-f]+) +([0-9]+|-)\t/u.exec(entry);
            if (match === null)
                throw new Error("remote locate: git ls-tree returned a malformed entry");
            if (match[1] === "120000" || match[2] !== "blob" || match[4] === "-")
                return { kind: "other" };
            const size = Number(match[4]);
            if (!Number.isSafeInteger(size) || size < 0)
                throw new Error("remote locate: git ls-tree returned no usable blob size");
            return { kind: "blob", oid: match[3] ?? "", size };
        }, { result: blobLocationSchema });
        this.cleanupRun = execHosts.define(async ({ scratch }, env) => {
            if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+$/u.test(scratch) || scratch.includes("..")) {
                throw new Error("remote git cleanup: refusing a path outside /tmp/dsh-wsl-snapshot-*");
            }
            const result = await env.exec(["rm", "-rf", scratch]);
            if (result.exitCode !== 0)
                throw new Error(`remote git cleanup failed: ${result.stderr.trim()}`);
            return { removed: true };
        }, { result: zod.object({ removed: zod.boolean() }) });
        this.sweepOrphansRun = execHosts.define(async ({ maxAgeMs, keep, maxRemovals }, env) => {
            if (typeof maxAgeMs !== "number" || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
                throw new Error("remote git sweep: maxAgeMs must be a non-negative finite number");
            }
            if (!Number.isSafeInteger(maxRemovals) || maxRemovals < 0) {
                throw new Error("remote git sweep: maxRemovals must be a non-negative safe integer");
            }
            for (const path of keep) {
                if (typeof path !== "string" || !/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+$/u.test(path) || path.includes("..")) {
                    throw new Error("remote git sweep: keep entry must be a private /tmp/dsh-wsl-snapshot-* path");
                }
            }
            if (typeof env.fs.readdir !== "function")
                return { scanned: 0, removed: 0 };
            const entries = await env.fs.readdir("/tmp").catch(() => []);
            const keepSet = new Set(keep);
            const cutoff = Date.now() - maxAgeMs;
            let scanned = 0;
            let removed = 0;
            for (const name of entries) {
                if (typeof name !== "string" || !/^dsh-wsl-snapshot-[A-Za-z0-9._-]+$/u.test(name) || name.includes(".."))
                    continue;
                scanned += 1;
                if (removed >= maxRemovals)
                    continue;
                const full = `/tmp/${name}`;
                if (keepSet.has(full))
                    continue;
                const stat = await env.fs.lstat(full).catch(() => undefined);
                if (stat === undefined || stat.isSymbolicLink() || !stat.isDirectory())
                    continue;
                const mtimeMs = typeof stat.mtimeMs === "number" && Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : Infinity;
                if (mtimeMs > cutoff)
                    continue;
                try {
                    if (typeof env.fs.rm === "function") {
                        await env.fs.rm(full, { recursive: true, force: true });
                        removed += 1;
                    }
                    else {
                        const result = await env.exec(["rm", "-rf", full]);
                        if (result.exitCode === 0)
                            removed += 1;
                    }
                }
                catch {
                    // Best-effort orphan cleanup: skip entries that fail to remove.
                }
            }
            return { scanned, removed };
        }, { result: sweepSchema });
    }
    /** Snapshot the whole worktree into private objects/index on the execution host. */
    async snapshot(workspaceRoot, signal) {
        const root = normalizeWslNativeDirectoryPath(workspaceRoot, "", "workspaceRoot");
        if (root === undefined)
            throw new RangeError("remote-git: workspaceRoot is required");
        return this.snapshotRun(this.handle, {
            root,
            maxNonGitFiles: this.maxNonGitFiles,
            maxNonGitBytes: this.maxNonGitBytes,
        }, {
            signal,
            sandbox: { mode: "danger-full-access", workspaceRoot: root },
        });
    }
    /** Return `git diff-tree --numstat -z` output between two remote snapshots. */
    async diffTrees(root, before, after, signal) {
        return this.diffRun(this.handle, {
            root,
            beforeGitDir: privateGitDir(before.gitDir, "remote diff"),
            beforeObjects: before.objects,
            afterObjects: after.objects,
            beforeTree: before.tree,
            afterTree: after.tree,
        }, { signal, sandbox: { mode: "danger-full-access", workspaceRoot: root } });
    }
    /** Read one snapshot blob on the execution host, capped by maxBytes. */
    async blobText(root, snapshot, oid, maxBytes, signal) {
        if (!/^[0-9a-f]{40,64}$/u.test(oid))
            throw new RangeError("remote-git: invalid blob id");
        return this.blobRun(this.handle, { root, gitDir: privateGitDir(snapshot.gitDir, "remote blob"), objects: snapshot.objects, oid, maxBytes }, {
            signal,
            sandbox: { mode: "danger-full-access", workspaceRoot: root },
        });
    }
    /** Locate one path in a remote snapshot tree and return its blob id/size or absent/other. */
    async findBlob(root, snapshot, path, signal) {
        if (typeof path !== "string" || path.length === 0 || path.includes("\0") || path.startsWith("/") || path.split("/").includes("..")) {
            throw new RangeError("remote-git: snapshot path must be relative and NUL/..-free");
        }
        return this.locateRun(this.handle, { root, gitDir: privateGitDir(snapshot.gitDir, "remote locate"), objects: snapshot.objects, tree: snapshot.tree, path }, {
            signal,
            sandbox: { mode: "danger-full-access", workspaceRoot: root },
        });
    }
    /** Delete one private snapshot scratch directory after diffing. */
    async disposeSnapshot(scratch, signal) {
        return this.cleanupRun(this.handle, { scratch }, {
            signal,
            sandbox: { mode: "danger-full-access", workspaceRoot: "/" },
        });
    }
    /** Opportunistically sweep stale unreferenced `/tmp/dsh-wsl-snapshot-*` directories. */
    async sweepOrphans(options = {}, signal) {
        const maxAgeMs = options.maxAgeMs === undefined ? this.orphanMaxAgeMs : options.maxAgeMs;
        if (typeof maxAgeMs !== "number" || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
            throw new RangeError("remote-git: maxAgeMs must be a non-negative finite number");
        }
        const maxRemovals = options.maxRemovals === undefined ? this.orphanMaxRemovals : options.maxRemovals;
        if (typeof maxRemovals !== "number" || !Number.isSafeInteger(maxRemovals) || maxRemovals < 0) {
            throw new RangeError("remote-git: maxRemovals must be a non-negative safe integer");
        }
        const keep = [...(options.keep ?? [])];
        for (const entry of keep) {
            if (typeof entry !== "string" || !/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+$/u.test(entry) || entry.includes("..")) {
                throw new RangeError("remote-git: keep entry must be a private /tmp/dsh-wsl-snapshot-* path");
            }
        }
        return this.sweepOrphansRun(this.handle, { maxAgeMs, keep, maxRemovals }, {
            signal,
            sandbox: { mode: "danger-full-access", workspaceRoot: "/" },
        });
    }
}
function validateNonNegativeInt(value, fallback, name) {
    const resolved = value === undefined ? fallback : value;
    if (typeof resolved !== "number" || !Number.isSafeInteger(resolved) || resolved < 0) {
        throw new RangeError(`remote-git: ${name} must be a non-negative safe integer`);
    }
    return resolved;
}
/**
 * Accept only a gitdir this module created under its private scratch prefix.
 * The reads (diff, blob, locate) run from that directory so they never load
 * the workspace's config; a snapshot naming anything else is not ours. Called
 * on the host before the runner is dispatched, so it needs no remote scope.
 *
 * @param gitDir - the snapshot's gitdir.
 * @param label - the calling operation, for the error.
 * @returns the validated gitdir.
 */
function privateGitDir(gitDir, label) {
    if (!/^\/tmp\/dsh-wsl-snapshot-[A-Za-z0-9._-]+\/gitdir$/u.test(gitDir) || gitDir.includes("..")) {
        throw new Error(`${label}: snapshot gitdir must be a private /tmp/dsh-wsl-snapshot-*/gitdir path`);
    }
    return gitDir;
}
