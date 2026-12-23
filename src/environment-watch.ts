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
  checks?: Array<{ id: string; status: string; title?: string; detail?: string; remedy?: string; distro?: string }>;
  /** The per-status tally. */
  summary?: Record<string, number>;
}

/** Global symbol under which the refcounted confined-handle Map lives on `execHosts`. */
export const CONFINED_HANDLES_SYMBOL = Symbol.for("dsh-plugin-wsl-env.confinedHandles");

const CORDIS_ORIGINAL_SYMBOL = Symbol.for("cordis.original");

/**
 * Traverse Cordis `createTraceable` proxies to the underlying service instance so
 * writers and readers in different scopes or HMR module copies share one Map.
 */
function unwrapCordisTarget(value: object): object {
  let current = value;
  for (let depth = 0; depth < 16; depth += 1) {
    const next = (current as Record<symbol, unknown>)[CORDIS_ORIGINAL_SYMBOL];
    if ((typeof next !== "object" && typeof next !== "function") || next === null || next === current) break;
    current = next;
  }
  return current;
}

/**
 * Read or initialize the refcounted confined-handle Map stored on the unwrapped
 * `execHosts` service. Legacy non-Map values (from a pre-refcount module copy)
 * are ignored rather than written through.
 */
function confinedHandleMap(execHosts: object, create: boolean): Map<string, number> | undefined {
  const target = unwrapCordisTarget(execHosts);
  const carrier = target as Record<symbol, unknown>;
  const existing = carrier[CONFINED_HANDLES_SYMBOL];
  if (existing instanceof Map) return existing as Map<string, number>;
  if (!create) return undefined;
  const handles = new Map<string, number>();
  try {
    Object.defineProperty(target, CONFINED_HANDLES_SYMBOL, {
      value: handles,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return handles;
  } catch {
    return undefined;
  }
}

/**
 * Mark one `ctx.execHosts` handle as served by a confined WSL transport with
 * reference counting, so overlapping registrations (an outgoing HMR row and
 * its replacement) keep the handle marked until every registrant disposes.
 *
 * @param execHosts - the live `ctx.execHosts` service object (or its Cordis proxy).
 * @param handle - string handle registered on `execHosts`.
 * @returns idempotent disposer releasing only this call's reference.
 */
export function addConfinedHandle(execHosts: object, handle: string): () => void {
  const handles = confinedHandleMap(execHosts, true);
  if (handles === undefined) return () => {};
  handles.set(handle, (handles.get(handle) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const count = handles.get(handle) ?? 0;
    if (count <= 1) handles.delete(handle);
    else handles.set(handle, count - 1);
    if (handles.size === 0) {
      const target = unwrapCordisTarget(execHosts);
      if ((target as Record<symbol, unknown>)[CONFINED_HANDLES_SYMBOL] === handles) {
        try {
          delete (target as Record<symbol, unknown>)[CONFINED_HANDLES_SYMBOL];
        } catch {
          // An empty Map left on a non-configurable property is harmless.
        }
      }
    }
  };
}

/**
 * Snapshot of the handles currently marked confined on `execHosts`.
 *
 * @param execHosts - the live `ctx.execHosts` service object (or its Cordis proxy).
 * @returns a fresh set of handles whose confined reference count is positive.
 */
export function confinedWslHandles(execHosts: object): Set<string> {
  const handles = confinedHandleMap(execHosts, false);
  return handles === undefined ? new Set<string>() : new Set(handles.keys());
}

/**
 * Whether `handle` currently carries a positive confined reference on `execHosts`.
 *
 * @param execHosts - the live `ctx.execHosts` service object (or its Cordis proxy).
 * @param handle - handle to test.
 * @returns true while at least one live registration marks it confined.
 */
export function isConfinedWslHandle(execHosts: object, handle: string): boolean {
  return confinedHandleMap(execHosts, false)?.has(handle) ?? false;
}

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
export function markConfinedWslEnvironment(execHosts: object, handle: string): () => void {
  return addConfinedHandle(execHosts, handle);
}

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
export function environmentSnapshot(ctx: EnvironmentWatchContext): EnvironmentWatchSnapshot {
  const lookup = ctx.get;
  if (typeof lookup !== "function") return { mounted: false };
  let value: unknown;
  try {
    value = lookup.call(ctx, "execHosts");
  } catch {
    // A context that refuses the read contributes no evidence, exactly as an
    // absent service does; the doctor reports only what it could observe.
    value = undefined;
  }
  if (value === undefined || value === null) return { mounted: false };
  if (typeof value !== "object") return { mounted: true };
  const marked = confinedHandleMap(value, false);
  const confinedHandles = new Set<string>();
  const unconfinedHandles: string[] = [];
  const registry = value as { list?: () => unknown[] };
  if (typeof registry.list === "function") {
    try {
      const listed = registry.list();
      if (Array.isArray(listed)) {
        for (const item of listed) {
          const handle = String((item as { handle?: unknown })?.handle ?? "");
          if (handle.length === 0) continue;
          if (marked?.has(handle) === true) confinedHandles.add(handle);
          else unconfinedHandles.push(handle);
        }
      }
    } catch {
      // Fall back to the marked handle set alone when `list()` throws.
    }
  }
  if (confinedHandles.size === 0 && unconfinedHandles.length === 0 && marked !== undefined) {
    for (const handle of marked.keys()) confinedHandles.add(handle);
  }
  return {
    mounted: true,
    confinedHandles: [...confinedHandles],
    unconfinedHandles,
  };
}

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
export function mergeEnvironmentReport<T extends EnvironmentMergeReport>(report: T, snapshot: EnvironmentWatchSnapshot): T {
  if (!snapshot.mounted) return report;
  const confined = snapshot.confinedHandles ?? [];
  const unconfined = snapshot.unconfinedHandles ?? [];
  const check = confined.length > 0 && unconfined.length === 0
    ? {
        id: "environment.confined",
        status: "ok",
        title: "WSL environment registry",
        detail: `ctx.execHosts is served by confined WSL transport(s): ${confined.join(", ")}`,
      }
    : {
        id: "environment.unconfined",
        status: "warn",
        title: "WSL environment registry",
        detail: unconfined.length > 0
          ? `ctx.execHosts has unconfined handle(s) (${unconfined.join(", ")}); tool functions outside confined WSL transports can bypass the bwrap fence`
          : "ctx.execHosts is mounted; the shipped transports are not sandboxes, and this plugin registers no confined WSL transport, so tool functions can bypass the bwrap fence",
        remedy: "configure environment-wsl / environment-wsl-config with sandbox enabled, or remove unconfined environment providers from this profile (docs/DIAGNOSTICS.md)",
      };
  const checks = [...(report.checks ?? []), check];
  const summary: Record<string, number> = { ...report.summary };
  summary[check.status] = (summary[check.status] ?? 0) + 1;
  return { ...report, checks, summary };
}
