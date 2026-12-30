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

import { unwrapCordisTarget } from "./facade-method-stack.js";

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

/** Global symbol under which the handle→distro registry of every WSL environment lives on `execHosts`. */
export const WSL_HOSTS_SYMBOL = Symbol.for("dsh-plugin-wsl-env.wslHosts");

/** One WSL execution host as the registry records it: the distro it serves and how many rows registered it. */
export interface WslHostRecord {
  readonly distro: string;
  readonly refs: number;
}

function wslHostMap(execHosts: object, create: boolean): Map<string, WslHostRecord> | undefined {
  const target = unwrapCordisTarget(execHosts);
  const carrier = target as Record<symbol, Map<string, WslHostRecord> | undefined>;
  const existing = carrier[WSL_HOSTS_SYMBOL];
  if (existing !== undefined) return existing;
  if (!create) return undefined;
  const hosts = new Map<string, WslHostRecord>();
  try {
    Object.defineProperty(target, WSL_HOSTS_SYMBOL, {
      value: hosts,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return hosts;
  } catch {
    return undefined;
  }
}

/**
 * Read the WSL host registry on `execHosts` without creating it.
 * @param execHosts - the unwrapped or cordis-wrapped `execHosts` service object.
 * @returns the registry, or undefined when no WSL environment registered a handle.
 */
export function wslHostRegistry(execHosts: object): ReadonlyMap<string, WslHostRecord> | undefined {
  return wslHostMap(execHosts, false);
}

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
export function registerWslHost(execHosts: object, handle: string, distro: string): (() => void) | undefined {
  const hosts = wslHostMap(execHosts, true);
  if (hosts === undefined) return undefined;
  const previous = hosts.get(handle);
  hosts.set(handle, { distro, refs: (previous?.refs ?? 0) + 1 });
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = hosts.get(handle);
    if (current === undefined) return;
    if (current.refs <= 1) hosts.delete(handle);
    else hosts.set(handle, { distro: current.distro, refs: current.refs - 1 });
    if (hosts.size === 0) {
      const target = unwrapCordisTarget(execHosts);
      if ((target as Record<symbol, unknown>)[WSL_HOSTS_SYMBOL] === hosts) {
        try {
          delete (target as Record<symbol, unknown>)[WSL_HOSTS_SYMBOL];
        } catch {
          // An empty Map left on a non-configurable property is harmless.
        }
      }
    }
  };
}

/**
 * Read or initialize the refcounted confined-handle Map stored on the unwrapped
 * `execHosts` service.
 */
function confinedHandleMap(execHosts: object, create: boolean): Map<string, number> | undefined {
  const target = unwrapCordisTarget(execHosts);
  const carrier = target as Record<symbol, Map<string, number> | undefined>;
  const existing = carrier[CONFINED_HANDLES_SYMBOL];
  if (existing !== undefined) return existing;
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
        detail: `ctx.execHosts is served by confined WSL transport(s): ${confined.join(", ")}. Outer bwrap hides host /dev nodes (/dev/kvm, GPU), sets NoNewPrivs (blocking sudo), and limits writes outside $HOME unless relaxed in Settings > WSL Environment.`,
      }
    : {
        id: "environment.unconfined",
        status: "warn",
        title: "WSL environment registry",
        detail: unconfined.length > 0
          ? `ctx.execHosts has unconfined handle(s) (${unconfined.join(", ")}); tool functions outside confined WSL transports can bypass the bwrap fence (in Layer B, workspace-write/read-only commands still run inside the upstream daemon's inner bwrap, while outer-only hardening is inactive)`
          : "ctx.execHosts is mounted; the shipped transports are not sandboxes, and this plugin registers no confined WSL transport, so tool functions can bypass the bwrap fence",
        remedy: "configure environment-wsl / environment-wsl-config with sandbox enabled (or toggle Settings > WSL Environment > Layer B daemon outer sandbox), or remove unconfined environment providers from this profile (docs/DIAGNOSTICS.md)",
      };
  const checks = [...(report.checks ?? []), check];
  const summary: Record<string, number> = { ...report.summary };
  summary[check.status] = (summary[check.status] ?? 0) + 1;
  return { ...report, checks, summary };
}
