/**
 * The extra directories a WSL confinement grants read-write under
 * `workspace-write`, and the one-time check that they are usable.
 *
 * `workspace-write` grants the session workspace and the distro's temp areas —
 * nothing under the user's home. Toolchains do not stay inside the workspace:
 * npm writes `~/.npm`, pnpm writes its store under `~/.local/share/pnpm`,
 * cargo writes `~/.cargo/registry`, and a linked Git worktree writes the
 * shared `.git` directory. This module turns the operator's grants (the plugin
 * rows' `writableRoots` plus the shared policy's `additionalWritableRoots`)
 * into the Linux paths the bwrap profile binds.
 *
 * ## Why the roots are filtered
 *
 * A grant is bound rw into the distro's mount table. If the bound path could
 * be replaced by a symlink after the check, the next command would bind the
 * link's target — the classic grant-redirection escape. The model can write
 * only the workspace and the temp areas (`/tmp`, `/var/tmp`, `/dev/shm`), so a grant whose parent is writable
 * is not merely redundant, it is a redirection risk. Candidates already
 * writable (inside the workspace, `/tmp` or `/dev/shm`) and candidates nested
 * inside another grant are therefore dropped, not bound. Every effective root
 * has a read-only parent, which is what makes the one-time physical-path
 * check below sufficient for the model threat model.
 *
 * This module is peer-free so the rules are unit-testable in a bare checkout;
 * `lib/provider-common.js` converts {@link WritableRootError} into the peer's
 * `SandboxInvalidRootError` at the call sites.
 *
 * This is a TypeScript source built to `lib/writable-roots.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/writable-roots
 */
/** A configured grant that cannot be used, with the reason the model-facing error carries. */
export declare class WritableRootError extends Error {
    /** The entry as configured (or the policy's spelling). */
    readonly root: string;
    /** Why it was refused. */
    readonly reason: string;
    /**
     * @param root - the entry as configured.
     * @param reason - the model-facing reason.
     */
    constructor(root: string, reason: string);
}
/** The inputs of {@link resolveWritableRoots}. */
export interface WritableRootsInput {
    /** The plugin rows' `writableRoots` (distro paths; `~` expands to the distro home). */
    configured?: readonly string[] | undefined;
    /**
     * The plugin rows' `writableRootsByDistro`: per-distro overrides of
     * {@link configured}. A distro named here uses its own list verbatim — an
     * empty list means "no extra roots in that distro", which is what keeps a
     * grant list written for one distro from refusing every command in another.
     */
    configuredByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
    /** The shared policy's `additionalWritableRoots` (UNC of this distro, or Linux paths). */
    policy?: readonly string[] | undefined;
    /** The resolved distro user's home, for `~` and `~/...` entries. */
    home: string;
    /** The distro the workspace belongs to, for the UNC check and the embedded error text. */
    distro: string;
    /** The workspace root in Linux form; grants inside it are already writable. */
    workspaceRoot: string;
}
/**
 * Validate the shape of a row's `writableRoots` before any distro is known.
 * Called from the providers' constructors so a typo fails at boot instead of
 * at the first command.
 *
 * @param values - the configured entries, if present.
 * @throws {Error} naming the first entry that is not a distro path.
 */
export declare function validateWritableRootsConfig(values: readonly string[] | undefined): void;
/**
 * Validate the shape of a row's `writableRootsByDistro` before any distro is
 * known: every key names one distro and every value is a list the same rules
 * accept.
 *
 * @param map - the configured per-distro overrides, if present.
 * @throws {Error} naming the first key or entry that is not acceptable.
 */
export declare function validateWritableRootsByDistroConfig(map: Readonly<Record<string, readonly string[]>> | undefined): void;
/**
 * The configured grants one distro sees: its own override when the row names
 * it, the shared `writableRoots` list otherwise. Names match exactly first and
 * case-insensitively after that, so `Ubuntu` in the config and `ubuntu` from
 * `wsl.exe` name the same distro.
 *
 * @param input - the row's configured lists.
 * @param distro - the distro the command runs in.
 * @returns the list to grant in that distro.
 */
export declare function writableRootsForDistro(input: Pick<WritableRootsInput, "configured" | "configuredByDistro">, distro: string): readonly string[];
/** One mounted row's configured grants, recorded for the worktree-grant forgeability check. */
export interface ConfiguredWritableRootsSource {
    /** The row's shared `writableRoots` list. */
    writableRoots: readonly string[];
    /** The row's per-distro overrides. */
    writableRootsByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
    /** The row's WSL executable, used only to expand a leading `~`. */
    wslPath: string;
}
/**
 * Register one live row's configured `writableRoots` so
 * `worktree-grants` can treat a grant covering the shared Git directory as
 * already forgeable — the same rule it applies to the shared policy's
 * `additionalWritableRoots`. The returned disposer removes the record.
 *
 * @param source - the row's root configuration.
 * @returns the unregister function.
 */
export declare function registerConfiguredWritableRoots(source: ConfiguredWritableRootsSource): () => void;
/**
 * The physical Linux roots configured by every live row for one distro.
 * `~` entries are expanded with their own row's distro home; per-distro
 * overrides use the same precedence as command confinement.
 *
 * @param distro - the distro the Session works in.
 * @param signal - optional cancellation for the home lookup.
 * @returns the resolved absolute Linux roots, deduplicated.
 */
export declare function configuredWritableRootsForDistro(distro: string, signal?: AbortSignal): Promise<string[]>;
/**
 * Turn the configured and policy grants into the effective Linux roots.
 *
 * Entries already writable (inside the workspace or a temp area) and
 * entries nested inside another grant are dropped: they add no permission, and
 * binding them would let the model redirect the bind through a symlink. The
 * rest are deduplicated, sorted and returned.
 *
 * @param input - the configured grants, policy grants, home and workspace.
 * @returns the effective roots, in deterministic order.
 * @throws {WritableRootError} for an entry that names another world or is malformed.
 */
export declare function resolveWritableRoots(input: WritableRootsInput): string[];
/** The argv of the one-time physical-directory check, exported for tests and diagnostics. */
export declare function writableRootsCheckArgv(wslPath: string, distro: string, roots: readonly string[]): string[];
/**
 * Check once per process that every effective root exists, is readable and is
 * its own physical directory. A missing root reports the operator-facing
 * failure instead of letting bwrap die with an opaque mount error; a symlinked
 * root is refused with the physical-path rule the peer's extra-root contract
 * uses.
 *
 * A success is remembered for the process lifetime: the effective roots have
 * read-only parents, so the model cannot replace them, and the common roots
 * (`~/.npm`, `~/.cache`, …) are stable. A failed check is not remembered, so a
 * directory the operator creates while the app runs is believed next time —
 * including when the runner throws synchronously rather than rejecting.
 *
 * @param options - the `wsl.exe` path, distro, effective roots and optional run override.
 * @returns resolved when every root is usable.
 * @throws {WritableRootError} naming the first unusable root.
 */
export declare function ensureWritableRoots(options: {
    wslPath: string;
    distro: string;
    roots: readonly string[];
    signal?: AbortSignal | undefined;
    /** The runner, overridable in tests; defaults to the shared capture. */
    run?: (argv: string[]) => Promise<string>;
}): Promise<void>;
/** Test hook: forget the remembered checks. */
export declare function resetWritableRootsChecks(): void;
/**
 * Filter POSIX-absolute candidate roots to those not already covered by
 * `alreadyWritable` or an earlier kept candidate, dropping `"/"` and
 * duplicates in deterministic shortest-first order.
 *
 * @param candidates - raw POSIX-absolute directory paths.
 * @param alreadyWritable - directories already writable in the profile.
 * @returns deduplicated external roots.
 */
export declare function deNestExternalRoots(candidates: readonly string[], alreadyWritable: readonly string[]): string[];
/**
 * Argv for the non-fatal physical-directory filter used for auto-discovered
 * Layer B workspaces (#189). Paths pass as positional args (never interpolated).
 *
 * @param wslPath - the `wsl.exe` path.
 * @param distro - target distro name (empty omits `-d`).
 * @param roots - candidate Linux paths.
 * @returns host argv running the filter script.
 */
export declare function filterPhysicalWritableDirsArgv(wslPath: string, distro: string, roots: readonly string[]): string[];
/** One skipped auto-discovered workspace root. */
export interface SkippedPhysicalWritableDir {
    readonly root: string;
    readonly reason: "missing" | "unreadable" | "symlink" | "probe-failed";
    readonly target?: string;
    readonly detail?: string;
}
/**
 * Verify auto-discovered candidate directories inside the distro without
 * failing the daemon on stale/missing/symlinked/unreadable entries (#189).
 * `AbortSignal` cancellations still propagate; throwing `onSkipped` sinks are
 * isolated.
 *
 * @param options - transport, distro, candidate roots, runner seam, cancellation, and skip reporter.
 * @returns verified physical directory paths safe to pass to `bwrap --bind`.
 */
export declare function filterPhysicalWritableDirs(options: {
    wslPath: string;
    distro: string;
    roots: readonly string[];
    signal?: AbortSignal | undefined;
    run?: (argv: string[]) => Promise<string>;
    onSkipped?: (entry: SkippedPhysicalWritableDir) => void;
}): Promise<string[]>;
