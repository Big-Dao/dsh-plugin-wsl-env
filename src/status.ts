/**
 * The sidebar panel's diagnostic route (`GET`/`POST`/`DELETE /api/wsl-env/status`).
 *
 * The panel is a status/config surface, and the authoritative environment
 * verdict is the doctor's. A browser plugin cannot reach a plugin-private Host
 * method (the Client Remote assembly fixes its namespaces at build time), but
 * it can reach an **authenticated exact Fetch route** on the `/api` channel:
 * `ctx.connection.fetch.register` is the same seam the shipped Session-log and
 * file routes use, it admits only the owner Peer, and it needs no generated
 * wire schema. This row therefore publishes three answers:
 *
 *   - `GET /api/wsl-env/status` — the installed distros (from `wsl.exe -l -q`,
 *     which starts nothing) plus the last successful verdict per distro,
 *     restored from the store below;
 *   - `GET /api/wsl-env/status?distro=<name>` — one distro's quick doctor
 *     report, digested to the same shape the `/wsl-doctor` command renders;
 *   - `GET /api/wsl-env/status?distro=<name>&full=1` — one distro's full,
 *     read-only doctor report;
 *   - `POST /api/wsl-env/status?distro=<name>` — the explicit repair action:
 *     a full doctor run with `--fix-owned`, which sweeps stale session scopes
 *     and purges a broken agent cache, then re-verifies both and answers with
 *     the same digest plus the `fix.*` rows. Nothing outside the plugin's own
 *     state is touched (no packages, no Windows git config);
 *   - `DELETE /api/wsl-env/status[?distro=<name>]` — the panel's clear action:
 *     drops one distro's stored verdict, or every stored verdict when no distro
 *     is named, and answers `{ cleared: <count> }`. Clearing is host-local on
 *     purpose: it reads no distro list and probes nothing, so it still works
 *     while `wsl.exe` or the doctor is unavailable. The next GET runs the
 *     doctor again instead of serving a removed entry.
 *
 * The doctor runs as the standalone CLI subprocess, exactly as the command row
 * runs it, so a diagnosis still answers when the plugin's own module graph is
 * what is broken. Runs are cached per distro for `cacheMs`; `refresh=1` drops
 * the entry. A check is only ever started by an explicit click in the panel:
 * probing a stopped distro boots it, which a page load must not do to every
 * installed distro. Clearing starts nothing.
 *
 * The last result per distro — success or failure — is persisted to
 * `$DSH_HOME/cache/dsh-plugin-wsl-env/status.json` (falling back to `~/.dsh`),
 * so a page reload or an app restart still shows what the last check found and
 * when. `source` records whether that run came from an explicit panel action
 * or from the page-load background refresh; a failed background run overwrites
 * the stored result exactly as it was observed. Results are never labeled
 * expired: the timestamp is the timestamp, and the row's check buttons are the
 * next step. Writing is best-effort — a read-only home degrades to the
 * in-memory cache rather than failing the diagnosis.
 *
 * This is a TypeScript source built to `lib/status.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/status
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { jsonResponse } from "./http-route.js";
import { atomicWriteJson, resolveDshHome } from "./state-io.js";
import { listDistros, listRunningDistros, partitionWslDistros } from "./wsl.js";
import { digestReport, sectionOf, type DoctorDigest, type DoctorReportLike } from "./wsl-doctor-tool.js";
import { runDoctorCli } from "./wsl-doctor-command.js";
import { mergeAutoPresetSeam, mergeSessionModeSeam } from "./doctor-live.js";
import { runtimePreparationSnapshots, workspaceChangesDiagnosticSnapshots, type RuntimePreparationEvent, type WorkspaceChangesDiagnostic } from "./environment-wsl-core.js";
import { DEFAULT_ELECTRON_DOWNLOAD_SOURCE } from "./environment-electron-runtime.js";
import { installMessagesLocale, messagesLocale, t } from "./messages.js";
import { mergeTakeoverReport, takeoverSnapshot, type TakeoverSnapshot } from "./takeover-report.js";

export const name = "wsl-status";

/** The one route the panel fetches; it must live under the `/api` channel. */
export const STATUS_PATH = "/api/wsl-env/status";

/** The on-disk schema version. */
const STORE_VERSION = 1;

/**
 * Where the last successful results live: the harness home's cache directory,
 * falling back to `~/.dsh` when the Host process names no home. The panel's
 * guidance must survive a page reload and an app restart; an in-memory cache
 * cannot, because the page's own reload drops the browser state and a plugin
 * reload drops the process state.
 * @returns the absolute path of the status store.
 */
function defaultStatePath(): string {
  return join(resolveDshHome(), "cache", "dsh-plugin-wsl-env", "status.json");
}

export const Config = z.object({
  /** How long one distro's quick verdict stays fresh, in milliseconds. */
  cacheMs: z.natural().default(15_000),
  /** Deadline for one scoped quick doctor run, in milliseconds; the floor keeps the derived probe deadline positive. */
  timeoutMs: z.natural().min(3_000).default(90_000),
  /** `wsl.exe` to list the distros; keep in step with the providers' `wslPath`. */
  wslPath: z.string().default("wsl.exe"),
});

/** The config schema's validated output. */
export interface StatusConfig {
  /** How long one distro's quick verdict stays fresh, in milliseconds. */
  cacheMs?: number;
  /** Deadline for one scoped quick doctor run, in milliseconds. */
  timeoutMs?: number;
  /** `wsl.exe` to list the distros. */
  wslPath?: string;
}

/** The CLI runner seam: argv in, one JSON report out. */
type DoctorCli = (argv: string[], signal?: AbortSignal, timeoutMs?: number) => Promise<string>;

/** One warning the report carried: advisory, not blocking. */
export interface StatusWarning {
  /** The check id. */
  id: string;
  /** What the check saw. */
  detail: string;
  /** The remedy the CLI printed, when it printed one. */
  remedy?: string;
}

/** One repair the doctor performed (or attempted), as the panel consumes it. */
export interface StatusRepair {
  /** The doctor's fix check id: `fix.scopes` or `fix.cache`. */
  id: string;
  /** What was attempted. */
  title: string;
  /** The doctor's status: `ok` when the fresh probe verified it, `warn` otherwise. */
  status: string;
  /** The before → after evidence. */
  detail: string;
  /** What to do when the repair did not take. */
  remedy?: string;
}

/** One check row, as the panel's expandable detail renders it. */
export interface StatusCheck {
  /** The check id. */
  id: string;
  /** The check's display name. */
  title: string;
  /** The doctor's status: `ok`, `warn`, `fail`, `info`, `skipped` or `unknown`. */
  status: string;
  /** What the check saw. */
  detail: string;
  /** The remedy the CLI printed, when it printed one. */
  remedy?: string;
  /** The doctor section the check belongs to, for grouping. */
  section: string;
}

/** One distro's verdict, as the panel consumes it. */
export interface DistroStatusView {
  /** The distro the verdict belongs to. */
  distro: string;
  /** `ready` and `blocked` come from the report; `error` means the run failed. */
  verdict: "ready" | "blocked" | "error";
  /** Whether this answer came from a full doctor run rather than the quick scope. */
  full: boolean;
  /** Whether this answer came from the explicit full `--fix-owned` repair action. */
  repaired: boolean;
  /** The doctor's fix rows: what the repair did and whether it verified. */
  repairs: StatusRepair[];
  /**
   * The findings `--fix-owned` can act on right now: `runtime.scopes` with
   * stale units, `agent.cache` with unusable entries, and `agent.handshake`
   * when the cache explains it. Everything else is manual — its remedy is
   * the next step, and the panel must not offer a repair that cannot apply.
   */
  repairable: string[];
  /** Whether missing `sandbox.bwrap` can be installed via `POST ?action=install`. */
  installable?: boolean;
  /** Non-owned system fixes (`git.win-safe`, `session.linger`) available via `POST ?action=system`. */
  systemRepairable?: string[];
  /** Unix epoch milliseconds of the run. */
  checkedAt: number;
  /** Every failing check with the remedy the CLI printed. */
  failures: Array<{ id: string; detail: string; remedy: string }>;
  /** Every warning check, so a ready verdict still shows what to look at. */
  warnings: StatusWarning[];
  /**
   * The result's structure: how many checks landed in each status. Synthetic
   * "not run in this scope" rows and the repair's own `fix.*` rows are
   * excluded, so the numbers describe the environment this distro answered.
   */
  counts: { ok: number; warn: number; fail: number; info: number; skipped: number; unknown: number };
  /** Per-section tallies, in the doctor's section order. */
  sections: DoctorDigest["sections"];
  /**
   * Every check this run executed, with its result — the panel's expandable
   * "details" list. Synthetic "not run in this scope" rows are excluded (the
   * `notRun` count speaks for them), so a row never claims a check it did not
   * run.
   */
  checks: StatusCheck[];
  /**
   * Catalog checks a scoped run never executed. Zero for a full run: its
   * unlisted catalog ids are conditional checks that did not fire, not a
   * coverage gap to advertise.
   */
  notRun: number;
  /** The report's unresolved blocker ids. */
  blockers: string[];
  /** Whether the answer came from the persisted or in-memory cache. */
  cached?: boolean;
  /**
   * Who started the run: an explicit panel action (`user`) or the page-load
   * refresh for an already-running distro (`background`). Persisted with the
   * result so a reload still says where the check came from.
   */
  source: "user" | "background";
  /** Why the run failed, when `verdict` is `error`. */
  error?: string;
}

/** The answer to a list request. */
export interface DistroListReply {
  /** User-facing installed distro names, WSL's own order (internal helper distros excluded). */
  distros: string[];
  /** Known internal helper distros (e.g. `docker-desktop`, `docker-desktop-data`), omitted when empty. */
  internalDistros?: string[];
  /** The installed distros that are running now; only these may be refreshed in the background. */
  running: string[];
  /** The last stored verdict per installed distro, complete so a reload keeps its details. */
  cached: DistroStatusView[];
  /** Optional experimental remote-workspace health summary; absent on older callers. */
  remoteWorkspaces?: RemoteWorkspaceHealth;
}

/** Non-secret in-process health for the experimental remote-workspace bridge. */
export interface RemoteWorkspaceHealth {
  /** Registered execution-host handles; only `wsl-*` entries are included. */
  hosts: string[];
  /** Latest managed Electron preparation event per distro. */
  runtime: RuntimePreparationEvent[];
  /** Active Electron download base URL (shown with mirror hints on download failure). */
  electronSource?: string;
  /** Root filesystem routing is available for placeholder workspaces. */
  fileBridge: boolean;
  /** Bound official execution-host tools can be selected and assigned. */
  toolBridge: boolean;
  /** Latest non-secret workspace-change recorder stage per Session. */
  workspaceChanges: WorkspaceChangesDiagnostic[];
}

/** The answer to a clear request. */
export interface ClearReply {
  /** How many stored verdicts the request removed; 0 when the entry was already absent. */
  cleared: number;
  /** The distro whose verdict was removed; absent when every stored verdict was removed. */
  distro?: string;
}

/** The route handler this module publishes. */
export type StatusHandler = (request: Request) => Promise<Response>;

/** One exact route's registration shape. */
interface ConnectionRoute {
  readonly path: string;
  readonly methods: readonly string[];
  readonly requestBody: "buffered" | "streaming";
  readonly fetch: (request: Request) => Promise<Response>;
}

/** The connection slice this row registers into. */
interface ConnectionFace {
  /** The exact-Fetch route registry. */
  readonly fetch: {
    /** Register one exact route; the returned disposer withdraws it. */
    register: (route: ConnectionRoute) => () => Promise<void> | void;
  };
}

/**
 * The context slice this row consumes. `inject`/`effect` are Cordis fiber
 * methods; the optional seams exist so the handler and registration are
 * unit-testable without a boot.
 */
interface StatusContext {
  /** Optional cordis-style lookup: how production resolves the connection. */
  get?: (name: string) => unknown;
  /** Wait for a service, then run the callback in its scope. */
  inject?: (deps: readonly string[], callback: (scope: StatusContext) => void) => unknown;
  /** Own one disposer on the calling fiber. */
  effect?: (callback: () => () => void, label?: string) => unknown;
  /** The Host connection whose `/api` channel carries the route. */
  connection?: ConnectionFace;
}

/** One cached verdict with its timestamp. */
interface CachedVerdict {
  readonly at: number;
  readonly view: DistroStatusView;
}

/** The status store's on-disk shape. */
interface StoredStatus {
  version: number;
  distros: Record<string, DistroStatusView>;
}

/**
 * Read the status store. A missing, unreadable or malformed file is no
 * guidance at all: the handler starts empty and the next check rewrites it.
 * @param path - the store path; empty disables persistence.
 * @returns the parsed store, or undefined.
 */
function readStored(path: string): StoredStatus | undefined {
  if (path.length === 0) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StoredStatus>;
    if (parsed.version !== STORE_VERSION || parsed.distros === null || typeof parsed.distros !== "object") return undefined;
    return { version: STORE_VERSION, distros: parsed.distros };
  } catch {
    return undefined;
  }
}

/**
 * Write the last successful verdicts atomically. A read-only or missing home
 * must not fail the diagnosis that produced them, so a write error is
 * swallowed: the in-memory answer still reaches the panel. An empty map removes
 * the store instead of leaving an empty file behind, so "clear all" leaves no
 * history for the next load to restore.
 * @param path - the store path; empty disables persistence.
 * @param verdicts - the verdicts to persist, keyed by distro.
 */
function writeStored(path: string, verdicts: Map<string, CachedVerdict>): void {
  if (path.length === 0) return;
  try {
    if (verdicts.size === 0) {
      rmSync(path, { force: true });
      return;
    }
    const distros: Record<string, DistroStatusView> = {};
    for (const [distro, entry] of verdicts) {
      const stored: DistroStatusView = { ...entry.view };
      delete stored.cached;
      distros[distro] = stored;
    }
    atomicWriteJson(path, { version: STORE_VERSION, distros });
  } catch {
    // Best effort: the result is still served from memory.
  }
}

/** The handler options a test builds directly. */
export interface StatusHandlerOptions {
  /** How long a verdict stays fresh. */
  cacheMs: number;
  /** Deadline for one run. */
  timeoutMs: number;
  /** Installed distro names, WSL's order. */
  distros: () => Promise<string[]>;
  /** The CLI runner. */
  runCli: DoctorCli;
  /** Clock seam. */
  now?: () => number;
  /** Where the last results persist; `""` disables persistence. */
  statePath?: string;
  /** Running distro names, for the panel's background refresh. */
  running?: () => Promise<string[]>;
  /**
   * The effective takeover providers this process sees; the panel adds them
   * as the `providers.takeover` check. Absent keeps the panel's historical
   * shape (the route tests and the standalone CLI path).
   */
  providers?: () => readonly TakeoverSnapshot[];
  /** Optional live experimental remote-workspace health, added only when wired. */
  remoteWorkspaces?: () => RemoteWorkspaceHealth;
  /** Retry preparing one distro's daemon runtime through `wslEnvironmentRuntime.prepare`. */
  retryRuntime?: (distro: string) => Promise<{ ok: boolean, error?: string }>;
}

/**
 * Build the JSON response for one request.
 * @param body - the JSON-serializable value.
 * @param status - the HTTP status.
 * @returns a JSON response.
 */
const json = jsonResponse;

/**
 * Count the statuses the report actually produced for this distro, leaving
 * out the digest's synthetic "not run in this scope" catalog rows.
 * @param findings - the report's rows, already stripped of `fix.*` rows.
 * @returns the per-status totals.
 */
function countsOf(findings: DoctorDigest["items"]): DistroStatusView["counts"] {
  const actual = findings.filter((item) => item.distro !== "(not run)");
  const count = (status: string): number => actual.filter((item) => item.status === status).length;
  return {
    ok: count("ok"),
    warn: count("warn"),
    fail: count("fail"),
    info: count("info"),
    skipped: count("skipped"),
    unknown: count("unknown"),
  };
}

/**
 * Digest one parsed doctor report into the panel's shape.
 * @param digest - the shared digest the command and the tool render.
 * @param distro - the distro the report answers for.
 * @param now - the run's timestamp.
 * @param full - whether the run covered the full doctor scope.
 * @param repaired - whether the run was the `--fix-owned` repair action.
 * @param source - who started the run.
 * @returns the panel view.
 */
function viewOf(digest: DoctorDigest, distro: string, now: number, full: boolean, repaired: boolean, source: "user" | "background"): DistroStatusView {
  // The fix rows are the repair's own narration, not findings about the
  // environment: keep them out of the failure/warning lists so a repair does
  // not double-list its work, and surface them separately.
  // The digest also carries synthetic skip rows for catalog ids the report
  // never emitted (`fix.git-trust` on a quiet run): only the fix rows the
  // doctor actually produced are repairs.
  const fixes = digest.items.filter((item) => item.id.startsWith("fix.") && item.status !== "skipped");
  const findings = digest.items.filter((item) => !item.id.startsWith("fix."));
  // Which findings the plugin-owned repair can actually act on. A repair
  // button that cannot apply is worse than no button: the user sees warnings,
  // clicks "Repair", and nothing changes. The cache only explains a failed
  // handshake when the cache is the finding — otherwise the handshake needs a
  // reinstall or a resync, not a purge.
  // A broken cache is `warn` under `agentBackend: auto` and `fail` under
  // `native`; both are plugin-owned and repairable by the purge.
  const cacheBroken = findings.some((item) => item.id === "agent.cache" && (item.status === "warn" || item.status === "fail"));
  const repairable = findings
    .filter((item) => (item.id === "runtime.scopes" && item.status === "warn")
      || (item.id === "agent.cache" && (item.status === "warn" || item.status === "fail"))
      || (item.id === "agent.handshake" && item.status === "fail" && cacheBroken))
    .map((item) => item.id);
  const installable = findings.some((item) => item.id === "sandbox.bwrap" && item.status === "fail");
  const systemdOk = findings.some((item) => item.id === "session.systemd" && item.status === "ok");
  const systemRepairable = findings
    .filter((item) => (item.id === "git.win-safe" && item.status === "warn")
      || (item.id === "session.linger" && (item.status === "warn" || item.status === "fail") && systemdOk))
    .map((item) => item.id);
  // Every executed check, in report order, grouped later by section. The
  // synthetic catalog rows and the repair's own `fix.*` narration are not
  // findings about this distro, so they stay out.
  const checkRows: StatusCheck[] = findings
    .filter((item) => item.scopeSkip !== true)
    .map((item) => ({
      id: item.id,
      title: item.title,
      status: item.status,
      detail: item.detail,
      ...(item.remedy === undefined ? {} : { remedy: item.remedy }),
      section: sectionOf(item.id),
    }));
  return {
    distro,
    verdict: digest.verdict === "ready" ? "ready" : "blocked",
    full,
    repaired,
    repairs: repaired
      ? fixes.map((item) => ({
        id: item.id,
        title: item.title,
        status: item.status,
        detail: item.detail,
        ...(item.remedy === undefined ? {} : { remedy: item.remedy }),
      }))
      : [],
    repairable,
    ...(installable ? { installable: true } : {}),
    ...(systemRepairable.length > 0 ? { systemRepairable } : {}),
    checkedAt: now,
    cached: false,
    source,
    failures: digest.failing
      .filter((check) => !check.id.startsWith("fix."))
      .map((check) => ({ id: check.id, detail: check.detail, remedy: check.remedy })),
    warnings: findings
      .filter((item) => item.status === "warn")
      .map((item) => ({
        id: item.id,
        detail: item.detail,
        ...(item.remedy === undefined ? {} : { remedy: item.remedy }),
      })),
    // Count the rows this run actually answered. The digest's synthetic
    // "not run in this scope" rows describe the catalog, not this distro, and
    // a repair's own `fix.*` rows are narration — both stay out.
    counts: countsOf(findings),
    sections: digest.sections,
    checks: checkRows,
    notRun: digest.scope === undefined ? 0 : digest.notRun,
    blockers: digest.blockers,
  };
}

/**
 * Build the route handler.
 *
 * One handler owns one cache, so the row registers exactly one instance and an
 * unload drops every verdict with it.
 *
 * @param options - the distro, runner, and cache seams.
 * @returns the request handler.
 */
export function createStatusHandler(options: StatusHandlerOptions): StatusHandler {
  const now = options.now ?? (() => Date.now());
  const statePath = options.statePath ?? defaultStatePath();
  const verdicts = new Map<string, CachedVerdict>();
  /**
   * The run currently owning each distro (one at a time, whatever its mode)
   * and the mode that run serves. A second request for the same mode joins
   * it; a different mode queues behind it, so a background quick result can
   * never overwrite a repair that is still running.
   */
  const inflight = new Map<string, Promise<DistroStatusView>>();
  const inflightMode = new Map<string, string>();
  const inflightEpoch = new Map<string, number>();
  /**
   * Invalidation epochs, bumped by `clear()`. A run only commits its verdict
   * (and writes the store) when its distro's epoch is still the one captured
   * when the request arrived — a cleared result must not be resurrected by a
   * late completion.
   */
  const epochs = new Map<string, number>();
  const epochOf = (distro: string): number => epochs.get(distro) ?? 0;
  let list: { at: number; names: string[] } | undefined;

  // Restore the last successful results before the first request. The stored
  // view is the panel's shape; the fields later releases may have added are
  // defaulted so an older store still renders instead of failing the load.
  for (const [distro, view] of Object.entries(readStored(statePath)?.distros ?? {})) {
    if (view === null || typeof view !== "object" || view.distro !== distro || typeof view.checkedAt !== "number") continue;
    verdicts.set(distro, {
      at: view.checkedAt,
      view: {
        ...view,
        full: view.full === true,
        repairs: Array.isArray(view.repairs) ? view.repairs : [],
        repairable: Array.isArray(view.repairable) ? view.repairable : [],
        ...(view.installable === true ? { installable: true } : {}),
        ...(Array.isArray(view.systemRepairable) && view.systemRepairable.length > 0 ? { systemRepairable: view.systemRepairable } : {}),
        failures: Array.isArray(view.failures) ? view.failures : [],
        warnings: Array.isArray(view.warnings) ? view.warnings : [],
        counts: view.counts ?? { ok: 0, warn: 0, fail: 0, info: 0, skipped: 0, unknown: 0 },
        sections: Array.isArray(view.sections) ? view.sections : [],
        checks: Array.isArray(view.checks) ? view.checks : [],
        notRun: typeof view.notRun === "number" ? view.notRun : 0,
        blockers: Array.isArray(view.blockers) ? view.blockers : [],
        source: view.source === "background" ? "background" : "user",
        cached: false,
      },
    });
  }

  /**
   * Mark a stored or fresh answer for transport. The view's own `checkedAt`
   * and `source` are the truth about the run; `cached` only says whether this
   * response re-ran the doctor.
   * @param view - the view to present.
   * @param cached - whether the answer came from the cache.
   * @returns the presented view.
   */
  const present = (view: DistroStatusView, cached: boolean): DistroStatusView => ({ ...view, cached });

  const installed = async (refresh: boolean): Promise<string[]> => {
    if (!refresh && list !== undefined && now() - list.at < options.cacheMs) return list.names;
    const names = await options.distros();
    list = { at: now(), names };
    return names;
  };

  /** Run one doctor for one distro; the single-flight wrapper is {@link check}. */
const run = async (
    distro: string,
    refresh: boolean,
    mode: "quick" | "full" | "repair" | "install" | "system",
    source: "user" | "background",
    epoch: number,
  ): Promise<DistroStatusView> => {
    const cached = verdicts.get(distro);
    // A background refresh is the page load's courtesy re-check of a QUICK
    // result. A full diagnosis, or a repair with its before → after
    // evidence, is the user's own doing and is never replaced by a quick
    // one: that replaced the repair button and the evidence sixty seconds
    // after the user last opened the panel. (A failed full run is not
    // protected: it has nothing to keep.)
    if (source === "background" && cached !== undefined && cached.view.verdict !== "error" && (cached.view.full === true || cached.view.repaired === true)) {
      return present(cached.view, true);
    }
    // A failure is a fact of this moment: it is kept for the list and the
    // store, but a plain GET re-runs instead of serving it as fresh.
    if (!refresh && cached !== undefined && cached.view.verdict !== "error" && now() - cached.at < options.cacheMs) return present(cached.view, true);
    const at = now();
    let view: DistroStatusView;
    try {
      // Repairs require the full scope so every changed condition is re-probed.
      // The separate full mode is read-only and never passes a fix flag.
      // One stuck probe must settle inside this run's own budget instead of
      // under the outer kill, so the report names the read that hung: the
      // probe deadline plus one flake retry and the settle delay is 2T + 2s
      // (the settle is the doctor's 2 s), kept strictly below the budget.
      // The floor holds even for a hand-built tiny budget: a non-positive
      // probe deadline would disable the doctor's own hang detection.
      // The doctor's in-distro package install has its own 600 s deadline; the
      // outer host-side kill must leave a minute of headroom so a slow dpkg is
      // never cut off mid-unpack by the wrapper.
      const runTimeout = mode === "install" ? Math.max(options.timeoutMs, 660_000) : options.timeoutMs;
      const probeTimeout = Math.ceil((Math.max(runTimeout, 3_000) - 2_000) / 2) - 1;
      // The panel's content follows the app language: the doctor renders its
      // titles/details/remedies in this locale (the model-tool path passes no
      // --locale and stays English). A cached result keeps its check-time
      // language until a re-check produces a fresh one.
      const locale = messagesLocale();
      const argv = mode === "install"
        ? ["--json", "--install-only", "--yes", "--probe-timeout", String(probeTimeout), "--distro", distro, "--locale", locale]
        : mode === "system"
          ? ["--json", "--fix", "--yes", "--probe-timeout", String(probeTimeout), "--distro", distro, "--locale", locale]
          : mode === "repair"
            ? ["--json", "--fix", "--fix-owned", "--probe-timeout", String(probeTimeout), "--distro", distro, "--locale", locale]
            : mode === "full"
              ? ["--json", "--probe-timeout", String(probeTimeout), "--distro", distro, "--locale", locale]
              : ["--json", "--quick", "--probe-timeout", String(probeTimeout), "--distro", distro, "--locale", locale];
      const raw = await options.runCli(argv, undefined, runTimeout);
      const report = JSON.parse(raw) as DoctorReportLike;
      const live = mergeTakeoverReport(mergeSessionModeSeam(mergeAutoPresetSeam(report)), options.providers?.() ?? []);
      const fixedMode = mode === "repair" || mode === "install" || mode === "system";
      view = viewOf(digestReport(live, distro), distro, at, mode !== "quick", fixedMode, source);
    } catch (error) {
      view = {
        distro,
        verdict: "error",
        full: mode !== "quick",
        repaired: false,
        repairs: [],
        repairable: [],
        checkedAt: at,
        cached: false,
        source,
        failures: [],
        warnings: [],
        counts: { ok: 0, warn: 0, fail: 0, info: 0, skipped: 0, unknown: 0 },
        sections: [],
        checks: [],
        notRun: 0,
        blockers: [],
        error: (error as Error)?.message ?? String(error),
      };
    }
    // Persist the result exactly as observed, failure included: a failed
    // background refresh must overwrite the last good result rather than
    // leave a stale success on screen. The store keeps the truth; the panel
    // shows the error and offers the retry.
    if (epochOf(distro) === epoch) {
      verdicts.set(distro, { at, view });
      writeStored(statePath, verdicts);
    }
    return present(view, false);
  };

  /**
   * Check one distro, at most once at a time per mode: requests for the same
   * distro and mode that arrive while one runs answer with that run's result.
   * A repair is its own mode and never shares a read-only run.
   *
   * @param distro - the distro to check.
   * @param refresh - whether to bypass the stored result.
   * @param mode - the doctor scope.
   * @param source - who started it.
   * @returns the view to present.
   */
  const check = (
    distro: string,
    refresh: boolean,
    mode: "quick" | "full" | "repair" | "install" | "system" = "quick",
    source: "user" | "background" = "user",
  ): Promise<DistroStatusView> => {
    const epoch = epochOf(distro);
    const running = inflight.get(distro);
    // A run started before a clear is stale for joining as well as for
    // committing: a fresh request must start a new epoch's run after it,
    // not receive the cleared run's answer.
    if (running !== undefined && inflightMode.get(distro) === mode && inflightEpoch.get(distro) === epoch) return running;
    const pending = running === undefined
      ? run(distro, refresh, mode, source, epoch)
      : running.catch(() => undefined).then(() => run(distro, refresh, mode, source, epoch));
    inflight.set(distro, pending);
    inflightMode.set(distro, mode);
    inflightEpoch.set(distro, epoch);
    // The entry leaves with the run whatever its outcome; the promise stored
    // is the one later callers join, never a derived one. A later mode's
    // queued promise has replaced the map entry, so this forget leaves it be.
    const forget = () => {
      if (inflight.get(distro) === pending) {
        inflight.delete(distro);
        inflightMode.delete(distro);
        inflightEpoch.delete(distro);
      }
    };
    void pending.then(forget, forget);
    return pending;
  };

  /**
   * Drop stored verdicts and persist the change. Clearing is deliberately
   * independent of `wsl.exe`: it is local housekeeping, and must still work
   * when the distro list or the doctor is unavailable.
   * @param distro - the distro to clear; `null` clears every stored verdict.
   * @returns the count the route reports.
   */
  const clear = (distro: string | null): ClearReply => {
    let cleared: number;
    if (distro === null) {
      const touched = new Set<string>([...epochs.keys(), ...inflight.keys(), ...verdicts.keys()]);
      cleared = verdicts.size;
      verdicts.clear();
      for (const name of touched) epochs.set(name, epochOf(name) + 1);
    } else {
      cleared = verdicts.delete(distro) ? 1 : 0;
      epochs.set(distro, epochOf(distro) + 1);
    }
    writeStored(statePath, verdicts);
    return distro === null ? { cleared } : { cleared, distro };
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "POST" && request.method !== "DELETE") {
      return json({ error: t("statusMethodNotAllowed", {}) }, 405);
    }
    // State-changing routes demand the JSON content-type the panel sends.
    // A cross-origin form POST cannot set it, so a simple-request CSRF cannot
    // trigger the repair/install/system actions or clear stored results.
    if (request.method === "POST" || request.method === "DELETE") {
      const essence = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (essence !== "application/json") {
        return json({ error: "state-changing status requests require an application/json content-type" }, 415);
      }
    }
    const url = new URL(request.url);
    const requested = url.searchParams.get("distro");
    if (request.method === "DELETE") {
      return json(clear(requested === null || requested === "" ? null : requested));
    }
    const repair = request.method === "POST";
    const action = url.searchParams.get("action") ?? "owned";
    if (repair && action !== "owned" && action !== "install" && action !== "system" && action !== "runtime-retry") {
      return json({ error: t("statusUnknownAction", { action }) }, 400);
    }
    if (repair && action === "runtime-retry") {
      // Reuses wslEnvironmentRuntime.prepare's per-distro single-flight: the
      // shared attempt runs without this HTTP caller's signal, so closing the
      // browser tab never aborts a half-downloaded 220 MB Electron archive for
      // another caller. Never lists distros or runs the doctor here.
      if (requested === null || requested.trim() === "") {
        return json({ error: t("statusRepairNeedsDistro", {}) }, 400);
      }
      let ok = false;
      let failure: string | undefined;
      if (options.retryRuntime === undefined) {
        failure = "runtime preparation service is not configured on this Host (environment-wsl-config is not mounted)";
      } else {
        try {
          const outcome = await options.retryRuntime(requested);
          if (outcome.ok === true) {
            ok = true;
          } else {
            failure = outcome.error ?? "runtime preparation failed";
          }
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
      }
      return json({
        ok,
        ...(failure !== undefined ? { error: failure } : {}),
        ...(options.remoteWorkspaces === undefined ? {} : { remoteWorkspaces: options.remoteWorkspaces() }),
      });
    }
    const refresh = url.searchParams.get("refresh") === "1";
    let names: string[];
    try {
      names = await installed(repair || refresh);
    } catch (error) {
      return json({ error: t("statusDistroListFailed", { detail: (error as Error)?.message ?? String(error) }) }, 502);
    }
    if (requested === null || requested === "") {
      if (repair) return json({ error: t("statusRepairNeedsDistro", {}) }, 400);
      const partitioned = partitionWslDistros(names);
      const userDistros = partitioned.distros;
      // The running list bounds the panel's background refresh: only a
      // distro that is already up may be re-checked without the user asking,
      // because a probe boots a stopped one. A failed read means no refresh.
      let running: string[] = [];
      try {
        running = (await options.running?.() ?? []).filter((name) => userDistros.includes(name));
      } catch {
        running = [];
      }
      const reply: DistroListReply = {
        distros: userDistros,
        ...(partitioned.internal.length > 0 ? { internalDistros: partitioned.internal } : {}),
        running,
        cached: [...verdicts.entries()]
          .filter(([distro]) => userDistros.includes(distro))
          .map(([, entry]) => present(entry.view, true)),
        ...(options.remoteWorkspaces === undefined ? {} : { remoteWorkspaces: options.remoteWorkspaces() }),
      };
      return json(reply);
    }
    if (!names.includes(requested)) return json({ error: t("statusUnknownDistro", { distro: requested }) }, 400);
    const full = !repair && url.searchParams.get("full") === "1";
    const background = !repair && !full && url.searchParams.get("background") === "1";
    const mode = repair
      ? action === "install"
        ? "install"
        : action === "system"
          ? "system"
          : "repair"
      : full
        ? "full"
        : "quick";
    return json(await check(requested, refresh || full || repair, mode, background ? "background" : "user"));
  };
}

/**
 * Resolve the row's config into handler options.
 *
 * The seams live in {@link StatusHandlerOptions} (and are exercised by the
 * handler tests). Reading them off the Context would be wrong twice over: a
 * Cordis context property accessor throws for a name that was not injected
 * ("cannot get property ... without inject"), which silently broke route
 * registration once already, and a plugin has no business inventing service
 * names.
 *
 * @param config - the schema-validated config.
 * @returns handler options.
 */
/** Read optional Host services without letting an unmounted sibling fail the status route. */
function optionalService(ctx: StatusContext, name: string): Record<string, unknown> | undefined {
  try { const value = ctx.get?.(name); return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined; } catch { return undefined; }
}

/**
 * Summarize experimental remote-workspace health without starting daemons or
 * running doctor probes. Missing optional rows are reported as false.
 * @param ctx - status row context with optional service lookup.
 * @returns health summary for the distro-list reply.
 */
export function remoteWorkspaceHealth(ctx: StatusContext): RemoteWorkspaceHealth {
  const registry = optionalService(ctx, "execHosts");
  const hosts = typeof registry?.list === "function" ? (registry.list as () => Array<{ handle?: unknown }>)().map((entry) => String(entry.handle)).filter((handle) => handle.startsWith("wsl-")) : [];
  const fs = optionalService(ctx, "fs");
  const policy = optionalService(ctx, "execHostPolicy");
  const runtimeService = optionalService(ctx, "wslEnvironmentRuntime");
  const configuredSource = typeof runtimeService?.electronSource === "string" ? runtimeService.electronSource.trim() : "";
  const toolBridge = typeof policy?.currentHost === "function"
    && typeof policy.setAllowedHosts === "function"
    && typeof policy.setCurrentHost === "function";
  return {
    hosts,
    runtime: runtimePreparationSnapshots(),
    electronSource: configuredSource.length > 0 ? configuredSource : DEFAULT_ELECTRON_DOWNLOAD_SOURCE,
    fileBridge: hosts.length > 0 && typeof fs?.listDir === "function" && typeof fs?.resolve === "function",
    toolBridge,
    workspaceChanges: workspaceChangesDiagnosticSnapshots(),
  };
}

function optionsFor(config: StatusConfig, providers?: () => readonly TakeoverSnapshot[]): StatusHandlerOptions {
  const wslPath = config.wslPath ?? "wsl.exe";
  return {
    cacheMs: config.cacheMs ?? 15_000,
    timeoutMs: config.timeoutMs ?? 90_000,
    distros: () => listDistros({ wslPath }),
    running: () => listRunningDistros({ wslPath }),
    runCli: runDoctorCli,
    ...(providers === undefined ? {} : { providers }),
  };
}

/**
 * Mount the row: register the route once the Host connection is available.
 *
 * A composition without `connection` (headless, ACP) leaves the row inert —
 * the same posture the other surface rows take.
 *
 * @param ctx - the cordis context.
 * @param config - the schema-validated config.
 */
export function apply(ctx: StatusContext, config: StatusConfig = {}): void {
  if (typeof ctx.inject !== "function") return;
  // The test seam is structural; production hands the row a cordis Context.
  installMessagesLocale(ctx as unknown as Context);
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as ConnectionFace | undefined);
    if (connection === undefined) return;
    const statusOptions = optionsFor(config, () => takeoverSnapshot(ctx));
    statusOptions.remoteWorkspaces = () => remoteWorkspaceHealth(ctx);
    statusOptions.retryRuntime = async (distro) => {
      const service = optionalService(scope, "wslEnvironmentRuntime");
      const prepare = service?.prepare;
      if (typeof prepare !== "function") {
        return { ok: false, error: "wslEnvironmentRuntime service is not available (environment-wsl-config row is not mounted)" };
      }
      try {
        await (prepare as (target: string) => Promise<unknown>).call(service, distro);
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    };
    const handler = createStatusHandler(statusOptions);
    const dispose = connection.fetch.register({
      path: STATUS_PATH,
      methods: ["GET", "POST", "DELETE"],
      requestBody: "buffered",
      fetch: handler,
    });
    scope.effect?.(() => () => { void dispose(); }, `wsl-status: ${STATUS_PATH}`);
  });
}
