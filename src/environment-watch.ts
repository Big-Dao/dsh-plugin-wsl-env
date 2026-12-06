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

const CONFINED_HANDLES_SYMBOL = Symbol.for("dsh-plugin-wsl-env.confinedHandles");

/**
 * Read or initialize the confined-handles set stored directly on the underlying
 * `environments` service (traversing Cordis service proxies cleanly).
 */
function confinedHandleSet(environments: object, create: boolean): Set<string> | undefined {
  const carrier = environments as Record<symbol, Set<string> | undefined>;
  let handles = carrier[CONFINED_HANDLES_SYMBOL];
  if (handles === undefined && create) {
    handles = new Set<string>();
    try {
      Object.defineProperty(environments, CONFINED_HANDLES_SYMBOL, {
        value: handles,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    } catch {
      carrier[CONFINED_HANDLES_SYMBOL] = handles;
    }
  }
  return handles;
}

/**
 * Mark one `ctx.environments` handle as served by a confined WSL transport so
 * the in-app doctor can report `environment.confined` when every registered
 * handle is confined.
 *
 * @param environments - the live `ctx.environments` service object.
 * @param handle - string handle registered on `environments`.
 * @returns idempotent disposer removing `handle` on teardown.
 */
export function markConfinedWslEnvironment(environments: object, handle: string): () => void {
  const handles = confinedHandleSet(environments, true);
  handles?.add(handle);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    handles?.delete(handle);
  };
}

/**
 * Read whether `ctx.environments` is mounted in this context and which of its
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
    value = lookup("environments");
  } catch {
    // A context that refuses the read contributes no evidence, exactly as an
    // absent service does; the doctor reports only what it could observe.
    value = undefined;
  }
  if (value === undefined || value === null) return { mounted: false };
  if (typeof value !== "object") return { mounted: true };
  const marked = confinedHandleSet(value, false) ?? new Set<string>();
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
          if (marked.has(handle)) confinedHandles.add(handle);
          else unconfinedHandles.push(handle);
        }
      }
    } catch {
      // Fall back to the marked handle set alone when `list()` throws.
    }
  }
  if (confinedHandles.size === 0 && unconfinedHandles.length === 0) {
    for (const handle of marked) confinedHandles.add(handle);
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
        detail: `ctx.environments is served by confined WSL transport(s): ${confined.join(", ")}`,
      }
    : {
        id: "environment.unconfined",
        status: "warn",
        title: "WSL environment registry",
        detail: unconfined.length > 0
          ? `ctx.environments has unconfined handle(s) (${unconfined.join(", ")}); tool functions outside confined WSL transports can bypass the bwrap fence`
          : "ctx.environments is mounted; the shipped transports are not sandboxes, and this plugin registers no confined WSL transport, so tool functions can bypass the bwrap fence",
        remedy: "configure environment-wsl / environment-wsl-config with sandbox enabled, or remove unconfined environment providers from this profile (docs/DIAGNOSTICS.md)",
      };
  const checks = [...(report.checks ?? []), check];
  const summary: Record<string, number> = { ...report.summary };
  summary[check.status] = (summary[check.status] ?? 0) + 1;
  return { ...report, checks, summary };
}
