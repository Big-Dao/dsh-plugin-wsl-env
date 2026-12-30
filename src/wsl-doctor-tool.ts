/**
 * The `wsl_doctor` tool: the model runs the environment doctor itself, and
 * the verdict lands in the transcript — the GUI entry that belongs entirely
 * to the plugin.
 *
 * The doctor is this package's own diagnostic (WSL-316); exposing it as a
 * tool keeps the loop cohesive: no upstream surface is required, no file is
 * written into the user's workspace, and the model gets a structured digest
 * (verdict, blockers, per-failure copy-paste remedies) it can narrate or
 * act on. The heavy lifting is {@link doctorReport} — the sanctioned
 * in-process collector that spawns the shipped CLI once with the app's own
 * runtime and folds the live resident's state in; the tool adds only the
 * distro resolution and the digest.
 *
 * The distro comes from the caller when given, else from the agent's own
 * session cwd through the harness's `workingDirectory` service — the same
 * resolution the preflight performs, and the reason this row mounts inside
 * the `preset-wsl` block: a host-preset agent has no distro to examine.
 *
 * This is a TypeScript source built to `lib/wsl-doctor-tool.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/wsl-doctor-tool
 */

import { defineTool } from "@deepseek-ai/dsh-tools";
import { distroOfUnc } from "./distro-route.js";
import { normalizeLinuxPath } from "./paths.js";
import { t } from "./messages.js";
import { assertDoctorDistro, doctorReport } from "./doctor-report.js";
import { environmentSnapshot, mergeEnvironmentReport } from "./environment-watch.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { listRegisteredWslWorkspacesSync, mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { isWslPtcRuntimeActive } from "./ptc-wsl-bridge.js";
import { mergeTakeoverReport, takeoverSnapshot } from "./takeover-report.js";

export const name = "wsl-doctor-tool";

/**
 * The context properties `apply` reads eagerly: the tool registry and the
 * harness's `workingDirectory` service (the session's distro resolution).
 * Cordis 4 refuses an undeclared read, so both must be named here. The doctor
 * collector is deliberately NOT injected: no host row provides a `doctor`
 * service, and a required inject would fail the whole preset mount; it is
 * resolved per call through the optional `ctx.get` (which needs no inject)
 * with the package's own `doctorReport` as the fallback — `doctorCollector`
 * below.
 */
export const inject = ["tools", "workingDirectory"];

/** The tool registry slice this service consumes. */
interface ToolRegistrySlice {
  register: (tool: unknown) => unknown;
}

/** The harness's `workingDirectory` service slice (cwd resolution). */
interface WorkingDirectoryToolSlice {
  /** The Session's current directory, recorded synchronously when available. */
  get?: (session: unknown) => string | null | undefined;
  /** The execution host selected by the Session's last `workspace-root/change`. */
  host?: (session: unknown) => { id?: unknown; cwd?: unknown } | null | undefined;
  ensure: (agent: unknown, signal?: unknown) => Promise<string>;
}

/** The doctor report this tool digests — the doctor CLI's versioned shape. */
export interface DoctorReportLike {
  verdict?: string;
  blockers?: string[];
  distroVerdicts?: Array<{ name: string, verdict: string, blockers: string[] }>;
  checks?: Array<{ id: string, status: string, title?: string, detail?: string, remedy?: string, distro?: string }>;
  summary?: Record<string, number>;
  /** The run's scope when the report is quick or section-filtered. */
  scope?: { sections: string[], quick: boolean };
}

/** The doctor report collector: distro plus run scope in, report out. */
type DoctorCollector = (distro: string, options?: { quick?: boolean, sections?: readonly string[], signal?: AbortSignal }) => Promise<DoctorReportLike>;

/** The context slice this service consumes. */
type WslDoctorToolContext = {
  tools: ToolRegistrySlice;
  workingDirectory: WorkingDirectoryToolSlice;
  /** Optional cordis-style lookup: how production resolves `doctor` without an inject. */
  get?: (name: string) => unknown;
  /** The in-process collector: a provided `doctor` service, or the test seam's fake. */
  doctor?: DoctorCollector;
};

/** One failing check as the digest carries it: what failed and what to do. */
interface FailingCheck {
  id: string;
  detail: string;
  remedy: string;
  /** The distro the failing check ran in; absent for host-wide checks. */
  distro?: string;
}

/** Per-distro tallies: what was tested in each distro and how it came out. */
interface DistroTally {
  name: string;
  ok: number;
  warn: number;
  fail: number;
  unknown: number;
  info: number;
  skipped: number;
  /** This distro is the session's own — the run's primary subject. */
  session?: boolean;
  /** The distro's own verdict when the report carried one. */
  verdict?: string;
}

/** One check as the itemized listing carries it: what was tested and how it came out. */
interface CheckItem {
  id: string;
  /** The check's display name; falls back to the id when the report omits it. */
  title: string;
  status: string;
  detail: string;
  distro?: string;
  remedy?: string;
  /** Synthetic catalog row: this run's scope never executed the check. */
  scopeSkip?: true;
}

/** The tool's result: the doctor's verdict, condensed for the model. */
export interface DoctorDigest {
  verdict: string;
  blockers: string[];
  failing: FailingCheck[];
  warningCount: number;
  skippedCount: number;
  /** Per-section tallies for the checks the report carried, in SECTIONS order. */
  sections: Array<{ section: string, ok: number, warn: number, fail: number, unknown: number }>;
  /** Per-distro tallies in first-appearance order — the grouped summary. */
  distros: DistroTally[];
  /** Every check the report carried, in report order — the itemized listing. */
  items: CheckItem[];
  /**
   * Catalog ids the report did not carry: checks a scoped run never executed,
   * plus conditional ids whose trigger did not fire (a quiet full run's
   * `distro.present` / `fix.git-trust`).
   */
  notRun: number;
  /** The scope the report answers for (quick profile or a section subset). */
  scope?: { sections: string[], quick: boolean };
  distroVerdicts: Array<{ name: string, verdict: string, blockers: string[] }>;
  note: string;
}

/**
 * The section a check id belongs to. Mirrors `sectionOf` in
 * `scripts/doctor.mjs` (the CLI's `--sections` filter reads that one); the
 * parity is pinned by a test in `test/wsl-doctor-tool.test.mjs`, so a check
 * cannot move sections on one side without the other noticing.
 * @param id - the check id.
 * @returns the section name.
 */
export function sectionOf(id: string): "host" | "sandbox" | "session" | "conf" | "net" | "agent" {
  if (id.startsWith("sandbox.") || id === "functional.sandbox") return "sandbox";
  if (id.startsWith("session.") || id === "runtime.scopes" || id === "distro.wsl-conf-boot") return "session";
  if (id.startsWith("config.") || id === "distro.wsl-conf-interop" || id === "distro.wsl-conf-automount") return "conf";
  if (id === "distro.dns") return "net";
  if (id.startsWith("agent.") || id === "functional.exec" || id === "functional.fs" || id === "functional.native") return "agent";
  return "host";
}

/** The sections in report order, matching the doctor CLI's SECTIONS list. */
export const SECTIONS = ["host", "sandbox", "session", "conf", "net", "agent"];

/**
 * Shipped tools that declare no execution-host mode upstream. While a WSL host
 * is selected, upstream refuses a call to any of them that is still registered
 * without a host, before the plugin's providers can serve it. The
 * `run-code-guard` row registers `present`, `document_render`, `lsp`,
 * `document_convert` and `document_recalculate` with `host: "independent"`;
 * a bridged registration is therefore not reported.
 * Keep this list in step with docs/EXEC-HOST-TOOLS.md.
 */
export const LOCAL_ONLY_TOOLS = Object.freeze([
  "document_render",
  "document_convert",
  "document_recalculate",
  "present",
  "lsp",
  "pwsh",
  "load_workspace_dependencies",
]);

const KNOWN_LOCAL_ONLY_TOOLS: ReadonlySet<string> = new Set(LOCAL_ONLY_TOOLS);

/** Undeclared-host tool surface reported for a selected WSL execution host. */
export interface ExecHostToolSurface {
  host: string;
  tools: string[];
  otherTools?: string[];
}

/** Bound tools the plugin refuses on a confined WSL execution host. */
export interface ExecHostBlockedTools {
  host: string;
  tools: string[];
}

/** Layer B non-`$HOME` workspace warning when outer `bwrap` keeps the cwd read-only (#189). */
export interface ExecHostOuterWorkspaceWarning {
  host: string;
  cwd: string;
  home: string;
}

/**
 * Tools that declare `host: 'bound'` upstream yet cannot run on a WSL
 * execution host because their program runtime stays on the host process:
 * `run_code` (PTC) is the current member. The plugin's `run-code-guard` refuses
 * them with a clear reason; this finding surfaces that refusal in the doctor
 * instead of silently narrowing the tool surface.
 */
export const PLUGIN_DENIED_BOUND_TOOLS = Object.freeze(["run_code"]);

/** The execution-host selection and tool surface, read structurally. */
interface ToolSurfaceContext {
  get?: (name: string) => unknown;
  tools?: unknown;
}

/**
 * The execution host selected for one Session's tool calls.
 * `ctx.execHostPolicy.currentHost(session)` returns `{ kind: 'local' }` or
 * `{ kind: 'exec-host', id, cwd }`.
 *
 * @param ctx - the tool's context (optional live services).
 * @param session - the Session whose selection is read.
 * @returns the selected execution host's id, or undefined for the local host
 *   or an unavailable/malformed service.
 */
function selectedToolHost(ctx: ToolSurfaceContext, session: unknown): { host: string; cwd?: string } | undefined {
  const lookup = ctx.get;
  if (typeof lookup === "function") {
    const policy = lookup.call(ctx, "execHostPolicy") as { currentHost?: (session: unknown) => unknown } | undefined;
    if (typeof policy?.currentHost === "function") {
      const current = policy.currentHost(session);
      if (typeof current === "object" && current !== null) {
        const selected = current as { kind?: unknown; id?: unknown; cwd?: unknown };
        if (selected.kind === "exec-host" && typeof selected.id === "string" && selected.id.length > 0) {
          return { host: selected.id, ...(typeof selected.cwd === "string" ? { cwd: selected.cwd } : {}) };
        }
        return undefined;
      }
      return undefined;
    }
  }
  return undefined;
}

/**
 * Whether this Agent's Session selected a confined WSL execution host while
 * tools without a declared host are registered: the built-ins in
 * {@link LOCAL_ONLY_TOOLS} and any other registered tool, third-party or
 * built-in. A finding means those tool calls will fail with
 * `HOST_UNSUPPORTED`; the doctor renders the list and the remedy. The tool set
 * is read for the Agent itself (`tools.getAll(agent)`), the view the tool step
 * reads, so a tool hidden from or not enabled for this Agent is not reported.
 *
 * @param ctx - the tool's context (optional live services).
 * @param agent - the Agent whose Session selection is read.
 * @returns the selected host with the offending built-in names in `tools`,
 *   followed by the other undeclared names (also listed in `otherTools`), or
 *   undefined when nothing offends.
 */
export function execHostToolSurface(ctx: ToolSurfaceContext, agent: unknown): ExecHostToolSurface | undefined {
  try {
    const session = (agent as { session?: unknown } | undefined)?.session;
    if (session === undefined) return undefined;
    const host = selectedToolHost(ctx, session)?.host;
    if (host === undefined) return undefined;
    if (!environmentSnapshot(ctx).confinedHandles?.includes(host)) return undefined;
    const lookup = ctx.get;
    if (typeof lookup !== "function") return undefined;
    const registry = (lookup.call(ctx, "tools") ?? ctx.tools) as { getAll?: (scope?: unknown) => Array<{ name?: string; host?: unknown }> } | undefined;
    const names = new Set(
      (registry?.getAll?.(agent) ?? [])
        .filter((tool) => tool !== null && typeof tool === "object" && tool.host !== "independent" && tool.host !== "bound" && tool.host !== "explicit")
        .map((tool) => tool.name)
        .filter((name): name is string => typeof name === "string" && name.length > 0),
    );
    const builtin = LOCAL_ONLY_TOOLS.filter((name) => names.has(name));
    const otherTools = [...names].filter((name) => !KNOWN_LOCAL_ONLY_TOOLS.has(name)).sort();
    const tools = [...builtin, ...otherTools];
    if (tools.length === 0) return undefined;
    return otherTools.length === 0 ? { host, tools } : { host, tools, otherTools };
  } catch {
    // Diagnostics are advisory: an unavailable service contributes no finding.
    return undefined;
  }
}

/**
 * Report bound tools that the plugin itself refuses on the Session's confined
 * WSL execution host, so the doctor names the runtime limitation (currently
 * `run_code`/PTC) alongside the undeclared-host tool surface.
 *
 * @param ctx - the tool's context (optional live services).
 * @param agent - the Agent whose Session selection and visible tools are read.
 * @returns the selected host and the blocked bound tool names, or undefined.
 */
export function execHostBlockedTools(ctx: ToolSurfaceContext, agent: unknown): ExecHostBlockedTools | undefined {
  try {
    const session = (agent as { session?: unknown } | undefined)?.session;
    if (session === undefined) return undefined;
    const host = selectedToolHost(ctx, session)?.host;
    if (host === undefined) return undefined;
    if (!environmentSnapshot(ctx).confinedHandles?.includes(host)) return undefined;
    const lookup = ctx.get;
    if (typeof lookup !== "function") return undefined;
    const registry = (lookup.call(ctx, "tools") ?? ctx.tools) as { getAll?: (scope?: unknown) => Array<{ name?: string; host?: unknown }> } | undefined;
    const names = new Set(
      (registry?.getAll?.(agent) ?? [])
        .filter((tool) => tool !== null && typeof tool === "object" && typeof tool.name === "string")
        .map((tool) => tool.name as string),
    );
    const tools = PLUGIN_DENIED_BOUND_TOOLS.filter((name) => names.has(name) && !(name === "run_code" && isWslPtcRuntimeActive(ctx)));
    return tools.length === 0 ? undefined : { host, tools };
  } catch {
    // Diagnostics are advisory: an unavailable service contributes no finding.
    return undefined;
  }
}

/**
 * Extract the distro user's `$HOME` directory from a `distro.identity` `ok`
 * check (`"<shell>, <home>"` emitted by `scripts/doctor/distro-checks.mjs`).
 *
 * @param report - collected doctor report.
 * @param distro - target distro name.
 * @returns normalized POSIX `$HOME`, or undefined when absent or malformed.
 */
export function parseDistroHomeFromReport(report: DoctorReportLike, distro: string): string | undefined {
  const target = distro.toLowerCase();
  const match = (report.checks ?? []).find((check) =>
    check.id === "distro.identity"
    && check.status === "ok"
    && (check.distro === undefined || check.distro.toLowerCase() === target));
  if (match === undefined || typeof match.detail !== "string") return undefined;
  const sep = match.detail.lastIndexOf(", ");
  if (sep < 0) return undefined;
  const home = match.detail.slice(sep + 2).trim();
  return home.startsWith("/") ? normalizeLinuxPath(home) : undefined;
}

function isAtOrUnderLinux(path: string, root: string): boolean {
  return path === root || root === "/" || path.startsWith(`${root}/`);
}

/**
 * Detect a confined Layer B WSL workspace that lies outside `$HOME` (and temp
 * areas) without being covered by `environment-wsl-config`'s `writableRoots` /
 * `writableRootsByDistro` (#189).
 *
 * @param ctx - the tool's context (optional live services).
 * @param agent - the Agent whose Session selection is read.
 * @param report - collected doctor report carrying `distro.identity`.
 * @param distro - target distro name.
 * @returns warning payload, or undefined when covered or not applicable.
 */
export function execHostOuterWorkspaceWarning(
  ctx: ToolSurfaceContext,
  agent: unknown,
  report: DoctorReportLike,
  distro: string,
): ExecHostOuterWorkspaceWarning | undefined {
  try {
    const session = (agent as { session?: unknown } | undefined)?.session;
    if (session === undefined) return undefined;
    const selected = selectedToolHost(ctx, session);
    if (selected === undefined || selected.cwd === undefined || !selected.cwd.startsWith("/")) return undefined;
    if (!environmentSnapshot(ctx).confinedHandles?.includes(selected.host)) return undefined;
    const home = parseDistroHomeFromReport(report, distro);
    if (home === undefined) return undefined;
    const normCwd = normalizeLinuxPath(selected.cwd);
    const normHome = normalizeLinuxPath(home);
    const coveredRoots = [normHome, "/tmp", "/var/tmp", "/dev/shm"];
    const envPolicy = ctx.get?.("wslEnvironmentPolicy");
    if (envPolicy !== undefined && envPolicy !== null && typeof envPolicy === "object") {
      const snap = envPolicy as {
        writableRoots?: unknown;
        writableRootsByDistro?: unknown;
        boundRootsForDistro?: unknown;
        remoteWorkspaceStore?: unknown;
      };
      if (typeof snap.boundRootsForDistro === "function") {
        const liveRoots = snap.boundRootsForDistro(distro) as unknown;
        if (Array.isArray(liveRoots)) {
          if (liveRoots.some((root) => typeof root === "string" && root.startsWith("/") && isAtOrUnderLinux(normCwd, normalizeLinuxPath(root)))) {
            return undefined;
          }
          // When the live daemon is already running and reports boundRoots,
          // trust its actual mount table (still allow writableRoots checks below
          // in case a config edit hasn't been recycled yet).
        } else if (typeof snap.remoteWorkspaceStore === "string" && snap.remoteWorkspaceStore.length > 0) {
          const registered = listRegisteredWslWorkspacesSync(snap.remoteWorkspaceStore, distro);
          if (registered.some((root) => isAtOrUnderLinux(normCwd, normalizeLinuxPath(root)))) {
            return undefined;
          }
        }
      }
      let effective: unknown[] | undefined;
      if (snap.writableRootsByDistro !== undefined && snap.writableRootsByDistro !== null && typeof snap.writableRootsByDistro === "object") {
        const target = distro.toLowerCase();
        for (const [k, v] of Object.entries(snap.writableRootsByDistro as Record<string, unknown>)) {
          if (k.toLowerCase() === target && Array.isArray(v)) {
            effective = v;
            break;
          }
        }
      }
      if (effective === undefined && Array.isArray(snap.writableRoots)) {
        effective = snap.writableRoots;
      }
      for (const entry of effective ?? []) {
        if (typeof entry !== "string") continue;
        const trimmed = entry.trim();
        if (trimmed === "~") coveredRoots.push(normHome);
        else if (trimmed.startsWith("~/")) coveredRoots.push(normalizeLinuxPath(`${normHome}${trimmed.slice(1)}`));
        else if (trimmed.startsWith("/")) coveredRoots.push(normalizeLinuxPath(trimmed));
      }
    }
    if (coveredRoots.some((root) => isAtOrUnderLinux(normCwd, root))) return undefined;
    return { host: selected.host, cwd: normCwd, home: normHome };
  } catch {
    return undefined;
  }
}

function withOuterWorkspaceWarning(report: DoctorReportLike, warning: ExecHostOuterWorkspaceWarning, distro: string): DoctorReportLike {
  return {
    ...report,
    checks: [
      ...(report.checks ?? []),
      {
        id: "environment.outer-workspace",
        status: "warn",
        title: "Layer B outer bwrap workspace root",
        distro,
        detail: `execution host "${warning.host}" runs inside outer bwrap binding "${warning.home}", but session workspace "${warning.cwd}" lies outside $HOME and is not covered by environment-wsl-config writableRoots — writes there will fail with EROFS even under workspace-write or danger-full-access`,
        remedy: `add "${warning.cwd}" to writableRoots in Settings > WSL Environment (or cordis.patch.yml), or switch Layer B daemon outer sandbox to danger-full-access`,
      },
    ],
    summary: { ...(report.summary ?? {}), warn: (report.summary?.warn ?? 0) + 1 },
  };
}

/**
 * Append the execution-host tool-surface warning to a report. The warning does
 * not block a ready verdict; it is a visible limitation with a remedy.
 *
 * @param report - the collected report.
 * @param surface - the selected host and the tools without a declared host.
 * @returns a report carrying one more warn check.
 */
function withToolSurface(report: DoctorReportLike, surface: ExecHostToolSurface): DoctorReportLike {
  const other = surface.otherTools ?? [];
  const otherSet = new Set(other);
  const builtin = surface.tools.filter((name) => !otherSet.has(name));
  // Upstream ships tools without a host declaration too (the standard preset's
  // `plugin_manager`, for one), so the undeclared set is not "third-party" by
  // definition, and the plugin-author remedy only helps a plugin the reader
  // maintains.
  const undeclared = `${other.length === 1 ? "a registered tool" : "registered tools"} without a declared host (${other.join(", ")}; third-party or built-in)`;
  const detail = other.length === 0
    ? `execution host "${surface.host}" is selected; ${surface.tools.join(", ")} ${surface.tools.length === 1 ? "is" : "are"} local-only and will fail with HOST_UNSUPPORTED — switch this Session to the local host or use the preset-wsl (Layer A) path for these tools`
    : `execution host "${surface.host}" is selected; ${builtin.length > 0 ? `built-in local-only tools (${builtin.join(", ")}) and ${undeclared}` : undeclared} will fail with HOST_UNSUPPORTED — switch this Session to the local host, use the preset-wsl (Layer A) path, or declare ToolDefinition.host on tools your own plugin provides`;
  const remedy = other.length === 0
    ? "switch this Session to the local host, or use the preset-wsl (Layer A) path for these tools; see docs/EXEC-HOST-TOOLS.md"
    : "switch this Session to the local host, use the preset-wsl (Layer A) path, or declare host: 'independent' | 'bound' | 'explicit' on tools your own plugin provides; see docs/EXEC-HOST-TOOLS.md";
  return {
    ...report,
    checks: [
      ...(report.checks ?? []),
      {
        id: "exec-host.tool-surface",
        status: "warn",
        title: "WSL execution host tool surface",
        detail,
        remedy,
      },
    ],
    summary: { ...(report.summary ?? {}), warn: (report.summary?.warn ?? 0) + 1 },
  };
}

/**
 * Append the plugin-blocked bound-tool warning (currently `run_code`/PTC) to a
 * report. It is a visible limitation with a remedy, not a blocker.
 *
 * @param report - the collected report.
 * @param blocked - the selected host and blocked bound tool names.
 * @returns a report carrying one more warn check.
 */
function withBlockedBoundTools(report: DoctorReportLike, blocked: ExecHostBlockedTools): DoctorReportLike {
  const tools = blocked.tools.join(", ");
  return {
    ...report,
    checks: [
      ...(report.checks ?? []),
      {
        id: "exec-host.ptc-runtime",
        status: "warn",
        title: "WSL execution host PTC runtime",
        detail: `execution host "${blocked.host}" is selected; ${tools} is declared host-bound upstream, but the "ptc-runtime-wsl" row is not active, so its program body would run in the Host PTC runtime while nested tool calls target the execution host. run-code-guard fails closed on ${tools} for WSL execution-host Sessions — enable "ptc-runtime-wsl" so PTC programs run inside the distro, use bash inside the distro for Python/Node work, or switch to the local host / preset-wsl (Layer A)`,
        remedy: "enable or mount the ptc-runtime-wsl row (it stays inactive when the upstream worker bundle cannot be resolved: set ptcBootstrapPath), use bash inside the distro, switch this Session to the local host, or use the preset-wsl (Layer A) path; see docs/EXEC-HOST-TOOLS.md",
      },
    ],
    summary: { ...(report.summary ?? {}), warn: (report.summary?.warn ?? 0) + 1 },
  };
}

/**
 * Resolve one WSL execution-host handle to its registered distro name (preserving
 * `displayName` casing when it matches the handle suffix case-insensitively).
 * Unconfined `wsl-*` handles still resolve; non-WSL handles (e.g. `ssh-*`) and
 * custom multi-word labels return undefined.
 */
export function resolveWslHostDistro(ctx: ToolSurfaceContext, host: string): string | undefined {
  if (host.length === 0) return undefined;
  try {
    const isConfined = environmentSnapshot(ctx).confinedHandles?.includes(host) === true;
    const isWslPrefix = /^wsl-/iu.test(host);
    if (!isConfined && !isWslPrefix) return undefined;
    const lookup = ctx.get;
    const registry = typeof lookup === "function"
      ? (lookup.call(ctx, "execHosts") as {
        get?: (handle: string) => { handle?: unknown; displayName?: unknown } | undefined;
        list?: () => Array<{ handle?: unknown; displayName?: unknown }>;
      } | undefined)
      : undefined;
    const entry = registry?.get?.(host)
      ?? registry?.list?.().find((candidate) => String(candidate.handle) === host);
    const display = typeof entry?.displayName === "string" ? entry.displayName.trim() : "";
    const suffix = distroFromWslHandle(host);
    // The default provider names both the handle and its display label after
    // the distro; preserve displayName casing so case-sensitive distro lookups
    // match the registered name directly.
    if (suffix.length > 0) {
      if (display.length === 0) return suffix;
      if (display.toLowerCase() === suffix.toLowerCase()) return display;
    }
    // A display name is the default provider's distro label; reject
    // whitespace-bearing labels rather than guess a distro name.
    return display.length > 0 && !/\s/u.test(display) ? display : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolve a Layer B remote-workspace placeholder path to its WSL distro name.
 */
export function resolvePlaceholderDistro(
  ctx: ToolSurfaceContext,
  cwd: string | undefined,
  store?: string,
): string | undefined {
  if (typeof cwd !== "string" || cwd.length === 0) return undefined;
  try {
    const mapped = mapRemoteWorkspaceLocalPathSync(resolveRemoteWorkspaceStore(store), cwd);
    if (mapped === undefined) return undefined;
    return resolveWslHostDistro(ctx, mapped.host) ?? (distroFromWslHandle(mapped.host) || undefined);
  } catch {
    return undefined;
  }
}

/**
 * Best-effort distro name for the WSL execution host a Session selected. The
 * default providers name handles `wsl-<distro>` and display names after the
 * distro; a custom handle/display name that cannot be tied to a distro yields
 * undefined, so the caller still asks for an explicit `distro`.
 *
 * @param ctx - the tool's context.
 * @param agent - the Agent whose Session selection is read.
 * @returns the distro name, or undefined.
 */
export function selectedWslDistro(ctx: ToolSurfaceContext, agent: unknown): string | undefined {
  try {
    const session = (agent as { session?: unknown } | undefined)?.session;
    if (session === undefined) return undefined;
    const host = selectedToolHost(ctx, session)?.host;
    if (host === undefined) return undefined;
    return resolveWslHostDistro(ctx, host);
  } catch {
    return undefined;
  }
}

/** The pseudo-distro a check lands under when this run's scope never executed it. */
const NOT_RUN = "(not run)";
/** The detail a scope-filtered skip row carries; the marker the renderer buckets on. */
const SCOPE_SKIP_DETAIL = "not run in this scope";
/** The detail prefix a CLI-gated skip row carries (the blocker follows it). */
const SKIP_DETAIL_PREFIX = "skipped: ";

/**
 * Every check id the doctor can emit — the CLI's whole probing surface,
 * including the ids that only appear conditionally (`distro.present` for a
 * configured-but-missing distro, `fix.git-trust` for a `--fix` run) and the
 * `tools.*` ids the optional-tool loop constructs. The itemized listing uses
 * this to show the checks a scoped (quick or section) run did NOT execute as
 * explicit `[SKIP]` rows instead of silently dropping them; the parity test
 * in `test/wsl-doctor-tool.test.mjs` re-extracts the ids from the CLI source
 * and fails when the catalog drifts. A full run carries no scope, so a
 * conditional id whose trigger never fired (no distro is missing, no
 * `--fix`) also surfaces there under the generic `no scope recorded`
 * reason — for those ids the honest reading is "did not fire", not
 * "out of scope".
 */
export const CHECK_CATALOG: readonly string[] = [
  "agent.cache",
  "agent.handshake",
  "agent.home-writable",
  "agent.native",
  "config.effective",
  "config.migration",
  "config.preset-trap",
  "config.wslconfig",
  "distro.clock",
  "distro.disk",
  "distro.dns",
  "distro.identity",
  "distro.present",
  "distro.reachable",
  "distro.unc",
  "distro.wsl-conf-automount",
  "distro.wsl-conf-boot",
  "distro.wsl-conf-interop",
  "distro.wsl-mode",
  "fix.git-trust",
  "functional.exec",
  "functional.fs",
  "functional.native",
  "functional.sandbox",
  "git.credentials",
  "git.win-safe",
  "host.disk",
  "host.distros",
  "host.platform",
  "peers.versions",
  "runtime.scopes",
  "sandbox.bwrap",
  "sandbox.bwrap-usable",
  "sandbox.deny-reads",
  "sandbox.grants",
  "sandbox.isolation",
  "session.linger",
  "session.systemd",
  "session.systemd-run",
  "session.user-manager",
  "tools.git",
  "tools.inotifywait",
  "tools.node",
  "tools.rg",
];

/**
 * Digest one doctor report down to what the model acts on: the verdict, the
 * blockers, every failing check with its copy-paste remedy, and the
 * per-section tallies that make the passed checks visible (a bare verdict
 * says nothing about what was tested — the sections do). Warnings and
 * skipped legs count but do not list — the report's own ids name them when
 * the model asks.
 * @param report - the collected (and live-merged) doctor report.
 * @param sessionDistro - the distro this session runs in, when known; the
 *   matching tally is flagged so the rendered summary can name it.
 * @returns the digest.
 */
export function digestReport(report: DoctorReportLike, sessionDistro?: string): DoctorDigest {
  const checks = report.checks ?? [];
  const failing = checks
    .filter((check) => check.status === "fail")
    .map((check) => ({
      id: check.id,
      detail: check.detail ?? "",
      remedy: check.remedy === undefined || check.remedy.length === 0 ? "no remedy — see docs/DIAGNOSTICS.md" : check.remedy,
      ...(check.distro === undefined ? {} : { distro: check.distro }),
    }));
  const blockers = report.blockers ?? failing.map((check) => check.id);
  const verdict = report.verdict ?? (blockers.length === 0 ? "ready" : "blocked");
  const warningCount = report.summary?.warn ?? checks.filter((check) => check.status === "warn").length;
  const skippedCount = report.summary?.skipped ?? checks.filter((check) => check.status === "skipped").length;
  const sections = SECTIONS
    .map((section) => {
      const rows = checks.filter((check) => sectionOf(check.id) === section && check.status !== "skipped");
      const count = (status: string) => rows.filter((check) => check.status === status).length;
      return {
        section,
        ok: count("ok"),
        warn: count("warn"),
        fail: count("fail"),
        unknown: count("unknown"),
      };
    })
    .filter((tally) => tally.ok + tally.warn + tally.fail + tally.unknown > 0);
  // Per-distro tallies in first-appearance order. Host-wide checks carry no
  // distro and group under "(host)" so the summary stays complete.
  const distroVerdictByName = new Map(report.distroVerdicts?.map((row) => [row.name, row.verdict]) ?? []);
  const distroMap = new Map<string, DistroTally>();
  for (const check of checks) {
    const name = check.distro ?? "(host)";
    let tally = distroMap.get(name);
    if (tally === undefined) {
      tally = { name, ok: 0, warn: 0, fail: 0, unknown: 0, info: 0, skipped: 0 };
      distroMap.set(name, tally);
    }
    if (check.status === "ok") tally.ok += 1;
    else if (check.status === "warn") tally.warn += 1;
    else if (check.status === "fail") tally.fail += 1;
    else if (check.status === "unknown") tally.unknown += 1;
    else if (check.status === "info") tally.info += 1;
    else if (check.status === "skipped") tally.skipped += 1;
  }
  const distros = [...distroMap.values()].map((tally) => {
    const verdict = distroVerdictByName.get(tally.name);
    return {
      ...tally,
      ...(sessionDistro !== undefined && tally.name === sessionDistro ? { session: true } : {}),
      ...(verdict === undefined ? {} : { verdict }),
    };
  });
  // Scope the listing never drops silently: every catalog id the report did
  // not carry joins the items as an explicit skip row, so a quick or
  // section-scoped answer still shows the full check surface. The same set
  // feeds `notRun`, which the panel renders as "the full run covers N more".
  const reported = new Set(checks.map((check) => check.id));
  const notRunIds = CHECK_CATALOG.filter((id) => !reported.has(id));
  return {
    verdict,
    blockers,
    failing,
    warningCount,
    skippedCount,
    sections,
    distros,
    items: (() => {
      const rows: CheckItem[] = checks.map((check) => ({
        id: check.id,
        title: check.title ?? check.id,
        status: check.status,
        detail: check.detail ?? "",
        ...(check.distro === undefined ? {} : { distro: check.distro }),
        ...(check.remedy === undefined || check.remedy.length === 0
          ? check.status === "fail" ? { remedy: "no remedy — see docs/DIAGNOSTICS.md" } : {}
          : { remedy: check.remedy }),
      }));
      for (const id of notRunIds) {
        rows.push({ id, title: id, status: "skipped", detail: SCOPE_SKIP_DETAIL, distro: NOT_RUN, scopeSkip: true });
      }
      return rows;
    })(),
    notRun: notRunIds.length,
    ...(report.scope === undefined ? {} : { scope: report.scope }),
    distroVerdicts: report.distroVerdicts ?? [],
    note: verdict === "ready"
      ? t("doctorDigestNoteReady", {})
      : t("doctorDigestNoteBlocked", {}),
  };
}

/**
 * Render the digest as the tool's text output, in the style of a regular
 * diagnostic tool: one verdict line, then an itemized listing — every check
 * the report carried, grouped by distro, each with an explicit status marker
 * (`[OK]` / `[WARN]` / `[FAIL]` / `[INFO]` / `[SKIP]` / `[??]`), its name and
 * what it found. A failed check carries its copy-paste remedy on the next
 * line; a warned check carries its detail, which is already the remedy's
 * context. The model narrates this; keeping it plain text keeps the
 * transcript readable.
 * @param digest - the digested report.
 * @returns the multi-line text.
 */
export function renderDigest(digest: DoctorDigest): string {
  const lines: string[] = [t("doctorDigestVerdict", { verdict: digest.verdict.toUpperCase() })];
  const mark = (status: string): string => {
    if (status === "ok") return "[ OK ]";
    if (status === "warn") return "[WARN]";
    if (status === "fail") return "[FAIL]";
    if (status === "info") return "[INFO]";
    if (status === "skipped") return "[SKIP]";
    return "[ ?? ]";
  };
  // Group the itemized listing by distro in first-appearance order; the
  // session distro is labeled so the reader knows which group is "here".
  const sessionName = digest.distros.find((tally) => tally.session)?.name;
  const groups: Array<{ name: string, items: CheckItem[] }> = [];
  for (const item of digest.items) {
    const name = item.distro ?? "(host)";
    let group = groups.find((entry) => entry.name === name);
    if (group === undefined) {
      group = { name, items: [] };
      groups.push(group);
    }
    group.items.push(item);
  }
  for (const group of groups) {
    const tally = digest.distros.find((entry) => entry.name === group.name);
    const label = group.name === "(host)"
      ? t("doctorDigestHostLabel", {})
      : group.name === NOT_RUN
        ? t("doctorDigestNotRunLabel", {})
        : sessionName !== undefined && group.name === sessionName ? t("doctorDigestSessionLabel", { name: group.name }) : group.name;
    lines.push("", `== ${label} =`);
    // Skip rows carry no actionable content — one summary line per group
    // instead of one row per check, so the checks that actually ran keep
    // the reader's attention. Two distinct reasons share the bucket and must
    // not blur: out-of-scope checks (the run's profile never touched them)
    // collapse into one line that names the scope's shape, while a failed
    // prerequisite's gated smoke legs keep one line each — their blocker is
    // the actionable fact.
    const skipped = group.items.filter((item) => item.status === "skipped");
    const scoped = skipped.filter((item) => item.detail === SCOPE_SKIP_DETAIL);
    const gated = skipped.filter((item) => item.detail !== SCOPE_SKIP_DETAIL);
    for (const item of group.items) {
      if (item.status === "skipped") continue;
      const name = item.title === item.id ? item.id : `${item.id} — ${item.title}`;
      lines.push(`${mark(item.status)} ${name}${item.detail.length > 0 ? `: ${item.detail}` : ""}`);
      if (item.status === "fail" && item.remedy !== undefined && item.remedy.length > 0) {
        lines.push(t("doctorDigestFixPrefix", { remedy: item.remedy }));
      }
    }
    if (scoped.length > 0) {
      const reason = digest.scope === undefined
        ? t("doctorSkipReasonGeneric", {})
        : digest.scope.quick
          ? t("doctorSkipReasonQuick", {})
          : t("doctorSkipReasonSections", { sections: digest.scope.sections.join(", ") });
      lines.push(t("doctorDigestSkipRow", { n: scoped.length, reason, ids: scoped.map((item) => item.id).join(", ") }));
    }
    for (const item of gated) {
      const detail = item.detail.startsWith(SKIP_DETAIL_PREFIX) ? item.detail.slice(SKIP_DETAIL_PREFIX.length) : item.detail;
      lines.push(t("doctorSkipGated", { id: item.id, reason: detail }));
    }
    if (tally !== undefined) {
      const counts: string[] = [];
      if (tally.ok > 0) counts.push(t("doctorTallyOk", { n: tally.ok }));
      if (tally.warn > 0) counts.push(t("doctorTallyWarn", { n: tally.warn }));
      if (tally.fail > 0) counts.push(t("doctorTallyFail", { n: tally.fail }));
      if (tally.unknown > 0) counts.push(t("doctorTallyUnknown", { n: tally.unknown }));
      if (tally.info > 0) counts.push(t("doctorTallyInfo", { n: tally.info }));
      if (tally.skipped > 0) counts.push(t("doctorTallySkipped", { n: tally.skipped }));
      if (counts.length > 0) lines.push(`-- ${counts.join(", ")}`);
    }
  }
  const blockers = digest.failing.map((check) =>
    check.distro !== undefined && digest.distros.length > 1 ? `${check.distro}/${check.id}` : check.id
  );
  if (digest.failing.length === 0) {
    lines.push("", digest.note);
  } else {
    lines.push("", t("doctorDigestBlockedTail", { blockers: blockers.join(", "), warnings: digest.warningCount, skipped: digest.skippedCount, note: digest.note }));
  }
  return lines.join("\n");
}

/**
 * The doctor collector this run uses. No host row provides a `doctor`
 * service, so a required inject would fail the whole preset mount; the
 * collector resolves per call instead: a provided `doctor` service through
 * the optional `ctx.get` (cordis answers undefined for an absent name, and a
 * `get` needs no inject), else the plain `doctor` property of a plain-object
 * context (the test seam), else the package's own `doctorReport` — the
 * sanctioned in-process collector, imported from the composition root.
 *
 * The property is read off a plain object only. A mounted cordis Context
 * answers an undeclared service property by throwing
 * (`cannot get property "doctor" without inject`), so after `ctx.get` has
 * said the service is absent, reading `ctx.doctor` there would turn the
 * fallback into a refusal on every call.
 *
 * @param ctx - the cordis context the row mounted in.
 * @returns the collector: distro in, versioned doctor report out.
 */
export async function doctorCollector(
  ctx: WslDoctorToolContext,
): Promise<DoctorCollector> {
  if (typeof ctx.get === "function") {
    const provided = ctx.get("doctor");
    if (typeof provided === "function") return provided as DoctorCollector; // the provided service's contract is this module's `doctor` slice
  }
  if (Object.getPrototypeOf(ctx) === Object.prototype && typeof ctx.doctor === "function") return ctx.doctor;
  return doctorReport;
}

/**
 * Mount the tool.
 *
 * @param ctx - the cordis context (the preset realm, where the tools
 *   registry and the workingDirectory service are reachable).
 */
export async function apply(ctx: WslDoctorToolContext): Promise<void> {
  ctx.tools.register(defineTool({
    name: "wsl_doctor",
    host: "independent",
    description: "Run the WSL environment doctor for this session's distro or selected WSL execution host. Default depth \"quick\" (~10 s); use \"full\" only when the user asks for a complete diagnosis. Returns the verdict, blockers, and report.",
    parameters: {
      distro: {
        type: "string",
        description: "Distro to examine. Omit to examine this session's own distro.",
      },
      depth: {
        type: "string",
        enum: ["quick", "full"],
        description: "quick (default): prerequisites only (~10 s) — the right first call. full: every check including the agent smokes — pass it only when the user asked for a complete diagnosis.",
      },
      section: {
        type: "string",
        enum: ["host", "sandbox", "session", "conf", "net", "agent"],
        description: "Restrict the run to one section for a focused follow-up (e.g. session to re-check systemd/linger after a fix). Overrides depth.",
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          verdict: { type: "string", required: true, description: "ready or blocked." },
          blockers: { type: "string", required: true, description: "Comma-separated blocking check ids; empty when ready." },
          report: { type: "string", required: true, description: "Itemized per-check listing grouped by distro — each check with an explicit [OK]/[WARN]/[FAIL] status marker, what it found, and the copy-paste fix for every failure." },
        },
      },
      render: (_args, value) => [{ type: "text", text: value.report }],
    },
    async execute(args, exec): Promise<{ verdict: string, blockers: string, report: string }> {
      const argv = args as { distro?: string, depth?: string, section?: string };
      let distro = argv.distro ?? "";
      // A model-supplied name is validated before it reaches the CLI, so it
      // can never be read back as a doctor option (the collector validates
      // again; this keeps the tool's own error first).
      if (distro.length > 0) distro = assertDoctorDistro(distro);
      if (distro.length === 0) {
        if (exec.agent === undefined) throw new Error("wsl_doctor requires an agent Session (or an explicit distro)");
        const candidates: string[] = [];
        const addCandidate = (value: unknown): void => {
          if (typeof value === "string" && value.length > 0 && !candidates.includes(value)) {
            candidates.push(value);
          }
        };
        try {
          addCandidate(await ctx.workingDirectory.ensure(exec.agent, exec.signal));
        } catch {
          // A local workspace that cannot be validated is not fatal when the
          // session header or selected execution host names the distro.
        }
        const session = (exec.agent as { session?: { header?: { cwd?: unknown } } }).session;
        try {
          addCandidate(ctx.workingDirectory.get?.(session));
        } catch {
          // Ignore unavailable synchronous cwd lookup.
        }
        addCandidate(session?.header?.cwd);
        const fromUnc = candidates.map((candidate) => distroOfUnc(candidate)).find((value) => value !== undefined);
        const fromHost = selectedWslDistro(ctx, exec.agent);
        const fromPlaceholder = candidates
          .map((candidate) => resolvePlaceholderDistro(ctx, candidate))
          .find((value) => value !== undefined);
        distro = fromUnc ?? fromHost ?? fromPlaceholder ?? "";
      }
      if (distro.length === 0) {
        throw new Error("wsl_doctor could not resolve the session's distro from its working directory or selected execution host — pass one explicitly");
      }
      const quick = argv.section === undefined || argv.section.length === 0 ? argv.depth !== "full" : false;
      const sections = argv.section !== undefined && argv.section.length > 0 ? [argv.section] : undefined;
      const doctor = await doctorCollector(ctx);
      const report = await doctor(distro, {
        ...(quick ? { quick: true } : {}),
        ...(sections !== undefined ? { sections } : {}),
        // The run is a subprocess: the caller's cancellation (Esc on the
        // tool call) kills it instead of leaving it to finish unwatched.
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      });
      // The CLI cannot see live services; this row mounts in the app, so it
      // adds the effective-provider check for the three root-plane takeovers
      // and the environment-registry watch.
      const collected = mergeEnvironmentReport(mergeTakeoverReport(report, takeoverSnapshot(ctx)), environmentSnapshot(ctx));
      const surface = execHostToolSurface(ctx, exec.agent);
      const blocked = execHostBlockedTools(ctx, exec.agent);
      const withSurface = surface === undefined ? collected : withToolSurface(collected, surface);
      const withBlocked = blocked === undefined ? withSurface : withBlockedBoundTools(withSurface, blocked);
      const outerWorkspace = execHostOuterWorkspaceWarning(ctx, exec.agent, withBlocked, distro);
      const withOuterWorkspace = outerWorkspace === undefined ? withBlocked : withOuterWorkspaceWarning(withBlocked, outerWorkspace, distro);
      const digest = digestReport(withOuterWorkspace, distro);
      return { verdict: digest.verdict, blockers: digest.blockers.join(", "), report: renderDigest(digest) };
    }
  }));
}
