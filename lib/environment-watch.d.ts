/**
 * The in-app doctor's environment-registry watch.
 *
 * The official `ctx.environments` service runs tool functions in a remote
 * execution process (upstream `docs/subsystems/environment.md`). Its shipped
 * transports are not sandboxes: a function's fs and exec use the execution
 * process's own permissions. A WSL session that mounts the registry without a
 * confined WSL transport therefore lets tool I/O bypass this plugin's bwrap
 * fence. The standalone CLI cannot see live services, so the in-app surfaces
 * inspect the context and warn when the registry is mounted.
 *
 * The row is deliberately silent when the registry is absent: no evidence, no
 * finding (the same policy as `providers.takeover`). This plugin registers no
 * environment transport yet, so a mounted registry is always unconfined from
 * here; when a confined environment-wsl transport lands, this watch should
 * learn to recognize it.
 *
 * This is a TypeScript source built to `lib/environment-watch.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated.
 *
 * @module dsh-plugin-wsl-env/environment-watch
 */
/** The context face the watch needs: an optional service lookup. */
export interface EnvironmentWatchContext {
    /** Read a service; absent means the caller cannot observe one. */
    get?: (name: string) => unknown;
}
/** Whether the official environment registry is mounted in this context. */
export interface EnvironmentWatchSnapshot {
    /** The `ctx.environments` service is registered. */
    readonly mounted: boolean;
}
/** The report fields {@link mergeEnvironmentReport} reads and rewrites. */
export interface EnvironmentMergeReport {
    /** The report's check rows. */
    checks?: Array<{
        id: string;
        status: string;
        title?: string;
        detail?: string;
        remedy?: string;
        distro?: string;
    }>;
    /** The per-status tally. */
    summary?: Record<string, number>;
}
/**
 * Read whether `ctx.environments` is mounted in this context.
 *
 * A context that cannot look services up (a test seam, the standalone CLI
 * report) yields `mounted: false`, and the merge then adds no row.
 *
 * @param ctx - the context to inspect.
 * @returns the snapshot.
 */
export declare function environmentSnapshot(ctx: EnvironmentWatchContext): EnvironmentWatchSnapshot;
/**
 * Fold the environment-registry snapshot into a doctor report as one warning
 * row. The shipped transports are not sandboxes, and this plugin registers no
 * confined WSL transport yet, so a mounted registry is reported as an
 * unconfined tool-I/O path.
 *
 * @param report - the doctor report (not mutated).
 * @param snapshot - {@link environmentSnapshot}'s answer.
 * @returns the report with the `environment.unconfined` row appended, when mounted.
 */
export declare function mergeEnvironmentReport<T extends EnvironmentMergeReport>(report: T, snapshot: EnvironmentWatchSnapshot): T;
