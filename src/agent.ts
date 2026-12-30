/**
 * Host side of the resident in-distro agent.
 *
 * One {@link WslAgent} instance owns one long-lived `wsl.exe` process per
 * distro. The lifetime rules, in order of importance:
 *
 * 1. **Correctness before speed.** Any agent failure is answered by at most
 *    one rebuild; the requests that were in flight ride it ONLY when their
 *    first execution provably changed nothing (the read-only FS ops). A
 *    command or a write that was in flight has UNKNOWN state — replaying it
 *    would run non-idempotent work twice or report a create that actually
 *    succeeded as a refusal — so it fails instead, and the caller re-reads
 *    before retrying. A failure that spends the rebuild leaves the agent
 *    `dead` with a bounded revival: the next call after a 2/4/8-second backoff
 *    gets a fresh transport and its own single rebuild — as does the
 *    transport that replaces one which ended without failing a request, an
 *    idle retirement or a close; after three deaths the
 *    state is permanent and every call rejects with a restart remedy. While
 *    dead, calls reject with {@link AgentUnavailableError} — the executor's cue
 *    to fall back to the one-shot `wsl.exe` path it shipped with, so the worst
 *    case of the agent is "today's behaviour, plus one failed round trip".
 *    The cue is exact: a request the resident provably never took rejects with
 *    the plain class, while one that was with the resident when it was lost
 *    rejects with {@link AgentRequestStateUnknownError} — still unavailable,
 *    never safe to replay for a caller whose request has effects.
 *    `lastError` is the failure not yet recovered from: an accepted handshake
 *    clears it, so a resident that came back is diagnosed by what it is now,
 *    not by the crash it survived.
 * 2. **The in-distro timeout is the real one.** The EXEC frame carries the
 *    timeout in whole seconds and the agent SIGTERMs the child itself, so a
 *    timed-out command dies where it lives instead of leaving an orphan
 *    behind a dead `wsl.exe`. The host-side watchdog is armed on the agent's
 *    `ACK` — the dequeue signal — so it measures EXECUTION, never the queue
 *    wait: a short-budget request queued behind a long one can no longer
 *    kill the shared transport for a stall that was never its own. A second,
 *    much looser ceiling starts when the frame is WRITTEN: a resident that
 *    stays alive but never dequeues the request (a wedged `wait`, a blocked
 *    pipe) otherwise stranded it, and the serial queue behind it, forever. It
 *    still catches an agent that accepted a request and then stopped answering
 *    at all.
 * 3. **Idle agents go away.** `idleMs` after the last exchange the process is
 *    killed; the next call starts a fresh one. WSL VMs are shared, but every
 *    process is a promise someone has to keep.
 *
 * The transport is injectable so the lifecycle and the fallback decision are
 * unit-testable without a distro.
 *
 * This is a TypeScript source built to `lib/agent.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/agent
 */

import { spawn } from "node:child_process";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import type { Writable } from "node:stream";
import { AgentRequestStateUnknownError, AgentUnavailableError, BASH_TIMEOUT_REASON, CwdError, SpawnError } from "./agent-errors.js";
import { prefixPrivateRunDir } from "./bwrap.js";
import { AGENT_NAME, MAX_FRAME_BYTES, PROTOCOL_VERSION, encodeExecFrame, encodeFsbFrame, encodeFsFrame, encodeKill, parseAgentLine } from "./agent-protocol.js";
import type { AckMessage, AgentErrorMessage, AgentMessage, FsErrorMessage, HelloMessage, ResultMessage } from "./agent-protocol.js";

/** One settled command result, as `exec` resolves it. */
interface ExecResult {
  /** The command's exit status. */
  exitCode: number;
  /** Captured stdout. */
  stdout: Buffer;
  /** Captured stderr. */
  stderr: Buffer;
  /** Which streams the capture cap cut. */
  truncated: { stdout: boolean, stderr: boolean };
  /**
   * Protocol 7's FS refusal token (`notfound`, `stale`, …), present only on a
   * failed FS op answered with the structured FSERR line. FS consumers map it
   * onto `FsErrorCode` directly; command results never carry one.
   */
  reason?: string;
}

/**
 * One request in flight on an agent: its frame, its settlement callbacks, and
 * the ACK-armed watchdog.
 */
interface PendingRequest {
  /** The request id, as the agent echoes it. */
  id: string;
  /** The request's numeric sequence; newer requests have a larger one. */
  seq: number;
  /** Which metric bucket this request belongs to. */
  kind: "fs" | "exec";
  /** When the request was submitted, for the queue measurement. */
  sentAt: number;
  /** When the agent ACKed it, for the execution measurement. */
  ackedAt?: number;
  /** Whether the metrics recorded this request's settle. */
  measured: boolean;
  /** The frame lines (kept so a rebuild can re-send). */
  lines: string[];
  /** Settles a RES. */
  resolve: (result: ExecResult) => void;
  /** Settles a failure. */
  reject: (error: Error) => void;
  /** The ACK-armed watchdog timer. */
  watchdog: NodeJS.Timeout | null;
  /** The caller's cancellation, when any. */
  signal: AbortSignal | null;
  /** The abort listener, for removal. */
  onAbort: (() => void) | null;
  /** Arms `watchdog`; null when the request carries no timeout. */
  armWatchdog: (() => void) | null;
  /** The caller's dequeue hook, fired once when the agent ACKs. */
  onAck: (() => void) | null;
  /** Whether the agent has ACKed this request (it is the running one). */
  started: boolean;
  /** Whether the request frame has been sent to the agent. */
  sent: boolean;
  /** The caller cancelled it; a sent entry stays until the agent answers. */
  cancelled: boolean;
  /** The caller was already settled; a late answer only cleans up. */
  settled: boolean;
  /** Whether the agent has answered (RES or ERR); a late signal is then unsafe. */
  answered: boolean;
  /** The delayed cancel signal, so it can be dropped when the request settles. */
  signalTimer: NodeJS.Timeout | null;
  /**
   * The frame-written watchdog timer: a resident that never ACKs is wedged,
   * and the ACK-armed watchdog alone would never start.
   */
  dispatchWatchdog: NodeJS.Timeout | null;
  /** Whether this request extends the resident's idle countdown. */
  touchIdle: boolean;
  /**
   * How long a request the EXECUTION LAYER stopped (its own timeout or
   * `kill()`) waits for the agent's final answer before its caller is
   * rejected; 0 rejects at once.
   */
  finalAnswerGraceMs: number;
  /** Whether the abort in progress is the execution layer's own stop; asked at abort time. */
  ownAbort: (() => boolean) | null;
  /** Whether the abort in progress is this layer's own timeout timer; falls back to reason check when omitted. */
  isTimeout: (() => boolean) | null;
  /** The bounded wait of a deferred abort, so an answer or a teardown can drop it. */
  finalTimer: NodeJS.Timeout | null;
}
/** One request the transport is asked to run. */
interface TrackRequest {
  /** The request id. */
  id: string;
  /** The metric bucket; exec when omitted. */
  kind?: "fs" | "exec";
  /** The frame lines to write. */
  lines: string[];
  /** Settles a RES. */
  resolve: (result: ExecResult) => void;
  /** Settles a failure. */
  reject: (error: Error) => void;
  /** The in-distro timeout in ms; 0 means none. */
  timeoutMs: number;
  /** The caller's cancellation. */
  signal?: AbortSignal;
  /** Fired once when the agent ACKs — the caller's own budget starts here. */
  onAck?: () => void;
  /** Whether this request extends the resident's idle countdown. */
  touchIdle?: boolean;
  /** The bounded wait for the final answer of a request the execution layer stopped. */
  finalAnswerGraceMs?: number;
  /** Whether the abort in progress is the execution layer's own stop. */
  ownAbort?: () => boolean;
  /** Whether the abort in progress is this layer's own timeout timer. */
  isTimeout?: () => boolean;
}

/** Per-kind request metrics. */
interface RequestMetrics {
  /** Requests that settled (successful, failed or cancelled). */
  requests: number;
  /** Total queue wait (submission -> ACK), ms. */
  queueMs: number;
  /** Largest single queue wait, ms. */
  queueMaxMs: number;
  /** Total execution time (ACK -> settle), ms. */
  execMs: number;
  /** Largest single execution time, ms. */
  execMaxMs: number;
  /** Settled with an error (not cancellation). */
  failed: number;
  /** Cancelled by the caller. */
  cancelled: number;
  /** Rejected before tracking: queue full, already aborted, or send failed. */
  rejected: number;
}

/** A read-only snapshot of the resident's lifecycle, for diagnostics. */
export interface AgentStatus {
  /** The distro served. */
  distro: string;
  /** Lifecycle state. */
  state: "idle" | "starting" | "ready" | "dead";
  /** The HELLO pid, when one is known and addressable. */
  pid: number | undefined;
  /** The last failure, if any. */
  lastError: string;
  /** Deaths observed; the revival budget is spent after {@link MAX_REVIVALS}. */
  deaths: number;
  /** Requests currently in flight. */
  pending: number;
}

/** The agent's cumulative request metrics. */
interface AgentMetrics {
  /** FS frames. */
  fs: RequestMetrics;
  /** EXEC frames (commands, ping). */
  exec: RequestMetrics;
  /** Peak number of pending requests. */
  inFlightMax: number;
}

/**
 * A zeroed per-kind metrics record.
 * @returns the record.
 */
function emptyRequestMetrics(): RequestMetrics {
  return { requests: 0, queueMs: 0, queueMaxMs: 0, execMs: 0, execMaxMs: 0, failed: 0, cancelled: 0, rejected: 0 };
}

/**
 * A zeroed metrics snapshot.
 * @returns the snapshot.
 */
function emptyAgentMetrics(): AgentMetrics {
  return { fs: emptyRequestMetrics(), exec: emptyRequestMetrics(), inFlightMax: 0 };
}

/** The entry an async preparation may select before the first spawn. */
export interface WslAgentPrepared {
  /** The agent entrypoint (the shell script or the native cache path). */
  scriptPath: string;
  /** The HELLO digest to verify. */
  expectedDigest?: string;
  /** Whether USR1 can reach the agent (false for the native KILL-frame path). */
  signalable?: boolean;
  /** Whether the agent handles only one request at a time. */
  serialRequests?: boolean;
  /** The process factory for this entry. */
  spawnTransport?: (options: { wslPath: string, distro: string, scriptPath: string, argvPrefix: string[], leaseMs: number }) => ChildProcess;
}

/** How long a rebuilt agent has to re-answer the handshake before giving up. */
const HANDSHAKE_TIMEOUT_MS = 15000;
/**
 * How long after `exit` a child's stdio is kept if `close` never arrives (a
 * descendant that inherited the pipe's write end). Generation exit handling
 * still runs on `exit`; this timer only guarantees the host's ends are
 * released and the post-exit drain window closes even without `close`.
 */
const EXIT_STREAM_TEARDOWN_MS = 2000;

/** Extra time the host watchdog waits past the request's own in-distro timeout. */
const WATCHDOG_GRACE_MS = 13000;
/**
 * How long a written frame may wait for the agent's dequeue `ACK`. The ACK is
 * one line the resident prints before it runs anything, so this is not an
 * execution budget; it exists to turn a resident that is alive but no longer
 * dequeuing (a wedged `wait`, a blocked stdin pipe) into a bounded failure
 * instead of an entry that holds the serial queue forever. Generous on
 * purpose: a legitimately busy foreground command is ACKed as soon as it is
 * dequeued, and only the queue wait precedes that.
 */
const DISPATCH_TIMEOUT_MS = 120_000;
/**
 * How many times a resident that reached `dead` may be revived before the
 * failure becomes permanent. Each revival gets the one permitted rebuild.
 */
const MAX_REVIVALS = 3;
/** The first revival delay; doubles per death, capped at 30 s. */
const DEFAULT_REVIVAL_BACKOFF_MS = 2000;
/**
 * How long a cancel waits before the out-of-band USR1. Long enough for the
 * agent's own timeout kill to answer, short enough that a killed command still
 * dies promptly.
 */
const CANCEL_SIGNAL_GRACE_MS = 60;

/**
 * How a frame reaches the resident's stdin (#86).
 *
 * One `write()` of a frame larger than a Windows pipe's buffer (64 KiB) costs
 * a fixed ~100 ms before the resident has the rest of it. Measured on the
 * production path — Windows host, `wsl.exe`, the native agent — a 68 KiB
 * stdin payload answered in 14 ms with the same binary spawned directly in
 * the distro and in 114 ms through `wsl.exe`, and the resident's `ACK` was
 * what came late: the frame, not the request, was slow to arrive. The piece
 * size is not the cause — the same bytes as several pieces written back to
 * back pay it too — and neither reader nor agent is: a plain line reader and
 * `cat` see 68 KiB in under 5 ms. What removes the cost is a timer turn
 * between the pieces, which lets the relay drain the pipe before more of the
 * frame arrives.
 *
 * A timer turn costs about 10 ms on a Windows host, so the schedule pays it
 * only where the measurement says it wins. A payload of 64–384 KiB takes
 * 30–98 ms pieced against 115–120 ms as one write; at 512 KiB one write is
 * faster (123 ms against 144), and at 1 MiB far more so (36 against 264).
 * So frames above one pipe buffer and up to half a mebibyte go out in pieces
 * with a turn between them, and every other frame stays the single write it
 * always was.
 */
const PIECED_WRITE_ABOVE_BYTES = 64 * 1024;
const PIECED_WRITE_UNTIL_BYTES = 512 * 1024;
const WRITE_PIECE_BYTES = 60 * 1024;

/**
 * Whether a frame goes out in pieces.
 * @param frame - the frame, terminator included.
 * @returns true for a frame in the band where piecing wins.
 */
function isPieced(frame: string): boolean {
  const bytes = Buffer.byteLength(frame);
  return bytes > PIECED_WRITE_ABOVE_BYTES && bytes <= PIECED_WRITE_UNTIL_BYTES;
}

/**
 * Put one frame on a stream: in pieces with a timer turn between them when
 * {@link isPieced} says so, otherwise as one write.
 * @param stdin - the resident's stdin.
 * @param frame - the frame, terminator included.
 */
async function writeFrame(stdin: Writable, frame: string): Promise<void> {
  if (!isPieced(frame)) {
    stdin.write(frame);
    return;
  }
  const buffer = Buffer.from(frame);
  for (let offset = 0; offset < buffer.length; offset += WRITE_PIECE_BYTES) {
    // The timer turn: the relay drains what is in the pipe before more arrives.
    if (offset > 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const piece = buffer.subarray(offset, Math.min(buffer.length, offset + WRITE_PIECE_BYTES));
    // Each piece is awaited: one that fits the pipe answers at once, and a
    // slow relay holds the next piece back instead of piling bytes up here.
    await new Promise<void>((resolve, reject) => {
      stdin.write(piece, (error) => (error == null ? resolve() : reject(error)));
    });
  }
}

/**
 * The frames waiting for one resident's stdin.
 */
interface PendingWrites {
  /** The stream they are for; a rebuilt resident gets a fresh record, and the old one drains into its own dead pipe. */
  readonly stdin: Writable;
  /** In the order they were queued. */
  readonly frames: string[];
  /** Whether a {@link drainWrites} loop is running for this record. */
  draining: boolean;
}

/**
 * Write the queued frames one at a time, so the pieces of one never interleave
 * with the next. A dead pipe empties the queue: the stream's error listener
 * has already absorbed the event, and nothing after a failed piece is worth
 * sending.
 * @param {PendingWrites} writes - the record to drain.
 */
async function drainWrites(writes: PendingWrites): Promise<void> {
  try {
    for (let frame = writes.frames.shift(); frame !== undefined; frame = writes.frames.shift()) await writeFrame(writes.stdin, frame);
  } catch {
    writes.frames.length = 0;
  } finally {
    writes.draining = false;
  }
}

/**
 * How many requests one resident may hold in flight before refusing more. The
 * agent is serial, so a large queue only delays every entry; the cap keeps a
 * burst from growing the pending map (and the retained frame lines) without
 * bound.
 */
const MAX_PENDING_REQUESTS = 64;

/** How far past its host's idle shutdown the agent's own lease runs. The
 * lease fires only when the host is gone in every way that matters (a wedged
 * relay that never delivers EOF); the host's close() normally wins the race. */
const LEASE_GRACE_MS = 120000;

/** The Windows essentials `wsl.exe` itself needs to start and report cleanly. */
const WINDOWS_ESSENTIALS = /^(systemroot|systemdrive|windir|path|pathext|comspec|os|computername)$/i;

/** The managed facts prefix whose names (and only theirs) may be forwarded. */
const MANAGED_ENV_PREFIX = "DSH_";

/**
 * The Windows environment the transport starts from, pinned.
 *
 * Spawned bare, `wsl.exe` would inherit this process's whole environment — and
 * the `WSLENV` variable riding along decides which of those names are
 * FORWARDED into the distro, where every model command inherits them. Dev
 * machines routinely route secrets that way (`WSLENV=GITHUB_TOKEN/u` is the
 * documented example), so the resident's env is built from scratch instead:
 * the Windows essentials `wsl.exe` itself needs, the managed `DSH_*` facts,
 * and a `WSLENV` that names only those managed entries — preserving their
 * original forwarding flags. Nothing else on the Windows side can reach a
 * model command.
 *
 * Deliberately NOT here: the executor's `forwardEnv` names. The resident
 * process's own environment carries none of them, on either path; what a
 * command sees of them travels per command instead. The one-shot path lists
 * them in a `WSLENV` built per call (`spawnSpec`), and the resident path
 * hands them to the agent in each command's frame, read from the host
 * process environment (`executeViaAgent` in `lib/wsl-shell.js`).
 *
 * @param parent - this process's environment.
 * @returns the pinned environment for `wsl.exe`.
 */
export function pinnedWindowsEnv(parent: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (WINDOWS_ESSENTIALS.test(name) || name.startsWith(MANAGED_ENV_PREFIX)) env[name] = value;
  }
  env.WSLENV = String(parent.WSLENV ?? "")
    .split(":")
    .filter((entry) => entry.startsWith(MANAGED_ENV_PREFIX))
    .join(":");
  // wsl.exe writes its own diagnostics as UTF-16LE without this, and a UTF-16
  // message read as UTF-8 is mojibake — including the `WSL_E_*` codes. Same
  // pin the one-shot path applies to every spawn.
  env.WSL_UTF8 = "1";
  return env;
}

/**
 * The spawn environment for one resident, with the client lease folded in.
 * The pinned environment forwards only the managed `DSH_` namespace, and it
 * forwards exactly the names the parent `WSLENV` lists — so the lease rides
 * both: the value on the variable, the name on `WSLENV`. A non-positive
 * lease leaves the environment as the pin built it (the script treats an
 * unset variable as no lease).
 *
 * @param env - the pinned environment.
 * @param leaseMs - the agent's client lease in ms; 0 disables.
 * @returns the environment to spawn with.
 */
export function agentLeaseEnv(env: Record<string, string>, leaseMs: number): Record<string, string> {
  if (!(leaseMs > 0)) return env;
  return {
    ...env,
    DSH_AGENT_LEASE_MS: String(leaseMs),
    WSLENV: [env.WSLENV, "DSH_AGENT_LEASE_MS"].filter(Boolean).join(":"),
  };
}

/**
 * Name the resident's private run directory for the script when its profile
 * mounts one (`lib/bwrap.js`): the path rides `DSH_AGENT_RUN_DIR` the same
 * way the lease rides `DSH_AGENT_LEASE_MS` — value on the variable, name on
 * `WSLENV`. Without a private directory (the plain resident) the script
 * picks one itself and the environment is the pin's.
 *
 * @param env - the pinned environment.
 * @param argvPrefix - the transport's confinement prefix, possibly empty.
 * @returns the environment to spawn with.
 */
export function agentRunDirEnv(env: Record<string, string>, argvPrefix: readonly string[]): Record<string, string> {
  const runDir = prefixPrivateRunDir(argvPrefix);
  if (runDir === undefined) return env;
  return {
    ...env,
    DSH_AGENT_RUN_DIR: runDir,
    WSLENV: [env.WSLENV, "DSH_AGENT_RUN_DIR"].filter(Boolean).join(":"),
  };
}

/**
 * The default transport: `wsl.exe -d <distro> --exec [prefix] sh <script>`.
 *
 * @param options - the spawn spec.
 * @returns the spawned process.
 */
function spawnDefault({ wslPath, distro, scriptPath, argvPrefix = [], leaseMs = 0 }: {
  /** The `wsl.exe` path. */
  wslPath: string,
  /** The distro name. */
  distro: string,
  /** The agent script as a Linux path inside the distro. */
  scriptPath: string,
  /**
   * Arguments between `--exec` and the `sh script` pair (the confinement
   * wrapper when confined).
   */
  argvPrefix?: string[],
  /** The agent's client lease in ms; 0 disables. */
  leaseMs?: number,
}): ChildProcess {
  return spawn(wslPath, ["-d", distro, "--exec", ...argvPrefix, "sh", scriptPath], {
    env: agentRunDirEnv(agentLeaseEnv(pinnedWindowsEnv(process.env), leaseMs), argvPrefix),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
}

/** The resident agent for one distro. */
export class WslAgent {
  /** The distro this agent serves. */
  declare distro: string;
  /** The agent script as a Linux path inside the distro (see {@link spawnDefault}). */
  declare scriptPath: string;
  /** The instance's own entrypoint, restored when a prepared entry declines. */
  declare defaultScriptPath: string;
  /** The instance's own HELLO digest, restored with {@link defaultScriptPath}. */
  declare defaultExpectedDigest: string | undefined;
  /** The instance's own process factory, restored with {@link defaultScriptPath}. */
  declare defaultConfiguredSpawn: ((options: { wslPath: string, distro: string, scriptPath: string, argvPrefix: string[], leaseMs: number }) => ChildProcess) | undefined;
  /** The instance's own USR1 capability, restored with {@link defaultScriptPath}. */
  declare defaultSignalable: boolean;
  /** The instance's own concurrency mode, restored with {@link defaultScriptPath}. */
  declare defaultSerialRequests: boolean;
  /** The `wsl.exe` path. */
  declare wslPath: string;
  /** Arguments between `wsl.exe --exec` and the `sh script` pair. */
  declare argvPrefix: string[];
  /** Idle shutdown delay; 0 disables. */
  declare idleMs: number;
  /** The sha256 of the agent script as this package shipped it. */
  declare expectedDigest: string | undefined;
  /**
   * Hard ceiling on one stdout protocol line; a longer line is a broken or
   * hostile agent, not data to hold — readline used to accumulate it all.
   */
  declare frameCapBytes: number;
  /** The injectable process factory, when the caller supplied one. */
  declare configuredSpawn: ((options: { wslPath: string, distro: string, scriptPath: string, argvPrefix: string[], leaseMs: number }) => ChildProcess) | undefined;
  /** The explicit lease, when the caller supplied one (independent of idleMs). */
  declare configuredLease: number | undefined;
  /** The injectable signal sender, when the caller supplied one. */
  declare configuredSignal: ((options: { wslPath: string, distro: string, pid: number, signal: NodeJS.Signals }) => void) | undefined;
  /** The agent shell's PID from its HELLO, when a second wsl.exe can address it. */
  declare agentPid: number | undefined;
  /**
   * Whether a second `wsl.exe` can deliver `USR1` to the agent's HELLO pid.
   * True for the plain agent; false for a resident inside a PID namespace. A
   * session runtime has a prefix (scope + mounts) but no PID namespace, so it
   * opts in explicitly.
   */
  declare signalable: boolean;
  /** Whether requests must wait on the host until the previous answer. */
  declare serialRequests: boolean;
  /** The maximum requests allowed in flight on this resident. */
  declare maxPending: number;
  /** How long a written frame may await the agent's ACK. */
  declare dispatchTimeoutMs: number;
  /** The live resident process, when any. */
  declare process: ChildProcess | null;
  /** The lifecycle state. */
  declare state: "idle" | "starting" | "ready" | "dead";
  /** The protocol version the resident announced in HELLO (0 before one). */
  declare protocolVersion: number;
  /** The capabilities the resident advertised in HELLO (`conc`, `batch`). */
  declare caps: Set<string>;
  /** The in-flight start, shared by concurrent callers. */
  declare startPromise: Promise<void> | null;
  /** The in-flight start's settler, so close() can fail a start it interrupts. */
  declare startSettler: ((error?: unknown) => void) | null;
  /** Children whose `exit` was already observed, so close() never awaits a past exit. */
  private exitedChildren: WeakSet<ChildProcess>;
  /**
   * Set while a close() is settling the in-flight start: the outcome below is
   * the operator's, not the transport's, and must not read as a start verdict.
   */
  declare settledByClose: boolean;
  /**
   * Incremented when close() retires the transport. An async preparation that
   * finishes after that must not spawn into a closed agent.
   */
  declare startGeneration: number;
  /** The next request id. */
  declare nextRequestId: number;
  /** The requests in flight, keyed by their current id. */
  declare pending: Map<string, PendingRequest>;
  /** The newest request the agent has ACKed; a cancel older than this is stale. */
  declare lastAckedSeq: number;
  /** Whether the one permitted rebuild has been spent. */
  declare rebuildUsed: boolean;
  /** Deaths observed; each one past the first consumes the revival budget. */
  declare deaths: number;
  /** When the next revival may start, epoch ms; 0 when not waiting. */
  declare deadUntil: number;
  /** The first revival delay; tests shorten it. */
  declare revivalBackoffMs: number;
  /** The idle-shutdown timer. */
  declare idleTimer: NodeJS.Timeout | null;
  /** Whether the resident retired via its own idle timer and has not restarted yet. */
  declare idleRetired: boolean;
  /**
   * When the resident last exchanged a frame with this host, in epoch ms; the
   * construction time before the first one. A resident with no idle shutdown
   * of its own (a session runtime) is still measured by it, so an owner can
   * tell "quiet" from "abandoned".
   */
  declare lastActivityAt: number;
  /** The frames waiting for the current resident's stdin; see {@link writeLines}. */
  private writes: PendingWrites | undefined;
  /** The last failure, for `unavailableReason` and log messages. */
  declare lastError: string;
  /** Cumulative request metrics; see {@link metrics}. */
  declare requestMetrics: AgentMetrics;
  /** The optional async preparation hook. */
  declare prepare: (() => Promise<WslAgentPrepared | undefined>) | undefined;
  /** The optional start-outcome hook; see the constructor's `onStart`. */
  declare onStart: ((outcome: { ok: boolean, native: boolean }) => void) | undefined;

  /**
   * @param config - the agent configuration.
   */
  constructor(config: {
    /** The distro this agent serves. */
    distro: string,
    /**
     * The agent script as a Linux path inside the distro (see
     * {@link spawnDefault}).
     */
    scriptPath: string,
    /** The `wsl.exe` path. */
    wslPath?: string,
    /** Idle shutdown delay; 0 disables. */
    idleMs?: number,
    /**
     * The client lease in ms, independent of `idleMs`. A session runtime holds
     * the agent for the session's lifetime (no idle close) but still wants the
     * lease's last-resort self-termination; a positive value here overrides the
     * idle-derived lease.
     */
    leaseMs?: number,
    /**
     * The sha256 of the agent script as this package shipped it; a HELLO whose
     * digest differs is refused the same way a version mismatch is (the script
     * is read in place, so a stale or half-synced runtime copy is the failure
     * this catches).
     */
    expectedDigest?: string,
    /**
     * Arguments inserted between `wsl.exe --exec` and the `sh script` pair —
     * the confinement wrapper (`bwrap … --`) a confined agent runs its whole
     * lifetime under, so every filesystem op it performs is kernel-enforced.
     * Empty for the plain agent.
     */
    argvPrefix?: string[],
    /**
     * Whether a second `wsl.exe` can signal the agent's pid. Defaults to
     * "true when the argv prefix is empty": the plain agent shares the distro's
     * PID namespace, a confined resident does not, and a session runtime has a
     * prefix but no PID namespace and must opt in.
     */
    signalable?: boolean,
    /** Whether the agent handles only one request at a time; defaults to shell behavior. */
    serialRequests?: boolean,
    /** Hard ceiling in bytes on one stdout protocol line; defaults to {@link MAX_FRAME_BYTES}. */
    frameCapBytes?: number,
    /**
     * How long a written frame may await the agent's ACK before the transport
     * is killed. Defaults to {@link DISPATCH_TIMEOUT_MS}; tests shorten it.
     */
    dispatchTimeoutMs?: number,
    /** Injectable process factory for tests. */
    spawnTransport?: (options: { wslPath: string, distro: string, scriptPath: string, argvPrefix: string[], leaseMs: number }) => ChildProcess,
    /**
     * Injectable out-of-band signal delivery for tests. The real path spawns a
     * second `wsl.exe` to send USR1 to the agent's PID.
     */
    signalTransport?: (options: { wslPath: string, distro: string, pid: number, signal: NodeJS.Signals }) => void,
    /**
     * Maximum requests in flight on one resident; a submission past it is
     * refused instead of growing the request map without bound.
     */
    maxPending?: number,
    /** Optional async preparation selecting the entry before the first spawn. */
    prepare?: () => Promise<WslAgentPrepared | undefined>,
    /** The first revival delay in ms; doubles per death. Tests shorten it. */
    revivalBackoffMs?: number,
    /**
     * Told how each start ended and which entry it used. `native` is true
     * when the entry came from the async preparation (the native binary) and
     * false for the instance's default entry (the shell script). A start that
     * ends in a handshake failure or timeout is `ok: false`; a resident that
     * dies after its handshake is not a start, and is not reported here.
     */
    onStart?: (outcome: { ok: boolean, native: boolean }) => void,
  }) {
    this.distro = config.distro;
    this.scriptPath = config.scriptPath;
    this.wslPath = config.wslPath ?? "wsl.exe";
    this.argvPrefix = config.argvPrefix ?? [];
    this.signalable = config.signalable ?? this.argvPrefix.length === 0;
    this.serialRequests = config.serialRequests ?? true;
    this.idleMs = config.idleMs ?? 600000;
    this.expectedDigest = config.expectedDigest;
    this.frameCapBytes = config.frameCapBytes ?? MAX_FRAME_BYTES;
    this.configuredSpawn = config.spawnTransport;
    // A prepared entry is a per-start choice. These are the instance's own
    // entry, restored whenever a preparation declines, so a failed native entry
    // can still fall back to the shell script the constructor named.
    this.defaultScriptPath = this.scriptPath;
    this.defaultExpectedDigest = this.expectedDigest;
    this.defaultConfiguredSpawn = this.configuredSpawn;
    this.defaultSignalable = this.signalable;
    this.defaultSerialRequests = this.serialRequests;
    this.configuredSignal = config.signalTransport;
    this.configuredLease = config.leaseMs;
    this.maxPending = config.maxPending ?? MAX_PENDING_REQUESTS;
    this.dispatchTimeoutMs = config.dispatchTimeoutMs ?? DISPATCH_TIMEOUT_MS;
    this.agentPid = undefined;
    this.process = null;
    this.state = "idle";
    this.startPromise = null;
    this.startSettler = null;
    this.exitedChildren = new WeakSet();
    this.settledByClose = false;
    this.startGeneration = 0;
    this.nextRequestId = 0;
    this.pending = new Map();
    this.lastAckedSeq = 0;
    this.rebuildUsed = false;
    this.deaths = 0;
    this.deadUntil = 0;
    this.revivalBackoffMs = config.revivalBackoffMs ?? DEFAULT_REVIVAL_BACKOFF_MS;
    this.idleTimer = null;
    this.idleRetired = false;
    this.lastActivityAt = Date.now();
    this.lastError = "";
    this.protocolVersion = 0;
    this.caps = new Set();
    this.requestMetrics = emptyAgentMetrics();
    this.prepare = config.prepare;
    this.onStart = config.onStart;
  }

  /**
   * Whether the agent is permanently out — the executor's fallback cue.
   *
   * @returns true once the rebuild budget is spent.
   */
  get unavailable(): boolean {
    return this.state === "dead";
  }

  /** Human-readable reason for the last transition to `dead`, for logging. */
  get unavailableReason(): string {
    return this.lastError;
  }

  /**
   * Whether the resident shut itself down after its idle timeout and has not
   * been woken since. Background pollers check this so they do not respawn a
   * resident that just retired for lack of foreground work.
   */
  get retiredIdle(): boolean {
    return this.idleRetired;
  }

  /**
   * Enter the dead state and schedule the next bounded revival attempt.
   *
   * The delay doubles per death (2 s, 4 s, 8 s, … capped at 30 s). After
   * {@link MAX_REVIVALS} deaths the state stays permanent and the refusal
   * carries the restart remedy.
   */
  markDead(): void {
    this.deaths += 1;
    this.state = "dead";
    const delay = Math.min(this.revivalBackoffMs * 2 ** Math.max(0, this.deaths - 1), 30_000);
    this.deadUntil = this.deaths > MAX_REVIVALS ? 0 : Date.now() + delay;
    if (this.deaths > MAX_REVIVALS) {
      this.lastError = `${this.lastError}; permanently out after ${this.deaths} deaths — restart the DSH app`;
    } else {
      this.lastError = `${this.lastError}; reviving in ${Math.round(delay / 1000)}s (attempt ${this.deaths}/${MAX_REVIVALS})`;
    }
  }

  /**
   * A read-only lifecycle snapshot for diagnostics. Includes the live pid, the
   * last failure and the remaining revival budget; it never starts or stops
   * anything.
   *
   * @returns the status snapshot.
   */
  status(): AgentStatus {
    return {
      distro: this.distro,
      state: this.state,
      pid: this.agentPid,
      lastError: this.lastError,
      deaths: this.deaths,
      pending: this.pending.size,
    };
  }

  /**
   * Start the process and wait for the handshake. Re-entrant: concurrent
   * callers share the one start.
   *
   * @returns resolved once the state is `ready`.
   */
  start(): Promise<void> {
    if (this.state === "dead") {
      if (this.deaths > MAX_REVIVALS) {
        return Promise.reject(new AgentUnavailableError(
          `agent is permanently out after ${this.deaths} deaths (${this.lastError}); restart the DSH app, and run pnpm run doctor --fix-owned to purge a physical agent cache if a stale binary is suspected`,
        ));
      }
      const wait = this.deadUntil - Date.now();
      if (wait > 0) {
        return Promise.reject(new AgentUnavailableError(
          `agent is down (${this.lastError}); reviving in ${Math.ceil(wait / 1000)}s, attempt ${this.deaths}/${MAX_REVIVALS}`,
        ));
      }
      // Bounded revival: the next call gets a fresh transport and its own
      // single rebuild. Frames from the dead generation were settled in
      // handleProcessExit; nothing is replayed here.
      this.state = "idle";
      this.rebuildUsed = false;
      this.deadUntil = 0;
    }
    if (this.state === "ready") return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    const generation = this.startGeneration;
    const prepared = this.prepare?.();
    if (prepared === undefined) {
      this.resetDefaultEntry();
      return this.trackStart(this.beginStart(false));
    }
    const started = prepared.then((entry) => {
      if (generation !== this.startGeneration) {
        throw new AgentUnavailableError("the agent was closed during start");
      }
      if (entry === undefined) {
        // The preparation declined (a demoted native entry, a backend switched
        // to "shell", or a failed copy): put the constructor's own entry back
        // before spawning it. Leaving the previous native path/transport in
        // place made the "fallback" spawn native again and kept the shell
        // entry unreachable for the process lifetime.
        this.resetDefaultEntry();
        return this.beginStart(false);
      }
      this.applyPrepared(entry);
      return this.beginStart(true);
    });
    return this.trackStart(started);
  }

  /**
   * Publish one start for concurrent callers and make a failure retryable.
   * The handshake's own settler clears the field on its settlement; the paths
   * that reject before it — a failed preparation, a synchronous spawn throw —
   * must not leave a rejected promise cached for the process lifetime.
   *
   * @param started - the start to publish.
   * @returns the same promise, for the caller.
   */
  private trackStart(started: Promise<void>): Promise<void> {
    this.startPromise = started;
    void started.catch(() => {
      if (this.startPromise !== started) return;
      this.startPromise = null;
      if (this.state === "starting") this.state = "idle";
    });
    return started;
  }

  /**
   * Apply an async preparation entry to this agent before the first spawn.
   *
   * @param entry - the selected entry.
   */
  private applyPrepared(entry: WslAgentPrepared): void {
    this.resetDefaultEntry();
    this.scriptPath = entry.scriptPath;
    // An explicitly absent digest is meaningful: the prepared entry opts out
    // of the check rather than inheriting the constructor's shell digest.
    this.expectedDigest = entry.expectedDigest;
    if (entry.signalable !== undefined) this.signalable = entry.signalable;
    if (entry.serialRequests !== undefined) this.serialRequests = entry.serialRequests;
    if (entry.spawnTransport !== undefined) this.configuredSpawn = entry.spawnTransport;
  }

  /**
   * Restore the entrypoint, digest, transport and capability flags the
   * constructor named. A prepared entry owns those fields only for its own
   * start; a later shell start must not inherit a native binary's transport or
   * its `serialRequests: false` / `signalable: false` shape.
   */
  private resetDefaultEntry(): void {
    this.scriptPath = this.defaultScriptPath;
    this.expectedDigest = this.defaultExpectedDigest;
    this.configuredSpawn = this.defaultConfiguredSpawn;
    this.signalable = this.defaultSignalable;
    this.serialRequests = this.defaultSerialRequests;
  }

  /**
   * Spawn the process and run the handshake.
   *
   * @param native - whether this start runs the prepared entry rather than
   *   the instance's default one.
   * @returns resolved once the state is `ready`.
   */
  private beginStart(native: boolean): Promise<void> {
    this.state = "starting";
    this.idleRetired = false;
    this.settledByClose = false;
    this.agentPid = undefined;
    this.protocolVersion = 0;
    this.caps = new Set();
    return new Promise((resolve, reject) => {
      // stdio is all-pipe (the spawn options above), so every standard stream
      // exists; the broad ChildProcess type models them as nullable.
      const child = (this.process = (this.configuredSpawn ?? spawnDefault)({
        wslPath: this.wslPath,
        distro: this.distro,
        scriptPath: this.scriptPath,
        argvPrefix: this.argvPrefix,
        leaseMs: this.configuredLease ?? (this.idleMs > 0 ? this.idleMs + LEASE_GRACE_MS : 0),
      })) as ChildProcessWithoutNullStreams;
      // One generation, one owner: every closure below belongs to THIS child.
      // A stale child's exit must not settle a newer start, null a newer
      // transport, or answer a newer request.
      const current = () => this.process === child;
      const handshakeTimer = setTimeout(() => {
        if (!current()) return;
        this.lastError = `agent handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms`;
        child.kill();
      }, HANDSHAKE_TIMEOUT_MS);
      let settled = false;
      const settleStart = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        this.startSettler = null;
        this.startPromise = null;
        if (error) {
          // A rebuilt transport that fails to come up is marked dead — with
          // the backoff and the death budget — by `relayOverRebuild`'s own
          // failure handler; this branch only records the state.
          this.state = this.rebuildUsed ? "dead" : "idle";
          if (this.rebuildUsed) this.lastError = this.lastError || String(error);
          // A close-settled start is the operator's outcome, not a verdict:
          // reporting it read as a native failure and demoted a healthy
          // binary once the shell entry next started on the same pair. The
          // verdict stays wherever it was; the rejection below still wakes
          // the caller.
          if (!this.settledByClose) this.onStart?.({ ok: false, native });
          reject(error instanceof AgentUnavailableError ? error : new AgentUnavailableError(String(error)));
        } else {
          this.state = "ready";
          this.rearmIdleTimer();
          this.onStart?.({ ok: true, native });
          this.dispatchQueued();
          resolve();
        }
      };
      this.startSettler = settleStart;
      this.wireAgentProcess(child, current, settleStart, handshakeTimer);
    });
  }

  /**
   * The transport's failure and exit wiring, in the order the spawn attaches
   * it: a spawn error, the stdin EPIPE guard, the handshake stderr tail, the
   * exit handler, the stdout reader, then the diagnostic stderr reader.
   *
   * @param child - the freshly spawned transport.
   * @param current - whether this child is still the current generation.
   * @param settleStart - the handshake settler.
   * @param handshakeTimer - the handshake watchdog.
   */
  private wireAgentProcess(child: ChildProcessWithoutNullStreams, current: () => boolean, settleStart: (error?: unknown) => void, handshakeTimer: NodeJS.Timeout): void {
    // The resident's own stderr is the only diagnostic a handshake failure
    // carries (bwrap's refusal names the missing bind source, a libc
    // mismatch names itself); surface a bounded tail on the lastError
    // instead of leaving the caller a bare exit code. The tail is bounded
    // and the listener detaches at settle: left attached, it accumulates
    // every stderr byte for the resident's whole lifetime.
    let hsErr = "";
    let handshakeSettled = false;
    /** Unsettled entries removed at exit, still reachable by frames draining before close. */
    const lateEntries = new Map<string, PendingRequest>();
    let streamsReleased = false;
    let exitSeen = false;
    let streamFallback: NodeJS.Timeout | null = null;
    const handshakeStderr = (chunk: Buffer | string): void => {
      hsErr = (hsErr + String(chunk)).slice(-4000);
    };
    const settle = (error?: unknown): void => {
      if (handshakeSettled) return;
      handshakeSettled = true;
      child.stderr?.off("data", handshakeStderr);
      settleStart(error);
    };
    this.startSettler = settle;
    const releaseStreams = (): void => {
      if (streamsReleased) return;
      streamsReleased = true;
      if (streamFallback !== null) {
        clearTimeout(streamFallback);
        streamFallback = null;
      }
      lateEntries.clear();
      this.teardownStreams(child);
    };
    child.on("error", (error) => {
      if (!current()) return;
      this.lastError = String(error);
      settle(error);
    });
    // The write side can hit EPIPE after the child exits — a failed
    // handshake followed by close(), or a scope stop. The failure is already
    // reflected in the state/pending requests; an unhandled stream error
    // would crash the host process instead.
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", handshakeStderr);
    child.on("exit", (code, signalName) => {
      this.exitedChildren.add(child);
      if (exitSeen) return;
      exitSeen = true;
      if (!current()) {
        // A stale child's exit: release its pipes, but never touch the
        // generation that replaced it.
        releaseStreams();
        return;
      }
      if (this.state === "starting") {
        this.lastError = `agent exited during handshake (code=${code} signal=${signalName ?? "none"})${hsErr ? ` stderr=${hsErr.trim().slice(-400)}` : ""}`;
        settle(new Error(this.lastError));
      }
      this.handleProcessExit(child, code, signalName, lateEntries);
      // Destroy streams on 'close', NOT on 'exit': bytes already in the OS
      // pipe can still arrive as stdout/stderr 'data' after 'exit'. The timer
      // only releases the host ends if a leaked pipe keeps 'close' from ever
      // arriving (watchdog SIGKILL with surviving descendants, exit-only fakes).
      streamFallback = setTimeout(() => {
        releaseStreams();
      }, EXIT_STREAM_TEARDOWN_MS);
      streamFallback.unref();
    });
    child.once("close", () => {
      releaseStreams();
    });
    this.readAgentOutput(child, current, settle, handshakeTimer, lateEntries);
    child.stderr?.on("data", (chunk) => {
      if (!current()) return;
      // Diagnostics only; `wsl.exe` and the shell chatter here on failure.
      this.lastError = String(chunk).trim().slice(0, 2000) || this.lastError;
    });
  }

  /**
   * The stdout line splitter: a list of the chunks of the line still
   * arriving, instead of readline, which accumulates an over-long line whole
   * before anyone can object — exactly the unbounded-capture hole. Protocol
   * lines are ASCII by construction (ids, numbers, base64), so chunk-boundary
   * decoding is not a concern.
   *
   * The chunks are searched, never a joined string. One growing string made
   * this quadratic — every chunk copied the whole frame so far and scanned
   * it again for the newline — and since this runs on the host's event loop,
   * a 16 MiB read frame arriving in 64 KiB chunks held that loop for about
   * 2.6 seconds. Now a chunk is searched once, and a line is joined once,
   * when its newline has arrived.
   *
   * @param child - the transport to read.
   * @param current - whether this child is still the current generation.
   * @param settleStart - the handshake settler.
   * @param handshakeTimer - the handshake watchdog.
   * @param lateEntries - unsettled entries still answerable by this child's draining stdout.
   */
  private readAgentOutput(child: ChildProcessWithoutNullStreams, current: () => boolean, settleStart: (error?: unknown) => void, handshakeTimer: NodeJS.Timeout, lateEntries: Map<string, PendingRequest>): void {
    /** The chunks of the line still arriving, in arrival order. */
    let chunks: Buffer[] = [];
    /** How many bytes {@link chunks} hold. */
    let held = 0;
    /**
     * A line over the protocol cap poisoned this stream. The offending line's
     * tail may still be delivered in later chunks (possibly containing
     * newlines), so every byte from that child is discarded instead of being
     * reparsed as fresh frames. The child is killed; its exit settles callers.
     */
    let poisoned = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (poisoned) return;
      if (!current() && !this.exitedChildren.has(child)) return;
      let rest = chunk;
      for (;;) {
        if (poisoned) return;
        const newline = rest.indexOf(0x0a);
        if (newline === -1) {
          if (held + rest.length > this.frameCapBytes) {
            this.lastError = `agent frame of ${held + rest.length} bytes exceeded the ${this.frameCapBytes}-byte protocol cap`;
            poisoned = true;
            chunks = [];
            held = 0;
            child.kill();
          } else if (rest.length > 0) {
            chunks.push(rest);
            held += rest.length;
          }
          return;
        }
        const head = rest.subarray(0, newline);
        const line = chunks.length === 0 ? head : Buffer.concat([...chunks, head], held + head.length);
        chunks = [];
        held = 0;
        rest = rest.subarray(newline + 1);
        if (line.length > this.frameCapBytes) {
          this.lastError = `agent frame of ${line.length} bytes exceeded the ${this.frameCapBytes}-byte protocol cap`;
          poisoned = true;
          child.kill();
          return;
        }
        // An earlier line in this chunk may have failed the handshake or
        // closed the transport; later lines then go to the post-exit drain
        // path rather than acting on the replacement generation.
        if (!current() && !this.exitedChildren.has(child)) return;
        this.handleLine(child, line.toString("utf8"), settleStart, handshakeTimer, lateEntries);
      }
    });
  }
  /**
   * One stdout line from the agent. The first must be a matching HELLO.
   *
   * @param child - the transport that produced the line.
   * @param line - one protocol line, terminator stripped.
   * @param settleStart - the handshake settler.
   * @param handshakeTimer - the handshake watchdog.
   * @param lateEntries - unsettled entries still answerable by this child's draining stdout.
   */
  private handleLine(child: ChildProcessWithoutNullStreams, line: string, settleStart: (error?: unknown) => void, handshakeTimer: NodeJS.Timeout, lateEntries: Map<string, PendingRequest>): void {
    const message = parseAgentLine(line) as AgentMessage;
    if (this.process !== child) {
      // A trailing frame from an exited child's pipe: it can only settle a
      // request of ITS generation that is still unanswered (and not already
      // re-sent under a new id on the rebuild). It never drives the new
      // generation's handshake, queue or watchdogs.
      if (message.type !== "result" && message.type !== "fsError" && message.type !== "agentError") return;
      const entry = lateEntries.get(message.id);
      if (entry === undefined || entry.settled || entry.id !== message.id) return;
      lateEntries.delete(message.id);
      entry.answered = true;
      this.clearPending(entry);
      entry.settled = true;
      if (message.type === "result") {
        entry.resolve({ exitCode: message.exitCode, stdout: message.stdout, stderr: message.stderr, truncated: message.truncated });
      } else if (message.type === "fsError") {
        entry.resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(message.message), truncated: { stdout: false, stderr: false }, reason: message.reason });
      } else {
        this.rejectAgentError(entry, message);
      }
      return;
    }
    if (this.state === "starting") {
      if (message.type === "hello") {
        this.acceptHandshake(child, message, settleStart, handshakeTimer);
        return;
      }
      // Before HELLO the resident sends nothing except, on a startup failure,
      // ERR (wsl-agent.sh's `ERR||startup|...` right before exit). Fail the
      // handshake on ERR with its reason, and on any unexpected line as a
      // protocol violation, instead of dropping the line until the timeout.
      const reason = message.type === "agentError"
        ? `agent startup error (${message.reason || "protocol"}${message.id ? ` ${message.id}` : ""}): ${message.message}`
        : `agent handshake protocol violation: expected HELLO, got ${JSON.stringify(line.slice(0, 120))}`;
      this.lastError = reason;
      settleStart(new Error(reason));
      child.kill();
      return;
    }
    if (message.type === "hello") {
      // A HELLO after the handshake is a protocol violation, never a
      // re-initialization: close the transport and let its exit/close path
      // settle the generation without resetting version, caps or pid.
      this.lastError = "agent handshake protocol violation: unexpected HELLO after handshake";
      child.kill();
      return;
    }
    if (this.state !== "ready") return;
    switch (message.type) {
      case "ack":
        this.acceptAck(message);
        return;
      case "result":
        this.settleResult(message);
        return;
      case "fsError":
        this.settleFsError(message);
        return;
      case "agentError":
        this.settleAgentError(message);
        return;
      default:
        // Garbage after the handshake is logged and dropped: a late RES for an
        // abandoned request is expected noise, not a broken pipe.
        return;
    }
  }

  /**
   * The agent named itself. A refusal settles BEFORE killing: the exit event
   * must not overwrite the real reason with the generic handshake message (the
   * fake transports emit exit synchronously inside kill(); a real wsl.exe races
   * it).
   *
   * @param child - the transport being handshaken.
   * @param message - the agent's HELLO.
   * @param settleStart - the handshake settler.
   * @param handshakeTimer - the handshake watchdog.
   */
  private acceptHandshake(child: ChildProcessWithoutNullStreams, message: HelloMessage, settleStart: (error?: unknown) => void, handshakeTimer: NodeJS.Timeout): void {
    const refusal = this.handshakeRefusal(message);
    if (refusal !== undefined) {
      this.lastError = refusal;
      settleStart(new Error(refusal));
      child.kill();
      return;
    }
    clearTimeout(handshakeTimer);
    this.agentPid = message.pid;
    this.protocolVersion = message.version;
    this.caps = new Set(message.caps ?? []);
    // The resident is up, so whatever failed last is over. Kept, the old
    // failure warned in every later diagnosis until the app restarted.
    this.lastError = "";
    settleStart();
  }

  /**
   * Why this HELLO is refused, or undefined when it is accepted: the name and
   * version window first, then the digest of the script the distro actually
   * read.
   *
   * @param message - the agent's HELLO.
   * @returns the refusal reason, or undefined when the handshake is accepted.
   */
  private handshakeRefusal(message: HelloMessage): string | undefined {
    if (!Number.isSafeInteger(message.version) || message.name !== AGENT_NAME || message.version !== PROTOCOL_VERSION) {
      return `agent handshake mismatch: got ${message.name}@${message.version}, want ${AGENT_NAME}@${PROTOCOL_VERSION}`;
    }
    if (this.expectedDigest !== undefined && message.digest !== this.expectedDigest) {
      // The script is read in place from the distro-visible path — in the
      // deployed layout a /mnt/c mirror — so a digest that differs from the
      // copy this package shipped means the runtime copy is stale, half-synced,
      // or edited. Fail closed with the fix in the message.
      return `agent digest mismatch: the file the distro read at ${this.scriptPath} hashes to ${message.digest || "(nothing)"}, but this package shipped ${this.expectedDigest} — resync the runtime copy (npm run sync:windows) or reinstall the plugin`;
    }
    return undefined;
  }

  /**
   * The agent dequeued this request: start its own budget clock NOW. Armed
   * here instead of at submission, a queued request can no longer time out on
   * a queue it never chose to join — and its watchdog can never kill the
   * shared transport for a stall that was never its own. A request cancelled
   * while it was queued is killed only now, when it is the one running.
   *
   * @param message - the agent's ACK.
   */
  private acceptAck(message: AckMessage): void {
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    pending.started = true;
    this.lastAckedSeq = pending.seq;
    this.releaseDispatchWatchdog(pending);
    this.recordAck(pending);
    if (pending.cancelled) {
      // The caller already cancelled this queued request. The ACK means the
      // agent is only now running it, so kill it out of band — but do not arm
      // the execution watchdog or fire the caller's onAck budget hook for a
      // request that is already settled and rejected.
      this.clearPending(pending);
      this.armCancelSignal(pending);
      return;
    }
    pending.armWatchdog?.();
    pending.onAck?.();
  }

  /**
   * Take the entry an answer settles, running the bookkeeping every answer
   * shares: mark it answered, release its timers, drop it from the map, and
   * move the queue on. An answer for an entry the caller already gave up on is
   * noise: it cleans up and settles nothing.
   *
   * @param id - the request id the answer names.
   * @returns the entry to settle, or undefined when there is nothing to settle.
   */
  private takeAnswered(id: string): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (pending === undefined) return undefined; // answered after its caller gave up — noise
    pending.answered = true;
    this.clearPending(pending);
    this.pending.delete(id);
    if (pending.touchIdle) this.rearmIdleTimer();
    else this.reconcileIdleTimer();
    this.dispatchQueued();
    return pending.settled ? undefined : pending;
  }

  /**
   * Settle a normal answer. A cancelled request keeps its entry only until this
   * answer arrives.
   *
   * @param message - the agent's RES.
   */
  private settleResult(message: ResultMessage): void {
    const pending = this.takeAnswered(message.id);
    if (pending === undefined) return;
    pending.settled = true;
    pending.resolve({ exitCode: message.exitCode, stdout: message.stdout, stderr: message.stderr, truncated: message.truncated });
  }

  /**
   * Protocol 7's structured FS refusal: settle the pending FS request with the
   * reason preserved, so the adapter maps the code directly instead of sniffing
   * a synthesized stderr line.
   *
   * @param message - the agent's FSERR.
   */
  private settleFsError(message: FsErrorMessage): void {
    const pending = this.takeAnswered(message.id);
    if (pending === undefined) return;
    pending.settled = true;
    pending.resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(message.message), truncated: { stdout: false, stderr: false }, reason: message.reason });
  }

  /**
   * A refused request. A cwd rejection is the command's own failure, not the
   * agent's — it becomes a CwdError so the execution layer can report it
   * exactly like the one-shot path's relay text. A `spawn` rejection is the
   * same class of failure on the native agent (it cannot distinguish a missing
   * workdir), so it gets its own class and the executor retries it one-shot.
   *
   * @param message - the agent's ERR.
   */
  private settleAgentError(message: AgentErrorMessage): void {
    const pending = this.takeAnswered(message.id);
    if (pending === undefined) return;
    pending.settled = true;
    this.rejectAgentError(pending, message);
  }

  /**
   * Reject an already-taken entry with the refusal an ERR line names.
   *
   * @param pending - the entry to reject.
   * @param message - the agent's ERR.
   */
  private rejectAgentError(pending: PendingRequest, message: AgentErrorMessage): void {
    if (message.reason === "cwd") {
      pending.reject(new CwdError(message.message));
    } else if (message.reason === "spawn") {
      pending.reject(new SpawnError(message.message));
    } else {
      pending.reject(new AgentUnavailableError(`agent rejected request ${message.id} (${message.reason}): ${message.message}`));
    }
  }
  /**
   * The process died. Requests in flight ride exactly one rebuild; a second
   * death is permanent.
   *
   * @param child - the process that exited.
   * @param code - the exit code, null when killed by a signal.
   * @param signalName - the killing signal, null on a normal exit.
   * @param lateEntries - receives this child's unsettled entries for frames draining before close.
   */
  private handleProcessExit(child: ChildProcessWithoutNullStreams, code: number | null, signalName: NodeJS.Signals | null, lateEntries: Map<string, PendingRequest>): void {
    // The exit handler has already proved this child is the current generation;
    // clearing this.process here also makes teardown idempotent per child.
    if (this.process !== child) return;
    this.process = null;
    this.agentPid = undefined;
    if (this.pending.size === 0) {
      // Nothing was in flight, so no request was failed: this transport's end
      // (an idle retirement, a clean shutdown) is not a failure, and the next
      // transport starts with its own single rebuild. Left set, a rebuild
      // spent hours earlier made every later transport's FIRST crash a
      // "second" one — dead at once, and one death closer to permanent.
      this.rebuildUsed = false;
      if (this.state !== "dead") this.state = "idle";
      return;
    }
    if (this.rebuildUsed) {
      this.lastError = `agent exited again (code=${code} signal=${signalName ?? "none"})`;
      this.markDead();
      this.rejectAllPending(this.lastError);
      return;
    }
    this.rebuildUsed = true;
    this.lastError = `agent exited unexpectedly (code=${code} signal=${signalName ?? "none"}); rebuilding once`;
    this.state = "idle";
    this.startPromise = null;
    const carrying = [...this.pending.values()];
    this.pending.clear();
    for (const pending of carrying) lateEntries.set(pending.id, pending);
    this.relayOverRebuild(this.partitionForRebuild(carrying));
  }

  /**
   * Sort the requests a dead transport left behind into the three fates the
   * one rebuild allows. Only provably read-only FS requests ride it: whatever
   * their first execution did, it changed nothing. A command or a write that
   * was in flight has UNKNOWN state — replaying it would run non-idempotent
   * work a second time, or report a guarded create that actually succeeded as a
   * refusal — so it fails with that fact instead. An aborted or unsent entry
   * was already answered, or never ran, and settles locally.
   *
   * @param carrying - the entries taken off the map before the rebuild.
   * @returns the entries that ride the rebuild.
   */
  private partitionForRebuild(carrying: PendingRequest[]): PendingRequest[] {
    const relayable: PendingRequest[] = [];
    for (const pending of carrying) {
      if (pending.signal?.aborted) {
        // Usually already rejected to its caller by the abort listener; do not
        // resurrect it on the rebuilt agent. The exception is a request whose
        // execution-layer timeout/kill is waiting out the final-answer grace:
        // that abort deferred rejection to the grace timer, so dropping the
        // entry without settling would leave its caller waiting forever.
        this.clearPending(pending);
        if (pending.settled) continue;
        pending.settled = true;
        pending.reject(this.refusalFor(pending, "the agent exited while the stopped request's final answer was pending"));
        continue;
      }
      if (!pending.sent) {
        this.clearPending(pending);
        if (pending.settled) continue;
        pending.settled = true;
        pending.reject(this.refusalFor(pending, "the agent exited before the request was dispatched"));
      } else if (isReplayableFrame(pending.lines)) {
        if (pending.watchdog) {
          clearTimeout(pending.watchdog);
          pending.watchdog = null;
        }
        // The rebuilt agent gets a fresh ACK window too; a timer bound to the
        // dead transport must not survive the relay.
        this.releaseDispatchWatchdog(pending);
        relayable.push(pending);
      } else {
        this.clearPending(pending);
        if (pending.settled) continue;
        pending.settled = true;
        pending.reject(this.refusalFor(pending, "the agent exited while the request was in flight"));
      }
    }
    return relayable;
  }

  /**
   * Start the rebuild and hand it the replayable requests under fresh ids.
   * A stale watchdog must not survive the rebuild: its closure kills
   * `this.process`, which is by then the NEW transport.
   *
   * @param relayable - the requests `partitionForRebuild` cleared to replay.
   */
  private relayOverRebuild(relayable: PendingRequest[]): void {
    const generation = this.startGeneration;
    this.start()
      .then(() => {
        if (generation !== this.startGeneration || this.state !== "ready") {
          for (const pending of relayable) {
            this.clearPending(pending);
            if (pending.settled) continue;
            pending.settled = true;
            pending.reject(this.refusalFor(pending, "the agent was closed or replaced before the relayed request could be re-sent"));
          }
          return;
        }
        for (const pending of relayable) {
          if (pending.settled || pending.signal?.aborted) continue;
          const id = `r${this.nextRequestId++}`;
          pending.id = id;
          pending.seq = Number(id.slice(1));
          pending.lines = relabelFrame(pending.lines, id);
          pending.sent = false;
          pending.started = false;
          this.pending.set(id, pending);
          // The rebuilt transport can itself be gone by now; a frame that
          // cannot be written must fail its caller, not strand the entry.
          if (!this.serialRequests && !this.sendPending(pending)) {
            this.clearPending(pending);
            this.pending.delete(id);
            if (pending.settled) continue;
            pending.settled = true;
            pending.reject(this.refusalFor(pending, "the agent exited before the request could be re-sent"));
          }
        }
        this.dispatchQueued();
      })
      .catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const pending of relayable) {
          this.clearPending(pending);
          if (pending.settled) continue;
          pending.settled = true;
          pending.reject(failure);
        }
        // close() bumps startGeneration and resets the agent to idle itself.
        // A stale rebuild failing after that close must not mark the idle (or
        // newly restarted) agent dead.
        if (generation !== this.startGeneration) return;
        this.markDead();
      });
  }

  /**
   * Fail every entry still on the map: the second death is permanent.
   *
   * @param message - the reason, already stored as `lastError`.
   */
  private rejectAllPending(message: string): void {
    for (const pending of this.pending.values()) {
      this.clearPending(pending);
      if (pending.settled) continue;
      pending.settled = true;
      pending.reject(this.refusalFor(pending, message));
    }
    this.pending.clear();
  }

  /**
   * The refusal an abandoned entry rejects with. An entry whose frame reached
   * the resident may have run, and its refusal says so — that is what keeps a
   * caller with a non-idempotent request from replaying it. An entry that was
   * never written provably never ran, which is the plain out-of-service cue
   * such a caller may act on.
   *
   * @param pending - the abandoned entry.
   * @param reason - what happened to the resident.
   * @returns the refusal.
   */
  private refusalFor(pending: PendingRequest, reason: string): AgentUnavailableError {
    return pending.sent
      ? new AgentRequestStateUnknownError(`${reason}; request ${pending.id} was in flight and its state is unknown — inspect the distro before retrying`)
      : new AgentUnavailableError(`${reason}; request ${pending.id} was never sent, so it never ran`);
  }
  /**
   * Register one request's pending entry and write its frame: the shared
   * request machinery (abort, submission, the ACK-armed watchdog). The
   * watchdog is deliberately NOT armed here — it starts at the agent's
   * dequeue `ACK`, so time spent queued behind an earlier request never
   * spends this request's budget and never kills the shared transport for a
   * stall that was not its own.
   *
   * @param request - the request to register.
   */
  private track(request: TrackRequest): void {
    const { id, kind = "exec", signal } = request;
    if (this.state !== "ready") {
      // Strict ready gate: no request frame is written to a child that has
      // not completed HELLO verification (or is being rebuilt/closed).
      this.noteRejected(kind);
      request.reject(new AgentUnavailableError(`the agent is not ready (state=${this.state}); request ${id} never ran`));
      return;
    }
    if (this.pending.size >= this.maxPending) {
      this.noteRejected(kind);
      request.reject(new AgentUnavailableError(`the resident agent has ${this.pending.size} requests in flight (max ${this.maxPending}); retry when the queue drains`));
      return;
    }
    const pending = this.newPendingRequest(request, kind);
    this.pending.set(id, pending);
    this.requestMetrics.inFlightMax = Math.max(this.requestMetrics.inFlightMax, this.pending.size);
    if (signal) {
      if (signal.aborted) {
        this.pending.delete(id);
        this.noteRejected(kind);
        request.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        return;
      }
      this.attachCancellation(pending, signal);
    }
    // A frame that cannot be WRITTEN must fail its caller now. Silently
    // dropping it used to strand the request: nothing would ever answer, the
    // watchdog (armed on an ACK that will not come) had no process to kill,
    // and with no timeout the caller waited forever.
    if (this.serialRequests) {
      this.dispatchQueued();
    } else if (!this.sendPending(pending)) {
      this.clearPending(pending);
      this.pending.delete(pending.id);
      this.noteRejected(kind);
      request.reject(new AgentUnavailableError("the agent exited before the request could be sent; it never ran"));
      return;
    }
    if (pending.touchIdle) this.rearmIdleTimer();
  }

  /**
   * Build one pending entry: the caller's settle wrappers (which record the
   * metric once) and, when the request carries a budget, the stuck-request
   * watchdog armed by the agent's ACK.
   *
   * @param request - the request being tracked.
   * @param kind - the metric bucket, with the caller's default resolved.
   * @returns the entry, not yet registered.
   */
  private newPendingRequest({ id, lines, resolve, reject, timeoutMs, signal, onAck, touchIdle = true, finalAnswerGraceMs = 0, ownAbort, isTimeout }: TrackRequest, kind: "fs" | "exec"): PendingRequest {
    const pending: PendingRequest = {
      id,
      seq: Number(id.slice(1)),
      kind,
      sentAt: performance.now(),
      measured: false,
      lines,
      resolve: (result) => {
        this.recordSettle(pending, undefined);
        resolve(result);
      },
      reject: (error) => {
        this.recordSettle(pending, error);
        reject(error);
      },
      watchdog: null,
      signal: signal ?? null,
      onAbort: null,
      started: false,
      sent: false,
      cancelled: false,
      settled: false,
      answered: false,
      signalTimer: null,
      dispatchWatchdog: null,
      touchIdle,
      finalAnswerGraceMs,
      ownAbort: ownAbort ?? null,
      isTimeout: isTimeout ?? null,
      finalTimer: null,
      onAck: onAck ?? null,
      armWatchdog:
        timeoutMs > 0
          ? () => {
              if (pending.watchdog) return;
              // Bind the watchdog to the generation it was armed on: a rebuild
              // must not let a stale timer kill the new transport.
              const child = this.process;
              if (!child) return;
              // The in-distro timeout does the killing; this only catches an
              // agent that accepted the request and then stopped answering
              // even to its own timer.
              pending.watchdog = setTimeout(() => {
                if (this.process !== child) return;
                this.lastError = `agent did not answer request ${pending.id} within ${timeoutMs + WATCHDOG_GRACE_MS}ms of its dispatch`;
                child.kill();
              }, timeoutMs + WATCHDOG_GRACE_MS);
            }
          : null,
    };
    return pending;
  }

  /**
   * Wire the caller's abort. An unsent request dies immediately; a sent one
   * writes the KILL frame and, when the request is running, arms the signal
   * that interrupts the command where it lives.
   *
   * @param pending - the tracked request.
   * @param signal - the caller's cancellation.
   */
  private attachCancellation(pending: PendingRequest, signal: AbortSignal): void {
    pending.onAbort = () => {
      pending.cancelled = true;
      if (!pending.sent) {
        this.pending.delete(pending.id);
        this.clearPending(pending);
        pending.settled = true;
        pending.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
        if (pending.touchIdle) this.rearmIdleTimer();
        else this.reconcileIdleTimer();
        return;
      }
      // The frame is the fallback for an agent that cannot be signalled (a
      // confined resident, a build without the USR1 trap); the signal is what
      // interrupts the command the agent is blocked on right now.
      this.writeLines([encodeKill(pending.id)], pending.touchIdle);
      if (pending.settled) return;
      // A host timeout is excluded: the distro-side watcher already kills
      // that command, and a USR1 delivered after it settled would hit the
      // request that took its place (observed as an exit-138 "completed").
      const reason = pending.signal?.reason instanceof Error ? pending.signal.reason : new Error("aborted");
      const timedOut = pending.isTimeout !== null ? pending.isTimeout() : reason.message === BASH_TIMEOUT_REASON;
      // A request the EXECUTION LAYER stopped — its own timeout, its
      // `kill()` — has output worth keeping, and the agent's final answer
      // carries it: by then the command is dead and its whole capture rode
      // the same RES. So the caller is not rejected yet; the entry waits,
      // bounded by the grace, for that answer and resolves with it, exactly
      // as the one-shot path settles a terminated command with what it
      // printed first. The caller's own cancellation stays a rejection now:
      // nothing was stopped on the caller's behalf, and upstream keeps
      // cancellation as a rejection too.
      if (pending.started && pending.finalAnswerGraceMs > 0 && pending.ownAbort?.() === true) {
        if (!timedOut) this.armCancelSignal(pending);
        pending.finalTimer = setTimeout(() => {
          pending.finalTimer = null;
          this.rejectAborted(pending, reason);
        }, pending.finalAnswerGraceMs);
        return;
      }
      this.rejectAborted(pending, reason);
      // Arm AFTER the clear: `rejectAborted` releases the per-request timers,
      // and the signal is the one timer that must outlive this rejection.
      if (pending.started && !timedOut) this.armCancelSignal(pending);
    };
    signal.addEventListener("abort", pending.onAbort, { once: true });
  }

  /**
   * Settle a sent request its caller cancelled: rejected now, its entry kept
   * until the agent answers — a request cancelled while it was QUEUED is
   * killed when its ACK arrives, and its late RES only cleans the map.
   *
   * @param pending - the cancelled request.
   * @param error - the cancellation to reject with.
   */
  private rejectAborted(pending: PendingRequest, error: Error): void {
    if (pending.settled) return;
    pending.settled = true;
    this.clearPending(pending);
    pending.reject(error);
  }
  /**
   * Send a tracked request, recording dispatch before synchronous responses.
   * A written frame starts the dispatch watchdog: the ACK that arms the
   * execution budget is not guaranteed to arrive at all.
   *
   * @param pending - the request to send.
   * @returns whether the frame was written.
   */
  private sendPending(pending: PendingRequest): boolean {
    if (this.state !== "ready") return false;
    pending.sent = true;
    if (!this.writeLines(pending.lines, pending.touchIdle)) {
      pending.sent = false;
      return false;
    }
    this.armDispatchWatchdog(pending);
    return true;
  }

  /**
   * Arm the frame-written watchdog: a resident that stays alive without
   * dequeuing the request is a wedged transport, not a slow command.
   *
   * @param pending - the sent request.
   */
  private armDispatchWatchdog(pending: PendingRequest): void {
    if (pending.dispatchWatchdog) return;
    const child = this.process;
    if (!child) return;
    pending.dispatchWatchdog = setTimeout(() => {
      // Bind the timer to the generation it was armed on, exactly as the
      // ACK-armed watchdog does.
      if (this.process !== child) return;
      this.lastError = `agent did not acknowledge request ${pending.id} within ${this.dispatchTimeoutMs}ms of its dispatch`;
      child.kill();
    }, this.dispatchTimeoutMs);
    // The transport's child process (and its pipes) already keeps the loop
    // alive while there is something to time out; an idle host that has let
    // every other handle go must not be held open by this diagnostic timer.
    pending.dispatchWatchdog.unref?.();
  }

  /**
   * Release the frame-written watchdog once the ACK proves the resident
   * dequeued the request.
   *
   * @param pending - the acknowledged request.
   */
  private releaseDispatchWatchdog(pending: PendingRequest): void {
    if (!pending.dispatchWatchdog) return;
    clearTimeout(pending.dispatchWatchdog);
    pending.dispatchWatchdog = null;
  }

  /** Dispatch the next shell request only after the preceding answer. */
  private dispatchQueued(): void {
    if (!this.serialRequests || this.state !== "ready" || [...this.pending.values()].some((pending) => pending.sent)) return;
    const pending = this.pending.values().next().value;
    if (pending === undefined) return;
    if (this.sendPending(pending)) return;
    this.clearPending(pending);
    this.pending.delete(pending.id);
    if (!pending.settled) {
      pending.settled = true;
      pending.measured = true;
      this.noteRejected(pending.kind);
      pending.reject(new AgentUnavailableError("the agent exited before the request could be sent; it never ran"));
    }
    this.dispatchQueued();
  }

  /**
   * Run one command inside the distro through the agent.
   *
   * @param request - the execution request.
   * @returns the settled result.
   * @throws {AgentUnavailableError} when the agent is out for this process.
   */
  async exec({ cwd, argv, timeoutMs = 0, maxOutputBytes = 0, env, stdin, signal, onAck, touchIdle = true, finalAnswerGraceMs, ownAbort, isTimeout }: {
    /** Linux path to run in. */
    cwd: string,
    /** The argv, already bwrap-wrapped when the caller confines. */
    argv: string[],
    /**
     * In-distro timeout, whole seconds upward, measured from the agent's
     * dequeue ACK; `<= 0` or omitted means none. Queue time ahead of the
     * dispatch is never counted.
     */
    timeoutMs?: number,
    /**
     * Extra environment for this request only. Both agents deliver the value
     * to the child byte-for-byte, trailing newlines included: the shell agent
     * reads each stored value with a sentinel so command substitution cannot
     * strip the tail, as it used to (#176 item 1).
     */
    env?: Record<string, string>,
    /**
     * Per-stream capture ceiling the agent enforces (carried on the EXEC
     * frame); the RES line reports which streams were cut. 0 (the default)
     * keeps the unbounded capture.
     */
    maxOutputBytes?: number,
    /**
     * The child's entire stdin, delivered before its first read; the child
     * sees EOF at the payload's end. Omitted or empty keeps an empty stdin
     * and immediate EOF. Note the shell agent
     * decodes the payload through command substitution, which strips
     * trailing newlines AND NUL bytes (dash/bash cannot hold a NUL in a
     * variable); the native agent delivers the bytes verbatim.
     */
    stdin?: Uint8Array,
    /** Cancels the request, sending KILL if it was already dispatched. */
    signal?: AbortSignal,
    /** Fired once when the agent ACKs — the caller's own budget starts here. */
    onAck?: () => void,
    /** Whether this request extends the resident's idle timer (default true). */
    touchIdle?: boolean,
    /**
     * When positive, a request stopped by the EXECUTION LAYER (see
     * `ownAbort`) is not rejected at the abort: it waits up to this long for
     * the agent's final answer and resolves with the output that answer
     * carries. Omitted keeps the immediate rejection.
     */
    finalAnswerGraceMs?: number,
    /**
     * Asked at abort time whether THIS layer is the one stopping the request
     * (its own timeout or `kill()`). Without a true answer the abort is the
     * caller's cancellation and rejects at once, whatever the grace says.
     */
    ownAbort?: () => boolean,
    /**
     * Asked at abort time whether the stop came from this layer's own timeout
     * timer rather than a caller abort that happens to carry `BASH_TIMEOUT`.
     */
    isTimeout?: () => boolean,
  }): Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer, truncated: { stdout: boolean, stderr: boolean } }> {
    const assignments = Object.entries(env ?? {}).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes("\0")) {
        throw new Error(`invalid environment variable: ${key}`);
      }
      return `${key}=${value}`;
    });
    if (assignments.length > 0 && argv.length === 0) throw new Error("cannot execute an empty command");
    await this.start();
    const id = `r${this.nextRequestId++}`;
    // An `=` in argv[0] is a `VAR=value cmd` word that only a shell parses;
    // the wrapper makes the agent run it as one. It used to be computed here
    // and then dropped whenever `env` was empty, so the bare word went out as
    // a program name and failed with ENOENT (#176 item 4).
    const commandArgv = argv[0]?.includes("=") ? ["/bin/sh", "-c", "exec \"$@\"", "env", ...argv] : argv;
    const requestArgv = assignments.length > 0 ? ["env", "--", ...assignments, ...commandArgv] : commandArgv;
    const lines = encodeExecFrame({ id, cwd, argv: requestArgv, timeoutMs, maxOutputBytes, stdin });
    return new Promise((resolve, reject) => {
      this.track({ id, kind: "exec", lines, resolve, reject, timeoutMs, signal, onAck, touchIdle, finalAnswerGraceMs, ownAbort, isTimeout });
    });
  }

  /**
   * Run one filesystem-substrate op inside the distro through the agent.
   * Responses reuse the EXEC `ACK`/`RES` lines, so cancellation and the
   * watchdog are exactly the command path's. The rebuild relay differs by op:
   * a read-only op rides a rebuild, a `write` in flight fails with an
   * unknown-state error instead of being replayed.
   *
   * @param request - the filesystem request.
   * @returns the settled result.
   * @throws {AgentUnavailableError} when the agent is out for this process.
   */
  async fs({ op, args, timeoutMs = 0, signal }: {
    /**
     * Op name (`stat`, `lstat`, `list`, `realpath`, `read`, `write`),
     * dispatched by `agent/wsl-agent.sh`.
     */
    op: string,
    /** Op arguments; each rides one base64 line. */
    args: string[],
    /**
     * In-distro timeout, whole seconds upward, measured from the agent's
     * dequeue ACK; `<= 0` or omitted means none.
     */
    timeoutMs?: number,
    /** Cancels the request, sending KILL if it was already dispatched. */
    signal?: AbortSignal,
  }): Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer, reason?: string }> {
    await this.start();
    const id = `r${this.nextRequestId++}`;
    const lines = encodeFsFrame({ id, op, args, timeoutMs });
    return new Promise((resolve, reject) => {
      this.track({ id, kind: "fs", lines, resolve, reject, timeoutMs, signal });
    });
  }

  /**
   * Run one batched FS frame (protocol 7): the ordered ops execute in one
   * worker and the resolution is ONE result whose stdout is the per-op
   * record stream (`OK <i>|<b64>` / `BAD <i>|<reason>|<b64>`). The host sends
   * this only to a resident that advertised `batch`; `DistroFs` gates it.
   *
   * @param request - the batch request.
   * @returns the settled batch result.
   */
  async fsb({ ops, timeoutMs = 0, signal }: {
    /** The ordered ops, each `{ op, args }` in the FS vocabulary. */
    ops: Array<{ op: string, args: string[] }>,
    /** In-distro timeout from the dequeue ACK; `<= 0` means none. */
    timeoutMs?: number,
    /** Cancels the request, sending KILL if it was already dispatched. */
    signal?: AbortSignal,
  }): Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer, reason?: string }> {
    await this.start();
    const id = `r${this.nextRequestId++}`;
    const lines = encodeFsbFrame({ id, ops, timeoutMs });
    return new Promise((resolve, reject) => {
      this.track({ id, kind: "fs", lines, resolve, reject, timeoutMs, signal });
    });
  }

  /**
   * Liveness probe, also used to warm the agent up.
   *
   * @param signal - cancels the wait.
   * @returns resolved on PONG.
   */
  async ping(signal?: AbortSignal): Promise<void> {
    await this.start();
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
    return new Promise((resolve, reject) => {
      const id = `r${this.nextRequestId++}`;
      const lines = encodeExecFrame({ id, cwd: "/", argv: ["true"], timeoutMs: 0 });
      this.track({ id, kind: "exec", lines, resolve: () => resolve(), reject, timeoutMs: HANDSHAKE_TIMEOUT_MS, signal });
    });
  }

  /**
   * The cumulative request metrics: queue wait (submission -> ACK) and execution
   * time (ACK -> settle) per request kind, plus the peak in-flight count.
   *
   * @returns a snapshot the caller can keep.
   */
  metrics(): AgentMetrics {
    return {
      fs: { ...this.requestMetrics.fs },
      exec: { ...this.requestMetrics.exec },
      inFlightMax: this.requestMetrics.inFlightMax,
    };
  }

  /** Reset the cumulative metrics (diagnostics/probes). */
  resetMetrics(): void {
    this.requestMetrics = emptyAgentMetrics();
  }

  /**
   * The metric bucket for a request kind.
   * @param kind - fs or exec.
   * @returns the bucket.
   */
  private kindMetrics(kind: "fs" | "exec"): RequestMetrics {
    return kind === "fs" ? this.requestMetrics.fs : this.requestMetrics.exec;
  }

  /**
   * Record a request that never entered the pending map.
   * @param kind - the bucket.
   */
  private noteRejected(kind: "fs" | "exec"): void {
    this.kindMetrics(kind).rejected += 1;
  }

  /**
   * Record the dequeue ACK: the request's queue wait.
   * @param pending - the request.
   */
  private recordAck(pending: PendingRequest): void {
    if (pending.ackedAt !== undefined) return;
    const now = performance.now();
    pending.ackedAt = now;
    const stats = this.kindMetrics(pending.kind);
    const wait = now - pending.sentAt;
    stats.queueMs += wait;
    stats.queueMaxMs = Math.max(stats.queueMaxMs, wait);
  }

  /**
   * Record a settle: the requests count, the execution time (or the queue wait
   * for a request that never ACKed), and the outcome.
   * @param pending - the request.
   * @param error - the failure, when any.
   */
  private recordSettle(pending: PendingRequest, error?: Error): void {
    if (pending.measured) return;
    pending.measured = true;
    const now = performance.now();
    const stats = this.kindMetrics(pending.kind);
    stats.requests += 1;
    if (pending.ackedAt !== undefined) {
      const exec = now - pending.ackedAt;
      stats.execMs += exec;
      stats.execMaxMs = Math.max(stats.execMaxMs, exec);
    } else {
      const wait = now - pending.sentAt;
      stats.queueMs += wait;
      stats.queueMaxMs = Math.max(stats.queueMaxMs, wait);
    }
    if (pending.cancelled) stats.cancelled += 1;
    else if (error !== undefined) stats.failed += 1;
  }

  /**
   * Deliver an out-of-band signal to the resident shell. The serial stdin loop
   * cannot consume a frame while a command runs, so cancellation is a signal;
   * a second `wsl.exe` is the only channel that reaches the agent while it is
   * blocked in `wait`.
   *
   * Only an agent that shares the distro's PID namespace is addressable: the
   * plain agent, or a session runtime (its prefix is a scope plus mounts, but
   * no PID namespace). A confined resident runs inside a PID namespace whose
   * PIDs do not exist in the distro, so signalling its HELLO PID could hit an
   * unrelated process; there the KILL frame remains the (delayed) fallback.
   *
   * @param signal - the signal to deliver (`SIGUSR1` is the cancel trap).
   */
  private signalAgent(signal: NodeJS.Signals): void {
    const pid = this.agentPid;
    if (pid === undefined || !this.signalable) return;
    if (this.configuredSignal) {
      this.configuredSignal({ wslPath: this.wslPath, distro: this.distro, pid, signal });
      return;
    }
    const distroArgs = this.distro.length > 0 ? ["-d", this.distro] : [];
    const child = spawn(
      this.wslPath,
      [...distroArgs, "--exec", "sh", "-c", 'kill -s "$1" "$2" 2>/dev/null', "sh", signal.replace(/^SIG/, ""), String(pid)],
      { stdio: "ignore", windowsHide: true, env: pinnedWindowsEnv(process.env) },
    );
    // The agent may already be gone; the KILL frame remains the fallback.
    child.on("error", () => {});
  }

  /**
   * Shut the agent down: SHUTDOWN first, then kill after a short grace. The
   * agent becomes reusable — a later `exec` starts a fresh process.
   *
   * @returns resolved once the process is gone.
   */
  async close(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    // A preparation still in flight must not spawn after this close; the
    // generation bump makes its continuation fail instead. The start promise
    // is dropped so a later call begins fresh rather than awaiting the same
    // abandoned preparation.
    this.startGeneration += 1;
    this.startPromise = null;
    const child = this.process;
    if (!child) return;
    // A close during a start must settle that start: the handshake will never
    // complete once the process is being shut down, and the caller would wait
    // for it forever. The settlement is marked first, so the outcome reports
    // as the operator's — not as a native failure the verdict would act on.
    if (this.state === "starting") {
      this.settledByClose = true;
      this.startSettler?.(new AgentUnavailableError("the agent was closed during start"));
    }
    this.state = "idle";
    this.process = null;
    this.agentPid = undefined;
    // An operator's close is a clean end, not a failure: the next transport
    // starts with its own single rebuild.
    this.rebuildUsed = false;
    if (this.pending.size > 0) {
      for (const pending of this.pending.values()) {
        this.clearPending(pending);
        if (pending.settled) continue;
        pending.settled = true;
        pending.reject(this.refusalFor(pending, "the agent was closed before this request answered"));
      }
      this.pending.clear();
    }
    const alreadyExited = this.exitedChildren.has(child);
    await new Promise<void>((resolve) => {
      // The listeners go up before the write: a resident that answers SHUTDOWN
      // on the tick the write lands — a same-tick pipe, as the test fakes show —
      // would slip past a later-registered once() and turn every close into the
      // full kill grace.
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.off("exit", finish);
        child.off("close", finish);
        resolve();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish();
      }, 1000);
      child.once("exit", finish);
      child.once("close", finish);
      // A child that already emitted 'exit' will never emit it again: do not
      // sit out the one-second SIGKILL grace waiting for a past event.
      if (alreadyExited) finish();
      else this.writeLinesSafe(child, ["SHUTDOWN"]);
    });
    // The transport is always spawned with pipes, so the streams exist; the
    // field's broader type is Node's, not the spawn's.
    this.teardownStreams(child as ChildProcessWithoutNullStreams);
  }

  /**
   * Release the host's ends of a dead child's stdio. A descendant that
   * inherited a pipe's write end would otherwise keep the read side — and the
   * fd — open until that descendant exits; the agent's own helpers are
   * redirected at their spawn sites, but the host must not depend on it.
   *
   * @param child - the process whose streams are being released.
   */
  private teardownStreams(child: ChildProcessWithoutNullStreams): void {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr?.destroy();
  }

  /**
   * Write one frame to the live process. Application frames go out ONLY when
   * `state === "ready"`; `handshakeInternal` is reserved for control frames a
   * handshake itself exchanges (the current protocol's host sends none: the
   * resident's HELLO is unilateral).
   *
   * @param lines - the frame lines to write.
   * @param touchIdle - whether the write refreshes the idle shutdown clock.
   * @param handshakeInternal - whether a handshake-internal write may bypass the ready gate.
   * @returns whether the frame was written.
   */
  private writeLines(lines: string[], touchIdle = true, handshakeInternal = false): boolean {
    if (!handshakeInternal && this.state !== "ready") return false;
    const child = this.process;
    if (!child || !child.stdin || !child.stdin.writable) return false;
    const stdin = child.stdin;
    const frame = `${lines.join("\n")}\n`;
    let writes = this.writes;
    if (writes === undefined || writes.stdin !== stdin) {
      // A new resident. Its predecessor's record keeps its own queue and ends
      // against a dead pipe on its own.
      writes = { stdin, frames: [], draining: false };
      this.writes = writes;
    }
    if (!writes.draining && !isPieced(frame)) {
      stdin.write(frame);
    } else {
      writes.frames.push(frame);
      if (!writes.draining) {
        writes.draining = true;
        void drainWrites(writes);
      }
    }
    if (touchIdle) this.rearmIdleTimer();
    return true;
  }

  /**
   * Write one frame to a specific process, tolerating a dead pipe.
   *
   * @param child - the process being shut down.
   * @param lines - the lines to write.
   */
  private writeLinesSafe(child: ChildProcess, lines: string[]): void {
    // The writable check matters beyond politeness: a write to an ENDED stdin
    // does not throw here — it emits an async 'error' event the caller never
    // listens for, which crashes the process during its own shutdown.
    if (!child.stdin || !child.stdin.writable) return;
    const frame = `${lines.join("\n")}\n`;
    const writes = this.writes;
    if (writes !== undefined && writes.stdin === child.stdin) {
      // Queued behind an in-flight fragmented frame: a direct write here
      // would splice SHUTDOWN into the middle of a base64 payload and turn
      // the resident's frame stream into garbage. Push it at the boundary.
      if (writes.draining || isPieced(frame)) {
        writes.frames.push(frame);
        if (!writes.draining) {
          writes.draining = true;
          void drainWrites(writes);
        }
        return;
      }
    }
    try {
      child.stdin.write(frame);
    } catch {
      // A dead pipe is what close() is cleaning up after.
    }
  }

  /** Close the resident when no work remains, marking idle retirement. */
  private retireIfIdle(): void {
    if (this.pending.size > 0 || this.state !== "ready") return;
    this.idleRetired = true;
    void this.close();
  }

  /**
   * Close or re-schedule after a `touchIdle: false` request settles: when the
   * idle deadline fired while only non-idle-extending work was in flight,
   * retirement waits until that work answers and lands here immediately.
   */
  private reconcileIdleTimer(): void {
    if (!this.idleMs || this.idleTimer !== null || this.pending.size > 0 || this.state !== "ready") return;
    const remaining = this.idleMs - (Date.now() - this.lastActivityAt);
    if (remaining <= 0) {
      this.retireIfIdle();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.retireIfIdle();
    }, remaining);
  }

  /** Note the exchange, then restart the idle-shutdown countdown. */
  private rearmIdleTimer(): void {
    this.lastActivityAt = Date.now();
    this.idleRetired = false;
    if (!this.idleMs) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.retireIfIdle();
    }, this.idleMs);
  }

  /**
   * Detach an entry's timer and abort listener.
   *
   * @param pending - the entry to clear.
   */
  private clearPending(pending: PendingRequest): void {
    if (pending.watchdog) clearTimeout(pending.watchdog);
    this.releaseDispatchWatchdog(pending);
    if (pending.signalTimer) clearTimeout(pending.signalTimer);
    pending.signalTimer = null;
    if (pending.finalTimer) clearTimeout(pending.finalTimer);
    pending.finalTimer = null;
    if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
  }

  /**
   * Deliver the out-of-band cancel signal after a short grace, and only while
   * the request it was meant for is still the agent's current one.
   *
   * The signal has no request id: it interrupts whatever command the agent is
   * blocked in. A timeout request is usually already being killed by the
   * in-distro watcher, so an immediate signal can land after the agent moved
   * on — the next request then dies with exit 138 (SIGUSR1) and looks
   * `completed`. A newer ACK means the agent has answered the old request, so
   * the signal is dropped; an answered request is dropped too.
   *
   * @param pending - the cancelled request.
   */
  private armCancelSignal(pending: PendingRequest): void {
    if (pending.signalTimer !== null) return;
    pending.signalTimer = setTimeout(() => {
      pending.signalTimer = null;
      if (pending.answered || this.pending.get(pending.id) !== pending) return;
      if (this.lastAckedSeq > pending.seq) return;
      this.signalAgent("SIGUSR1");
    }, CANCEL_SIGNAL_GRACE_MS);
    pending.signalTimer.unref?.();
  }
}

/** The read-only FS ops: replaying them across a rebuild changes nothing. */
const REPLAYABLE_FS_OPS = new Set(["stat", "lstat", "list", "realpath", "read"]);

/**
 * Whether a stored request frame's first execution provably had no side
 * effects, so the frame may ride the one permitted rebuild. An EXEC never
 * qualifies — a command's effects are unknowable after the agent died — and
 * neither does an FS `write`.
 *
 * @param lines - the stored frame.
 * @returns true when the frame may be replayed.
 */
function isReplayableFrame(lines: string[]): boolean {
  const header = lines[0] ?? "";
  if (header.startsWith("FSB|")) {
    // A batch is replayable only when EVERY op is: one write among the reads
    // makes the whole frame a mutation.
    const ops = lines.slice(1).filter((line) => line.startsWith("OP|"));
    return ops.length > 0 && ops.every((line) => REPLAYABLE_FS_OPS.has(line.split("|")[1] ?? ""));
  }
  if (!header.startsWith("FS|")) return false;
  const op = header.split("|")[2];
  return op !== undefined && REPLAYABLE_FS_OPS.has(op);
}

/**
 * Rewrite the request id inside a stored frame so a resent request does not
 * collide with ids the new process has already seen.
 *
 * @param lines - the stored frame.
 * @param newId - the new request id.
 * @returns the relabelled frame.
 */
export function relabelFrame(lines: string[], newId: string): string[] {
  return lines.map((line) => {
    const separator = line.indexOf("|");
    if (separator === -1) return line;
    const kind = line.slice(0, separator);
    if (kind !== "EXEC" && kind !== "FS" && kind !== "FSB" && kind !== "KILL") return line;
    const rest = line.slice(separator + 1);
    const pipe = rest.indexOf("|");
    const tail = pipe === -1 ? "" : rest.slice(pipe);
    return `${kind}|${newId}${tail}`;
  });
}

export default WslAgent;
