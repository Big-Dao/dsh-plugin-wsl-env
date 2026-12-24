import type { AgentStatus } from "./agent.js";
import { sharedAgent } from "./agent-shared.js";
import { mergeAutoPresetSeam, mergeLiveResidentStatus, mergeSessionModeSeam, type DoctorReport } from "./doctor-live.js";
import { nativeBackendFailure } from "./native-agent.js";
import { sharedAgentNativeNote } from "./agent-shared.js";
import { withHostPeerVersions } from "./peer-versions.js";
import { DOCTOR_OUTPUT_LIMIT_BYTES, runDoctorProcess } from "./doctor-process.js";
import { fileURLToPath } from "node:url";
import { delimiter, dirname, join } from "node:path";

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
export function doctorNativeNote(distro: string, wslPath = "wsl.exe"): string | undefined {
  return sharedAgentNativeNote(distro, wslPath) ?? nativeBackendFailure(distro, wslPath);
}

/**
 * Prepend one directory to a PATH value with the platform's list delimiter —
 * `;` on Windows, `:` on POSIX — so a staged fake is found under either host.
 *
 * @param envPath - the directory to prepend.
 * @param current - the existing PATH value; empty keeps the overlay alone.
 * @param delim - the list delimiter; the running platform's by default.
 * @returns the overlaid PATH.
 */
export function joinPathEnv(envPath: string, current: string, delim: string = delimiter): string {
  return current.length > 0 ? `${envPath}${delim}${current}` : envPath;
}

/** The doctor script this package ships, resolved from the compiled module. */
const DOCTOR_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "doctor.mjs");

/** How long the doctor subprocess may run before the collector kills it. */
const DOCTOR_TIMEOUT_MS = 120_000;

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
export function assertDoctorDistro(distro: string): string {
  const name = distro.trim();
  if (name.length === 0 || name.length > 128 || !/^[A-Za-z0-9._-]+$/u.test(name) || name.startsWith("-")) {
    throw new Error(`invalid distro name for the doctor: ${JSON.stringify(distro)}`);
  }
  return name;
}

/** The env flag that lets the doctor's `.mjs` transport seam run (tests only). */
export const DOCTOR_SEAM_ENV = "DSH_WSL_DOCTOR_SEAM";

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
export async function doctorReport(distro: string, options?: {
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
}): Promise<DoctorReport> {
  const script = options?.doctorPath ?? DOCTOR_SCRIPT;
  const target = assertDoctorDistro(distro);
  const argv = [script, "--distro", target, "--json"];
  if (options?.quick === true) argv.push("--quick");
  if (options?.sections !== undefined && options.sections.length > 0) argv.push("--sections", [...options.sections].join(","));
  if (options?.wslPath !== undefined) argv.push("--wsl", options.wslPath);
  // A nonzero doctor exit usually means an environment check FAILED on the
  // machine being examined — that is a valid report, not a broken collection.
  // The stdout is parsed regardless; only a run that produced no versioned
  // report rejects.
  const timeoutMs = options?.timeoutMs ?? DOCTOR_TIMEOUT_MS;
  // The child inherits this process's environment either way; the overlay adds
  // the peer set this host actually resolved, which the child cannot look up
  // itself (a separate Node process has no profile interception).
  // The child runs under this runtime (`process.execPath`): inside Electron
  // that spawns a second GUI unless it is told to run as Node (the command
  // route already sets this). The `.mjs` transport seam is only armed for a
  // caller that pinned a scripted fake; production never names one.
  const seam = options?.wslPath !== undefined && options.wslPath.endsWith(".mjs");
  const env = withHostPeerVersions({
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    ...(seam ? { [DOCTOR_SEAM_ENV]: "1" } : {}),
    ...(options?.envPath === undefined ? {} : { PATH: joinPathEnv(options.envPath, process.env.PATH ?? "") }),
  });
  const run = await runDoctorProcess(argv, {
    timeoutMs,
    env,
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });
  let report: DoctorReport;
  try {
    report = JSON.parse(run.stdout) as DoctorReport;
  } catch {
    // A run that produced no report rejects, naming the transport failure
    // (spawn error, deadline, output cap, exit) and any stderr tail.
    const cause = run.spawnError?.message
      ?? (run.timedOut
        ? `timed out after ${timeoutMs}ms`
        : run.overLimit
          ? `produced more than ${DOCTOR_OUTPUT_LIMIT_BYTES} bytes`
          : `exited with code ${run.status ?? run.signal ?? "unknown"}`);
    throw new Error(`doctor run failed: ${cause}${run.stderr.length > 0 ? ` — ${run.stderr.trim().slice(-400)}` : ""}`);
  }
  // The live resident is shared by (transport, distro); ask for the same pair
  // the child is diagnosing, not the default executable.
  const status = options?.liveStatus ?? sharedAgent(distro, options?.wslPath ?? "wsl.exe").status();
  // The resident the operations run on is the one `sharedAgent` hands out —
  // one instance per distro — and the note says why it is not on the native
  // entry, when the backend asks for one and it is not.
  const nativeNote = options?.liveStatus === undefined ? doctorNativeNote(distro, options?.wslPath ?? "wsl.exe") : undefined;
  return mergeSessionModeSeam(mergeAutoPresetSeam(mergeLiveResidentStatus(report, status, nativeNote === undefined ? {} : { nativeNote })));
}
