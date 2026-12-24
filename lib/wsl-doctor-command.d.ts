import { type EnvironmentWatchSnapshot } from "./environment-watch.js";
import { type TakeoverSnapshot } from "./takeover-report.js";
export declare const name = "wsl-doctor-command";
/**
 * No required inject: a headless deployment has no commands registry, and a
 * required inject would fail the whole composition mount over a surface this
 * row cannot use. The registry resolves per mount through the optional
 * `ctx.get` (cordis answers undefined for an absent name; a `get` needs no
 * inject), with a plain property as the test seam — the same shape the
 * `wsl_doctor` tool uses for its optional collector.
 */
export declare const inject: string[];
/** The host commands registry slice this row consumes. */
interface CommandsRegistrySlice {
    register: (definition: WslDoctorCommandDefinition) => unknown;
}
/** The invocation face the registry hands a handler. */
interface WslDoctorCommandInvocation {
    /** The receiving agent, when the command ran against a session. */
    agent?: unknown;
    /** Everything after the command name, separator whitespace trimmed. */
    rawInput: string;
    /** The dispatcher's abort signal; cancelling stops awaiting and kills the child. */
    signal?: AbortSignal;
}
/** The command definition face this row registers. */
export interface WslDoctorCommandDefinition {
    name: string;
    description: string;
    input?: {
        hint: string;
    };
    handler: (invocation: WslDoctorCommandInvocation) => Promise<WslDoctorCommandResult>;
}
/** The settled result the adapter renders detached from model history. */
interface WslDoctorCommandResult {
    kind: "success" | "error";
    text: string;
}
/** The context slice this service consumes. */
type WslDoctorCommandContext = {
    /** The commands registry, when the deployment has a command adapter. */
    commands?: CommandsRegistrySlice;
    /** The harness's cwd service, used to name the session's distro. */
    workingDirectory?: WorkingDirectorySlice;
    /** Optional cordis-style lookup: how production resolves both without an inject. */
    get?: (name: string) => unknown;
    /**
     * Cordis's scoped injector. The real host hands the row a Cordis context,
     * whose `commands` service may activate after this row; `ctx.inject` starts
     * the registration only once it is available.
     */
    inject?: (deps: readonly string[], callback: (scope: WslDoctorCommandContext) => void) => unknown;
    /** The test seam: a provided CLI runner replaces the real subprocess. */
    doctorCli?: DoctorCliRunner;
};
/** The harness's `workingDirectory` service slice. */
interface WorkingDirectorySlice {
    /** The Session's current directory, recorded synchronously when available. */
    get?: (session: unknown) => string | null | undefined;
    /** The execution host selected by the Session's last `workspace-root/change`. */
    host?: (session: unknown) => {
        id?: unknown;
        cwd?: unknown;
    } | null | undefined;
    /** Resolve (and repair) the Session's current directory. */
    ensure?: (agent: unknown, signal?: unknown) => Promise<string>;
}
/**
 * How long a distro-scoped doctor CLI run may take. A scoped quick run takes
 * seconds and a scoped full run ~15 s, so only a stall reaches this; it sits
 * below the command dispatcher's own deadline so the run settles with a
 * message naming what happened instead of the dispatcher's opaque "operation
 * was aborted".
 */
export declare const DOCTOR_CLI_TIMEOUT_MS = 120000;
/**
 * How long an UNRESOLVED-target run may take. Without a distro the CLI's
 * effective configuration decides, and the shipped `auto` probes every
 * installed distro — minutes on a machine with several, with no progress to
 * show in the UI. Failing fast with the narrowing hint beats a card that sits
 * "executing" for the dispatcher's whole budget.
 */
export declare const DOCTOR_CLI_SWEEP_TIMEOUT_MS = 60000;
/** The CLI runner seam: argv in (node-less — the runner owns the runtime), JSON text out. */
type DoctorCliRunner = (argv: string[], signal?: AbortSignal, timeoutMs?: number) => Promise<string>;
/** The parsed `/wsl-doctor` line. */
interface ParsedDoctorInput {
    /** quick → `--quick`; full → no flag; section → `--sections <name>`. */
    mode: "quick" | "full" | "section";
    /** The section name, when `mode` is `"section"`. */
    section?: string;
    /** The explicit distro, or empty to resolve from the session's cwd. */
    distro: string;
}
/** The doctor CLI this row spawns, resolved from the built module's package root. */
export declare const DOCTOR_SCRIPT: string;
/**
 * The usage text a grammar violation settles with.
 *
 * @returns the usage block in the active catalog language.
 */
export declare function doctorUsage(): string;
/**
 * Parse the raw input after the command name. Tokens: one mode word or
 * section name, plus an optional `--distro <name>` / `--distro=<name>`; a
 * second bare token is accepted as the distro name.
 *
 * @param rawInput - everything after the command name.
 * @returns the parsed mode, optional section, and optional distro.
 * @throws when a token matches nothing — the caller settles usage text.
 */
export declare function parseDoctorInput(rawInput: string): ParsedDoctorInput;
/**
 * The default CLI runner: spawn the standalone doctor as a host subprocess.
 * `process.execPath` is the Electron binary inside the harness, so
 * `ELECTRON_RUN_AS_NODE=1` turns it into plain node for the child; under a
 * plain node runtime the variable is ignored. Exit code 1 is a *blocked
 * verdict*, which is a successful diagnosis — the JSON on stdout still parses;
 * only a spawn failure or unparseable output is an infrastructure error.
 *
 * The run is bounded by {@link DOCTOR_CLI_TIMEOUT_MS}. Without a deadline a
 * doctor that never reports keeps the command "executing" until the command
 * dispatcher aborts it, and that abort surfaces as an opaque "operation was
 * aborted" that names neither what ran nor how to narrow it.
 *
 * @param argv - flags after the script path (no node, no script — added here).
 * @param signal - the dispatcher's abort signal; abort kills the child.
 * @param timeoutMs - the deadline; tests shrink it to exercise the timeout.
 * @returns the CLI's stdout (one JSON report).
 */
export declare function runDoctorCli(argv: string[], signal?: AbortSignal, timeoutMs?: number): Promise<string>;
/**
 * Format the CLI's JSON report into the itemized text the UI renders — the
 * same digest the `wsl_doctor` tool returns, so both surfaces itemize every
 * check identically.
 *
 * @param json - the CLI's stdout, one versioned JSON report.
 * @param distro - the distro the run named, for the session-distro markers.
 * @param providers - the effective takeover providers this host process sees
 *   ({@link takeoverSnapshot}); the standalone CLI cannot observe them.
 * @returns the rendered report text.
 */
export declare function formatDoctorReport(json: string, distro: string, providers?: readonly TakeoverSnapshot[], environment?: EnvironmentWatchSnapshot): string;
/**
 * Mount the command.
 *
 * `commands` is optional in headless deployments, so it is not a required
 * `inject` on this row. On a real Cordis context the registration still waits
 * for it through `ctx.inject`: the commands row is a sibling that may activate
 * after this one, and reading `ctx.commands` without that injection throws in
 * cordis 4.2.2. The plain test seam keeps its direct `commands` object.
 *
 * @param ctx - the cordis context (the composition root, where the commands
 *   registry and the harness cwd service are reachable).
 */
export declare function apply(ctx: WslDoctorCommandContext): Promise<void>;
export {};
