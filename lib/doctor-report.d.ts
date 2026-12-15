import type { AgentStatus } from "./agent.js";
import { type DoctorReport } from "./doctor-live.js";
/**
 * The doctor's native note for one row: the shared resident's verdict note
 * when there is one, else why the native preparation failed — both under the
 * row's own transport, not the default executable, since the verdict and the
 * failure caches are keyed per `(wslPath, distro)` (#117). The failure lookup
 * once read the default key while the note above was already transport-keyed,
 * so a custom-`wslPath` row silently lost (or misattributed) the reason its
 * reads run on the shell entry.
 *
 * @param distro - the distro being diagnosed.
 * @param wslPath - the `wsl.exe` the row runs through.
 * @returns the note, or undefined while the native entry is fine or unasked.
 */
export declare function doctorNativeNote(distro: string, wslPath?: string): string | undefined;
/**
 * Prepend one directory to a PATH value with the platform's list delimiter —
 * `;` on Windows, `:` on POSIX — so a staged fake is found under either host.
 *
 * @param envPath - the directory to prepend.
 * @param current - the existing PATH value; empty keeps the overlay alone.
 * @param delim - the list delimiter; the running platform's by default.
 * @returns the overlaid PATH.
 */
export declare function joinPathEnv(envPath: string, current: string, delim?: string): string;
/**
 * A distro name the doctor may be pointed at. WSL names are plain tokens
 * (`[A-Za-z0-9._-]+`); a value starting with `-` is refused outright so a
 * model-supplied name can never be re-parsed as a doctor option (`--wsl`,
 * `--bundle`, `--fix`, ...) on the host. The name travels as `--distro <name>`
 * for the same reason: a positional is what the option parser reads first.
 *
 * @param distro - the raw distro argument.
 * @returns the trimmed name.
 * @throws {Error} when the name is empty or not a plain distro token.
 */
export declare function assertDoctorDistro(distro: string): string;
/** The env flag that lets the doctor's `.mjs` transport seam run (tests only). */
export declare const DOCTOR_SEAM_ENV = "DSH_WSL_DOCTOR_SEAM";
/**
 * Collect the doctor's versioned JSON report and merge the live resident's
 * own lifecycle facts when this process holds one (WSL-313).
 *
 * The doctor CLI is a separate process, so its handshake check can only probe
 * a fresh resident; a live resident's `deaths` and `lastError` are
 * host-process state with no IPC to reach them. This entry point runs from
 * the plugin's own context instead: it collects the report as a subprocess
 * (no plugin code is re-entered) and folds `sharedAgent(distro).status()` in
 * — the sanctioned merge, since a snapshot that answers for no resident
 * changes nothing. Outside the app the singleton was never started, so the
 * returned report is the fresh probe verbatim; inside it, a wedged live
 * resident's failures finally reach the report.
 *
 * @param distro - the distro the doctor examines.
 * @param options - `doctorPath` overrides the shipped script (tests);
 *   `timeoutMs` bounds the run; `signal` lets the caller cancel it;
 *   `liveStatus` overrides the in-process status snapshot (tests).
 * @returns the merged report.
 */
export declare function doctorReport(distro: string, options?: {
    doctorPath?: string;
    /** The `wsl.exe` the doctor probes with; forwarded as `--wsl <path>`. */
    wslPath?: string;
    /**
     * Run the quick profile instead of the full scan: first-command
     * prerequisites only (host/session/sandbox, no smokes, no port survey) —
     * forwarded as `--quick`.
     */
    quick?: boolean;
    /**
     * Restrict the run to these doctor sections (host, sandbox, session, conf,
     * net, agent); forwarded as `--sections <csv>`. Undefined runs everything.
     */
    sections?: readonly string[];
    /**
     * Prepended to the doctor subprocess's PATH — a caller that stages a fake
     * `wsl.exe` (tests) passes the staging directory here instead of mutating
     * `process.env`, whose visibility across spawned grandchildren is exactly
     * the ambiguity this option removes.
     */
    envPath?: string;
    /** Hard deadline for the subprocess; defaults to two minutes. */
    timeoutMs?: number;
    /** The caller's cancellation (the tool's `exec.signal`); aborts the child. */
    signal?: AbortSignal;
    liveStatus?: AgentStatus;
}): Promise<DoctorReport>;
