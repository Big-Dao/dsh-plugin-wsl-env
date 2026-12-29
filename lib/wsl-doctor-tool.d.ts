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
export declare const name = "wsl-doctor-tool";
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
export declare const inject: string[];
/** The tool registry slice this service consumes. */
interface ToolRegistrySlice {
    register: (tool: unknown) => unknown;
}
/** The harness's `workingDirectory` service slice (cwd resolution). */
interface WorkingDirectoryToolSlice {
    /** The Session's current directory, recorded synchronously when available. */
    get?: (session: unknown) => string | null | undefined;
    /** The execution host selected by the Session's last `workspace-root/change`. */
    host?: (session: unknown) => {
        id?: unknown;
        cwd?: unknown;
    } | null | undefined;
    ensure: (agent: unknown, signal?: unknown) => Promise<string>;
}
/** The doctor report this tool digests — the doctor CLI's versioned shape. */
export interface DoctorReportLike {
    verdict?: string;
    blockers?: string[];
    distroVerdicts?: Array<{
        name: string;
        verdict: string;
        blockers: string[];
    }>;
    checks?: Array<{
        id: string;
        status: string;
        title?: string;
        detail?: string;
        remedy?: string;
        distro?: string;
    }>;
    summary?: Record<string, number>;
    /** The run's scope when the report is quick or section-filtered. */
    scope?: {
        sections: string[];
        quick: boolean;
    };
}
/** The doctor report collector: distro plus run scope in, report out. */
type DoctorCollector = (distro: string, options?: {
    quick?: boolean;
    sections?: readonly string[];
    signal?: AbortSignal;
}) => Promise<DoctorReportLike>;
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
    sections: Array<{
        section: string;
        ok: number;
        warn: number;
        fail: number;
        unknown: number;
    }>;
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
    scope?: {
        sections: string[];
        quick: boolean;
    };
    distroVerdicts: Array<{
        name: string;
        verdict: string;
        blockers: string[];
    }>;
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
export declare function sectionOf(id: string): "host" | "sandbox" | "session" | "conf" | "net" | "agent";
/** The sections in report order, matching the doctor CLI's SECTIONS list. */
export declare const SECTIONS: string[];
/**
 * Shipped tools that declare no execution-host mode upstream. While a WSL host
 * is selected, upstream refuses a call to any of them that is still registered
 * without a host, before the plugin's providers can serve it. The
 * `run-code-guard` row registers `present`, `document_render`, `lsp`,
 * `document_convert` and `document_recalculate` with `host: "independent"`;
 * a bridged registration is therefore not reported.
 * Keep this list in step with docs/EXEC-HOST-TOOLS.md.
 */
export declare const LOCAL_ONLY_TOOLS: readonly string[];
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
export declare const PLUGIN_DENIED_BOUND_TOOLS: readonly string[];
/** The execution-host selection and tool surface, read structurally. */
interface ToolSurfaceContext {
    get?: (name: string) => unknown;
    tools?: unknown;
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
export declare function execHostToolSurface(ctx: ToolSurfaceContext, agent: unknown): ExecHostToolSurface | undefined;
/**
 * Report bound tools that the plugin itself refuses on the Session's confined
 * WSL execution host, so the doctor names the runtime limitation (currently
 * `run_code`/PTC) alongside the undeclared-host tool surface.
 *
 * @param ctx - the tool's context (optional live services).
 * @param agent - the Agent whose Session selection and visible tools are read.
 * @returns the selected host and the blocked bound tool names, or undefined.
 */
export declare function execHostBlockedTools(ctx: ToolSurfaceContext, agent: unknown): ExecHostBlockedTools | undefined;
/**
 * Extract the distro user's `$HOME` directory from a `distro.identity` `ok`
 * check (`"<shell>, <home>"` emitted by `scripts/doctor/distro-checks.mjs`).
 *
 * @param report - collected doctor report.
 * @param distro - target distro name.
 * @returns normalized POSIX `$HOME`, or undefined when absent or malformed.
 */
export declare function parseDistroHomeFromReport(report: DoctorReportLike, distro: string): string | undefined;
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
export declare function execHostOuterWorkspaceWarning(ctx: ToolSurfaceContext, agent: unknown, report: DoctorReportLike, distro: string): ExecHostOuterWorkspaceWarning | undefined;
/**
 * Resolve one WSL execution-host handle to its registered distro name (preserving
 * `displayName` casing when it matches the handle suffix case-insensitively).
 * Unconfined `wsl-*` handles still resolve; non-WSL handles (e.g. `ssh-*`) and
 * custom multi-word labels return undefined.
 */
export declare function resolveWslHostDistro(ctx: ToolSurfaceContext, host: string): string | undefined;
/**
 * Resolve a Layer B remote-workspace placeholder path to its WSL distro name.
 */
export declare function resolvePlaceholderDistro(ctx: ToolSurfaceContext, cwd: string | undefined, store?: string): string | undefined;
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
export declare function selectedWslDistro(ctx: ToolSurfaceContext, agent: unknown): string | undefined;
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
export declare const CHECK_CATALOG: readonly string[];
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
export declare function digestReport(report: DoctorReportLike, sessionDistro?: string): DoctorDigest;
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
export declare function renderDigest(digest: DoctorDigest): string;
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
export declare function doctorCollector(ctx: WslDoctorToolContext): Promise<DoctorCollector>;
/**
 * Mount the tool.
 *
 * @param ctx - the cordis context (the preset realm, where the tools
 *   registry and the workingDirectory service are reachable).
 */
export declare function apply(ctx: WslDoctorToolContext): Promise<void>;
export {};
