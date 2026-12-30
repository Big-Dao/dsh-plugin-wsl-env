/**
 * The in-app doctor's environment-registry watch.
 *
 * The official `ctx.execHosts` service runs tool functions in a remote
 * execution process (upstream `docs/subsystems/exec-host.md`). Its shipped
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
    /** The `ctx.execHosts` service is registered. */
    readonly mounted: boolean;
    /** Registered handles backed by confined WSL transports. */
    readonly confinedHandles?: readonly string[];
    /** Registered handles not marked confined by `environment-wsl`. */
    readonly unconfinedHandles?: readonly string[];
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
/** Global symbol under which the refcounted confined-handle Map lives on `execHosts`. */
export declare const CONFINED_HANDLES_SYMBOL: unique symbol;
/** Global symbol under which the handle→distro registry of every WSL environment lives on `execHosts`. */
export declare const WSL_HOSTS_SYMBOL: unique symbol;
/** One WSL execution host as the registry records it: the distro it serves and how many rows registered it. */
export interface WslHostRecord {
    readonly distro: string;
    readonly refs: number;
}
/**
 * Read the WSL host registry on `execHosts` without creating it.
 * @param execHosts - the unwrapped or cordis-wrapped `execHosts` service object.
 * @returns the registry, or undefined when no WSL environment registered a handle.
 */
export declare function wslHostRegistry(execHosts: object): ReadonlyMap<string, WslHostRecord> | undefined;
/**
 * Record `handle` as a WSL execution host serving `distro`, confined or not,
 * `wsl-<distro>` or a custom `handle:`. Refcounted like
 * {@link addConfinedHandle}: the record leaves when the last registration of
 * the handle releases; two rows registering one handle keep the distro of the
 * later registration. The shared queries in `wsl-hosts.ts` read this record.
 * @param execHosts - the `execHosts` service `register` was called on.
 * @param handle - the handle string passed to `execHosts.register`.
 * @param distro - the distro it serves.
 * @returns a disposer, or undefined when the object cannot carry the registry.
 */
export declare function registerWslHost(execHosts: object, handle: string, distro: string): (() => void) | undefined;
/**
 * Mark one `ctx.execHosts` handle as served by a confined WSL transport with
 * reference counting, so overlapping registrations (an outgoing HMR row and
 * its replacement) keep the handle marked until every registrant disposes.
 *
 * @param execHosts - the live `ctx.execHosts` service object (or its Cordis proxy).
 * @param handle - string handle registered on `execHosts`.
 * @returns idempotent disposer releasing only this call's reference.
 */
export declare function addConfinedHandle(execHosts: object, handle: string): () => void;
/**
 * Snapshot of the handles currently marked confined on `execHosts`.
 *
 * @param execHosts - the live `ctx.execHosts` service object (or its Cordis proxy).
 * @returns a fresh set of handles whose confined reference count is positive.
 */
export declare function confinedWslHandles(execHosts: object): Set<string>;
/**
 * Whether `handle` currently carries a positive confined reference on `execHosts`.
 *
 * @param execHosts - the live `ctx.execHosts` service object (or its Cordis proxy).
 * @param handle - handle to test.
 * @returns true while at least one live registration marks it confined.
 */
export declare function isConfinedWslHandle(execHosts: object, handle: string): boolean;
/**
 * Mark one `ctx.execHosts` handle as served by a confined WSL transport so
 * the in-app doctor can report `environment.confined` when every registered
 * handle is confined. References are counted per registration so an outgoing
 * HMR row's disposer never clears a replacement row's marker.
 *
 * @param execHosts - the live `ctx.execHosts` service object.
 * @param handle - string handle registered on `execHosts`.
 * @returns idempotent disposer releasing `handle`'s reference on teardown.
 */
export declare function markConfinedWslEnvironment(execHosts: object, handle: string): () => void;
/**
 * Read whether `ctx.execHosts` is mounted in this context and which of its
 * handles are backed by confined WSL transports.
 *
 * A context that cannot look services up (a test seam, the standalone CLI
 * report) yields `mounted: false`, and the merge then adds no row.
 *
 * @param ctx - the context to inspect.
 * @returns the snapshot.
 */
export declare function environmentSnapshot(ctx: EnvironmentWatchContext): EnvironmentWatchSnapshot;
/**
 * Fold the environment-registry snapshot into a doctor report. When at least
 * one handle is served by a confined WSL transport and no unconfined handles
 * coexist, emits `environment.confined` (`ok`); otherwise preserves the
 * `environment.unconfined` warning row so unconfined transports never hide.
 *
 * @param report - the doctor report (not mutated).
 * @param snapshot - {@link environmentSnapshot}'s answer.
 * @returns the report with the environment watch row appended, when mounted.
 */
export declare function mergeEnvironmentReport<T extends EnvironmentMergeReport>(report: T, snapshot: EnvironmentWatchSnapshot): T;
