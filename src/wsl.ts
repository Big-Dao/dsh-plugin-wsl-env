/**
 * `wsl.exe` interop primitives shared by the shell executor, the filesystem
 * backend and the directory picker.
 *
 * This module is deliberately separate from `index.js`: the picker runs as its
 * own Loader entry and must not drag the shell executor's and filesystem
 * backend's peer dependencies into that row.
 *
 * This is a TypeScript source built to `lib/wsl.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/wsl
 */

import { execFile } from "node:child_process";
import { normalizeLinuxPath, posixToUnc } from "./paths.js";

/**
 * What every `wsl.exe` call may tune: the executable path and cancellation.
 */
interface WslCallOptions {
  /**
   * Executable name or absolute path; defaults to `wsl.exe`, resolved through
   * PATH.
   */
  wslPath?: string;
  /** Optional cancellation. */
  signal?: AbortSignal;
}

/** Default executable name; resolution is left to PATH. */
export const DEFAULT_WSL_PATH = "wsl.exe";

/**
 * The deadline every `wsl.exe` call runs under, when the caller names none.
 *
 * A resolution call that never returns is worse than a failed one: `wsl.exe`
 * talks to the vmcompute service, and a wedged service would hang the tool
 * call forever — no timeout, no error, a silent dead session. Every call now
 * dies loudly instead. The bound is deliberately generous (a cold distro boot
 * on a slow disk is tens of seconds), and `0` disables it for a caller that
 * genuinely wants to wait forever.
 */
export const DEFAULT_WSL_DEADLINE_MS = 60_000;

/**
 * Run one host command and capture UTF-8 output.
 *
 * `wsl.exe` writes UTF-16LE by default, which would arrive as interleaved NUL
 * bytes on every non-ASCII distro name or path, so `WSL_UTF8=1` is set for
 * every call.
 *
 * @param argv - executable plus arguments, spawned without a shell.
 * @param signal - optional cancellation.
 * @param deadlineMs - kill the call after this many milliseconds; the
 *   default is {@link DEFAULT_WSL_DEADLINE_MS}, and `0` waits forever.
 * @returns captured stdout.
 * @throws the execFile error, with a hint attached when the cause is the sandbox.
 */
export function runCapture(argv: string[], signal?: AbortSignal, deadlineMs = DEFAULT_WSL_DEADLINE_MS): Promise<string> {
  return runCaptureWith(argv, signal, deadlineMs, true);
}

/**
 * Run one host command and capture UTF-8 output with NUL bytes preserved.
 *
 * `runCapture` strips NULs because `wsl.exe` writes its own diagnostics as
 * UTF-16LE; a distro command's `find -print0` output is NUL-separated data, and
 * stripping it corrupts every name after the first. Callers that consume NUL
 * separators use this variant instead.
 *
 * @param argv - executable plus arguments, spawned without a shell.
 * @param signal - optional cancellation.
 * @param deadlineMs - kill the call after this many milliseconds.
 * @returns captured stdout, NUL separators intact.
 */
export function runCaptureRaw(argv: string[], signal?: AbortSignal, deadlineMs = DEFAULT_WSL_DEADLINE_MS): Promise<string> {
  return runCaptureWith(argv, signal, deadlineMs, false);
}

/**
 * The shared body of {@link runCapture} and {@link runCaptureRaw}.
 *
 * @param argv - executable plus arguments.
 * @param signal - optional cancellation.
 * @param deadlineMs - kill the call after this many milliseconds.
 * @param stripNulls - drop NUL bytes (UTF-16LE diagnostics) before returning.
 * @returns captured stdout.
 */
function runCaptureWith(argv: string[], signal: AbortSignal | undefined, deadlineMs: number, stripNulls: boolean): Promise<string> {
  const [file, ...args] = argv;
  if (file === undefined) throw new Error("wsl: runCapture needs a program to run");
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env: { ...process.env, WSL_UTF8: "1" }, windowsHide: true, signal, encoding: "utf8", timeout: deadlineMs },
      (error, stdout, stderr) => {
        if (error) {
          // A denied WSL call is the likeliest failure here and its own message
          // is unhelpful, so name the cause when it is recognisable.
          const detail = `${stdout ?? ""}${stderr ?? ""}`.replace(/\u0000/g, "").trim();
          const denied = /E_ACCESSDENIED/i.test(detail) || error.code === "EACCES";
          const missing = error.code === "ENOENT";
          // The deadline kill arrives as a SIGTERM with no WSL diagnostic, so
          // it must be named for what it is — not left looking like WSL's own
          // failure. An abort is cancellation, not a deadline.
          const stuck = error.killed === true && error.name !== "AbortError";
          error.message = `${file} failed: ${detail || error.message}${
            denied
              ? " (WSL is unreachable from a sandboxed process: DSH's Windows ACL sandbox runs commands under a restricted low-integrity token. Compose the non-sandboxing providers.)"
              : ""
          }${
            missing
              ? ` (the executable "${file}" could not be started: check \`wslPath\` in this row, and that WSL is installed)`
              : ""
          }${
            stuck
              ? ` (no completion within ${deadlineMs}ms — the WSL service may be wedged; retry once, then \`wsl.exe --shutdown\` and reopen)`
              : ""
          }`;
          reject(error);
          return;
        }
        const text = String(stdout ?? "");
        resolve(stripNulls ? text.replace(/\u0000/g, "") : text);
      },
    );
  });
}

/**
 * List installed distros with `wsl.exe -l -q`.
 *
 * @param options - the `wsl.exe` path and optional cancellation.
 * @returns distro names in WSL's own order, default distro first.
 */
/** Built-in helper distributions created by Docker Desktop, skipped during automatic selection. */
export const INTERNAL_WSL_DISTROS = ["docker-desktop", "docker-desktop-data"] as const;

const INTERNAL_WSL_DISTRO_SET: ReadonlySet<string> = new Set(INTERNAL_WSL_DISTROS);

/** Whether a distro name is a known internal helper (such as Docker Desktop data volumes). */
export function isInternalWslDistro(name: string): boolean {
  return INTERNAL_WSL_DISTRO_SET.has(name);
}

/** Partition registered distro names into user-facing distros and internal helper distros. */
export function partitionWslDistros(distros: readonly string[]): { distros: string[]; internal: string[] } {
  const user: string[] = [];
  const internal: string[] = [];
  for (const name of distros) {
    if (INTERNAL_WSL_DISTRO_SET.has(name)) internal.push(name);
    else user.push(name);
  }
  return { distros: user, internal };
}

export async function listDistros(options: WslCallOptions = {}): Promise<string[]> {
  const stdout = await runCapture([options.wslPath ?? DEFAULT_WSL_PATH, "-l", "-q"], options.signal);
  return parseDistroList(stdout);
}

/**
 * List the distros that are running right now (`wsl.exe -l --running -q`).
 *
 * The status panel uses this to decide which stored results may be refreshed
 * in the background: probing a stopped distro boots it, and a page load must
 * never do that. A failure here is not fatal to the caller — no running list
 * means no background refresh, which is a prompt to check on demand instead.
 *
 * @param options - the `wsl.exe` path and optional cancellation.
 * @returns running distro names in WSL's own order.
 */
export async function listRunningDistros(options: WslCallOptions = {}): Promise<string[]> {
  const stdout = await runCapture([options.wslPath ?? DEFAULT_WSL_PATH, "-l", "--running", "-q"], options.signal);
  return parseDistroList(stdout);
}

/**
 * Parse `wsl.exe -l -q` output into distro names. A pure seam so the CRLF and
 * blank-line shapes of the real output are unit-testable on hosts without
 * `wsl.exe`.
 *
 * @param stdout - the raw `wsl.exe -l -q` stdout.
 * @returns distro names, default distro first.
 */
export function parseDistroList(stdout: string): string[] {
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Resolve the distro to use when none is configured: WSL's own default.
 *
 * @param options - the `wsl.exe` path and optional cancellation.
 * @returns the first entry of {@link listDistros}.
 * @throws when no distro is installed.
 */
export async function defaultDistro(options: WslCallOptions = {}): Promise<string> {
  const [first] = await listDistros(options);
  if (first === undefined) {
    throw new Error(
      "dsh-plugin-wsl: no WSL distro is installed (`wsl.exe -l -q` returned nothing). " +
        "Install one: `wsl.exe --list --online` lists the available names, then `wsl --install -d <name>`, " +
        "or point this row's `distro` at an existing one.",
    );
  }
  return first;
}

/**
 * Successful probe answers shared by every caller in this process, keyed by
 * `(wslPath, distro)`. A distro's home and login shell do not change while DSH
 * runs, and six call sites used to spend a `wsl.exe` round trip each on the
 * same two questions. Only success is remembered: a failed probe stays
 * retryable, as the shell executor's own contract requires.
 */
const homeProbes = new Map<string, Promise<string>>();
const shellProbes = new Map<string, Promise<string | undefined>>();

/** Key for both probe caches; the `wslPath` is part of it so overrides do not alias. */
function probeKey(wslPath: string, distro: string): string {
  return `${wslPath}\u0000${distro}`;
}

/**
 * Reject with the caller's own abort reason without settling the shared probe:
 * one caller cancelling must not turn another caller's answer into a failure.
 *
 * @param pending - the shared probe.
 * @param signal - the caller's lifetime.
 * @returns the probe's answer, or a rejection when the caller aborts first.
 */
export function raceProbeAbort<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return pending;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(signal.reason ?? new Error("aborted"));
      return;
    }
    const onAbort = (): void => {
      rejectPromise(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      },
    );
  });
}

/**
 * Run one probe through a process-level cache with single-flight: concurrent
 * callers share the in-flight `wsl.exe` call, and a settled answer is kept only
 * when `keep` says so.
 *
 * @param cache - the probe's cache.
 * @param key - the distro/transport key.
 * @param probe - starts the probe when no one else has.
 * @param keep - whether a settled answer is worth remembering.
 * @param signal - the caller's lifetime.
 * @returns the probe's answer.
 */
function sharedProbe<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  probe: () => Promise<T>,
  keep: (value: T) => boolean,
  signal?: AbortSignal,
): Promise<T> {
  let pending = cache.get(key);
  if (pending === undefined) {
    pending = probe();
    cache.set(key, pending);
    pending.then(
      (value) => {
        if (!keep(value)) cache.delete(key);
      },
      () => {
        cache.delete(key);
      },
    );
  }
  return raceProbeAbort(pending, signal);
}

/** Test hook: forget the shared home and shell probes. */
export function resetWslProbeCacheForTests(): void {
  homeProbes.clear();
  shellProbes.clear();
}

/**
 * The Linux home directory of a distro's default user, as a Linux path. `$HOME`
 * is set by `wsl.exe` itself from the distro's default user, so this needs no
 * passwd parsing. Resolved once per `(wslPath, distro)` per process.
 *
 * @param distro - distro name.
 * @param options - the `wsl.exe` path and optional cancellation.
 * @returns e.g. `/home/andy`.
 * @throws when the distro cannot be queried or reports no home.
 */
export function linuxHomePath(distro: string, options: WslCallOptions = {}): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  // No caller's signal inside the probe: it is shared, so the first caller's
  // cancellation must not kill it for the others — each caller races its own
  // signal via sharedProbe instead.
  return sharedProbe(
    homeProbes,
    probeKey(wslPath, distro),
    async () => parseHomePath(distro, await runCapture(
      [wslPath, "-d", distro, "--exec", "sh", "-c", 'printf %s "$HOME"'],
    )),
    () => true,
    options.signal,
  );
}

/**
 * Validate the distro's reported $HOME. A pure seam: the failure shapes
 * (empty output, a Windows path, mojibake) are unit-testable without
 * `wsl.exe`.
 *
 * @param distro - the distro name, for the error message.
 * @param stdout - the raw `printf %s "$HOME"` output.
 * @returns the Linux home path.
 */
export function parseHomePath(distro: string, stdout: string): string {
  const home = String(stdout).trim();
  if (home.length === 0 || !home.startsWith("/")) {
    throw new Error(
      `dsh-plugin-wsl: distro "${distro}" reported no usable $HOME (got "${home}"). ` +
        `Check the distro's default user in /etc/wsl.conf, and that the user's /etc/passwd entry carries a home directory.`,
    );
  }
  return home;
}

/**
 * The same home in the world coordinate system, which is what a host-side
 * consumer needs.
 *
 * @param distro - distro name.
 * @param options - the `wsl.exe` path and optional cancellation.
 * @returns e.g. `\\wsl.localhost\ubuntu\home\andy`.
 * @throws when the distro cannot be queried or reports no home.
 */
export async function linuxHome(distro: string, options: WslCallOptions = {}): Promise<string> {
  return posixToUnc(distro, await linuxHomePath(distro, options));
}

/**
 * Shells known to accept the combined POSIX `-lc` login-plus-command form.
 *
 * `-l` is not universal: csh/tcsh signal login through argv[0] instead, and
 * fish/nushell/xonsh take different flags. Anything outside this set therefore
 * gets a bare `-c`, so a distro whose user runs one of those shells still works
 * — it just does not get login-shell semantics.
 */
const POSIX_LOGIN_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ksh93", "mksh", "ash", "busybox"]);

/**
 * The argv flags that make `shell` run `command`, with login semantics when the
 * shell supports them.
 *
 * @param shellPath - absolute path to the shell inside the distro.
 * @param login - whether login-shell semantics were requested.
 * @returns the flags to place before the command string.
 */
export function shellArgs(shellPath: string, login: boolean): string[] {
  const name = String(shellPath).slice(String(shellPath).lastIndexOf("/") + 1).toLowerCase();
  if (!POSIX_LOGIN_SHELLS.has(name)) return ["-c"];
  return login ? ["-lc"] : ["-c"];
}

/**
 * The working directory `wsl.exe` could not enter, when its relay said so.
 *
 * `wsl.exe --cd <path>` does not fail when `<path>` is missing. It writes a relay
 * error to STDERR, runs the command in `/` anyway, and exits 0 — so a caller would see
 * a successful command that ran somewhere else. The shape is matched here for the
 * callers to turn into a failure.
 *
 * Both markers are required: the relay prefix and `CreateProcessCommon`. A command is
 * free to print "chdir(...) failed" itself, and a false positive would turn a correct
 * run into an error. Verified against `wsl.exe -d <distro> --cd /missing --exec sh`:
 * exit 0, `hi` on stdout, this shape on stderr.
 *
 * `expected` — the Linux directory this launch passed to `--cd` — closes the
 * rest of that gap. Given it, only a relay line on STDERR naming THAT
 * directory counts: the relay writes there before the command starts, while
 * a command is free to print a captured relay line for some other directory
 * (a build log, a test fixture) without having run anywhere but where it
 * asked.
 *
 * @param stdout - a command's captured stdout; absent reads as empty.
 * @param stderr - its captured stderr; absent reads as empty.
 * @param expected - the Linux directory the launch asked for, when known.
 * @returns the directory that could not be entered, or undefined.
 */
export function workdirFailure(stdout?: string, stderr?: string, expected?: string): string | undefined {
  // The relay answers in UTF-16LE unless `WSL_UTF8` was pinned, so the NULs
  // go first.
  const out = expected === undefined ? String(stdout ?? "") : "";
  const text = `${out}\n${stderr ?? ""}`.replace(/\0/g, "");
  const missing = relayChdirFailure(text);
  if (missing === undefined) return undefined;
  if (expected !== undefined && !sameLinuxDirectory(missing, expected)) return undefined;
  return missing;
}

/** The relay's marker at the start of every line it writes. */
const RELAY_PREFIX = "<3>WSL";
/** The source file the relay names before a `chdir` verdict. */
const RELAY_COMMON = "CreateProcessCommon";
/** The relay's `chdir` call, opening the directory it could not enter. */
const RELAY_CHDIR = "chdir(";

/**
 * The directory in the relay's `chdir(...) failed` line, found by walking the
 * text once.
 *
 * The regex this replaces, `/<3>WSL[^\n]*CreateProcessCommon[^\n]*chdir\(([^)]*)\) failed/`,
 * backtracked quadratically: a command whose stderr repeats `CreateProcessCommon`
 * made the engine retry the middle of the line at every position, and the
 * callers hand over the whole collected stderr of a command they ran, so a
 * hostile build script could stall the host with one long line. `indexOf`
 * finds the same tokens in linear time.
 *
 * The greedy `[^\n]*` picked the line's LAST `CreateProcessCommon` and then
 * the LAST `chdir(` after it; the walk keeps that order. What it does not do
 * is retry earlier tokens on the same line when the tail does not match: the
 * relay writes one verdict per line.
 *
 * @param text - NUL-stripped stderr, possibly with stdout.
 * @returns the directory the relay could not enter, or undefined.
 */
function relayChdirFailure(text: string): string | undefined {
  for (let start = text.indexOf(RELAY_PREFIX); start >= 0; start = text.indexOf(RELAY_PREFIX, start + 1)) {
    const newline = text.indexOf("\n", start);
    const lineEnd = newline < 0 ? text.length : newline;
    const common = text.lastIndexOf(RELAY_COMMON, lineEnd - 1);
    if (common < start + RELAY_PREFIX.length) continue;
    const paren = text.lastIndexOf(RELAY_CHDIR, lineEnd - 1);
    if (paren < common + RELAY_COMMON.length) continue;
    const close = text.indexOf(")", paren + RELAY_CHDIR.length);
    if (close < 0 || !text.startsWith(") failed", close)) continue;
    return text.slice(paren + RELAY_CHDIR.length, close);
  }
  return undefined;
}

/**
 * Whether two Linux directory spellings name the same directory, for the
 * relay comparison: verbatim, or equal once separators and `.`/`..` are
 * normalized. An empty spelling is never another directory's equal.
 *
 * @param left - the directory the relay line named.
 * @param right - the directory the launch asked for.
 * @returns true when they name one directory.
 */
function sameLinuxDirectory(left: string, right: string): boolean {
  if (left.length === 0 || right.length === 0) return left === right;
  return normalizeLinuxPath(left) === normalizeLinuxPath(right);
}

/**
 * The relay line for a program `wsl.exe --exec` could not start, when its
 * output carries one.
 *
 * A missing `--exec` binary does not surface as a shell's `127`: the relay
 * writes a `CreateProcessCommon: execvpe(<program>) failed: No such file or
 * directory` line to STDERR and exits **1** — the exit code callers such as a
 * search or a git snapshot read as "empty result", not as a failure. The line
 * is matched here (on NUL-stripped text, because the relay answers in UTF-16LE
 * unless `WSL_UTF8` was pinned) so a facade can turn a missing distro program
 * into its own actionable failure.
 *
 * The whole matched line is returned, not just the program name: it is the
 * relay's own evidence and reads well as the parenthesized detail of a
 * caller's message.
 *
 * @param stdout - a command's captured stdout; absent reads as empty.
 * @param stderr - its captured stderr; absent reads as empty.
 * @returns the matched relay line, or undefined.
 */
export function execProgramFailure(stdout?: string, stderr?: string): string | undefined {
  const text = `${stdout ?? ""}\n${stderr ?? ""}`.replace(/\0/g, "");
  return relayExecvpeFailure(text);
}

/** The relay's `execvpe` call, opening the program it could not start. */
const RELAY_EXECVPE = "execvpe(";
/** What the relay prints after the errno when the program is missing, already
 * folded for the lowercase scan; the slice comes from the original text. */
const RELAY_ENOENT = "No such file or directory";

/**
 * Lowercase ASCII letters only, so every index into the result names the same
 * character in the original.
 *
 * @param value - the text to fold.
 * @returns the text with `A-Z` lowered and every other character unchanged.
 */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * The relay's `execvpe(...) failed: No such file or directory` line, found by
 * walking the text once; see {@link relayChdirFailure} for why the regex is
 * gone. Matching is case-insensitive over ASCII, as the `/iu` regex was over
 * the whole relay line.
 *
 * @param text - NUL-stripped stderr, possibly with stdout.
 * @returns the line from `execvpe(` through the errno text, or undefined.
 */
function relayExecvpeFailure(text: string): string | undefined {
  const lower = asciiLower(text);
  const enoent = asciiLower(RELAY_ENOENT);
  for (let start = lower.indexOf(RELAY_EXECVPE); start >= 0; start = lower.indexOf(RELAY_EXECVPE, start + 1)) {
    // `[^)\n]*` stopped at the first `)` on the line, and only that one
    // could follow the call; ` failed:` had to come right after it.
    const close = lower.indexOf(")", start + RELAY_EXECVPE.length);
    const newline = lower.indexOf("\n", start);
    if (close < 0 || (newline >= 0 && close > newline)) continue;
    const tail = close + ") failed:".length;
    if (!lower.startsWith(") failed:", close)) continue;
    // `[^\n]*` ran to the end of the line, so the LAST errno on it ended the match.
    const lineEnd = lower.indexOf("\n", tail);
    const last = lower.lastIndexOf(enoent, lineEnd < 0 ? lower.length - 1 : lineEnd - 1);
    if (last < tail) continue;
    return text.slice(start, last + enoent.length);
  }
  return undefined;
}

/**
 * Shells whose `-l` flag means a login shell.
 *
 * Fish is included although it is absent from {@link POSIX_LOGIN_SHELLS}: fish
 * rejects the combined `-lc` form that set guards, but it does accept `-l` for
 * an interactive login shell. csh/tcsh signal login through argv[0] and
 * nushell/xonsh use long flags, so they deliberately get nothing.
 */
const LOGIN_FLAG_SHELLS = new Set([...POSIX_LOGIN_SHELLS, "fish"]);

/**
 * The flags that make an interactive shell a login shell.
 *
 * Separate from {@link shellArgs} because an interactive terminal passes no
 * command: `-lc` has no meaning there, and the login flag has to sit beside the
 * caller's own `-i` (or its dialect equivalent) rather than replace it.
 *
 * @param shellPath - absolute path to the shell inside the distro.
 * @param login - whether login-shell semantics were requested.
 * @returns `["-l"]`, or an empty array for a shell whose login flag differs.
 */
export function interactiveShellArgs(shellPath: string, login: boolean): string[] {
  const name = String(shellPath).slice(String(shellPath).lastIndexOf("/") + 1).toLowerCase();
  return login && LOGIN_FLAG_SHELLS.has(name) ? ["-l"] : [];
}

/**
 * What {@link wslTerminalArgv} reads: the `wsl.exe` path, distro, optional
 * shell, its args, working directory and login mode.
 */
export interface WslTerminalOptions {
  /** Executable name or absolute path. */
  wslPath?: string;
  /** Distro name; omitted from the argv when empty. */
  distro?: string;
  /** Absolute path to a pinned shell inside the distro. */
  shellPath?: string;
  /** The shell's own arguments. */
  args?: string[];
  /** The working directory inside the distro. */
  linuxCwd?: string;
  /** Whether login-shell semantics were requested. */
  login?: boolean;
}

/**
 * The `wsl.exe` argv that opens one interactive shell inside a distro.
 *
 * This is the terminal twin of the command form built in `lib/wsl-shell.js`, with
 * three deliberate differences:
 *
 *   - There is no command string. With no pinned shell the launch ends here and
 *     `wsl.exe` itself starts the distro user's login shell, which is the same
 *     shell an interactive `wsl.exe` gives a person — no shell has to be
 *     guessed, and the distro's own passwd entry decides.
 *   - A pinned `shellPath` is passed after `--exec`, which is as load-bearing
 *     here as it is for commands: without it `wsl.exe` routes the launch through
 *     the distro's default shell, which would expand and re-split the arguments
 *     before the requested interactive shell ever sees them.
 *   - `--cd` is omitted when no working directory is known, because `wsl.exe`
 *     rejects an empty `--cd` argument whereas its own default starts in the
 *     distro user's home.
 *
 * @param options - the launch description.
 * @returns the argv to spawn on the host.
 */
export function wslTerminalArgv(options: WslTerminalOptions): string[] {
  const { wslPath = DEFAULT_WSL_PATH, distro = "", shellPath, args = [], linuxCwd, login = true } = options;
  const directory = typeof linuxCwd === "string" && linuxCwd.length > 0 ? ["--cd", linuxCwd] : [];
  const shell =
    typeof shellPath === "string" && shellPath.length > 0
      ? ["--exec", shellPath, ...interactiveShellArgs(shellPath, login), ...args]
      : [];
  return [wslPath, ...(distro.length > 0 ? ["-d", distro] : []), ...directory, ...shell];
}

/**
 * Managed facts of the `DSH_*` namespace that carry a Windows path. WSL's
 * `WSLENV` `/p` flag translates them on the way into the distro, so a command
 * there sees `/mnt/c/...` instead of `C:\...`. `DSH_WSL_HOME` is deliberately
 * absent: it is already a POSIX path, and translating it would corrupt it.
 */
const PATH_TRANSLATED_ENV = new Set(["DSH_HOME", "DSH_PROFILE_DIR"]);

/**
 * Render WSLENV's value from the env names a call wants the distro to import.
 *
 * `wsl.exe` imports only the names listed here; everything else in the Windows
 * process environment stops at the distro boundary.
 *
 * @param names - env names to reveal to the distro.
 * @returns the `:`-joined WSLENV value.
 */
export function wslEnvValue(names: string[]): string {
  return names.map((name) => (PATH_TRANSLATED_ENV.has(name) ? `${name}/p` : name)).join(":");
}

/**
 * The `WSL_E_*` code inside `wsl.exe`'s own output, when it reported one.
 *
 * wsl.exe writes these diagnostics to STDOUT, and a build may encode them as
 * UTF-16LE — a NUL byte between every ASCII character. Read as UTF-8 that leaves
 * the code spelled with NULs in the middle, so the search strips them first and
 * finds the code under either encoding. Verified against a missing distro:
 * `wsl.exe -d nosuchdistro --exec …` exits 255 with an empty stderr and
 * `Wsl/Service/WSL_E_DISTRO_NOT_FOUND` on stdout.
 *
 * The code must END its line: that is how the launcher writes it, bare or
 * after `Error code: `. The same code followed by more text —
 * `…WSL_E_DISTRO_NOT_FOUND (retrying)` — is a command quoting a diagnostic
 * (a log it reads, a test fixture it prints), and a failed command must keep
 * its own verdict.
 *
 * @param stdout - a command's captured stdout; absent reads as empty.
 * @param stderr - its captured stderr; absent reads as empty.
 * @returns the code, for example `WSL_E_DISTRO_NOT_FOUND`, or undefined.
 */
export function wslErrorCode(stdout?: string, stderr?: string): string | undefined {
  const text = `${stdout ?? ""}\n${stderr ?? ""}`.replace(/\0/g, "");
  for (const line of text.split(/\r?\n/)) {
    const code = /\bWSL_E_[A-Z0-9_]+$/.exec(line.trimEnd())?.[0];
    if (code !== undefined) return code;
  }
  return undefined;
}

/**
 * What {@link defaultShell} may tune: the `wsl.exe` path and cancellation.
 */
interface WslShellProbeOptions {
  /** Executable name or absolute path. */
  wslPath?: string;
  /** Optional cancellation. */
  signal?: AbortSignal;
}

/**
 * Resolve the shell a distro's user actually gets, rather than assuming bash.
 *
 * The authoritative source is the login shell field of the user's passwd entry;
 * `$SHELL` (which `wsl.exe` derives from it) is the fallback for distros without
 * `getent`, and bash is the last resort. The passwd field is preferred because a
 * user can export a different `SHELL` without changing their login shell.
 *
 * @param distro - distro name.
 * @param options - the `wsl.exe` path and optional cancellation.
 * @returns an absolute path to the shell inside the distro, or undefined when
 *   both probes failed.
 */
export async function defaultShell(distro: string, options: WslShellProbeOptions = {}): Promise<string | undefined> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  /**
   * Ask the distro one `sh -c` question; only absolute paths count as answers.
   *
   * @param script - the shell snippet to run.
   * @returns the trimmed answer, or undefined.
   */
  const ask = async (script: string): Promise<string | undefined> => {
    try {
      // No caller's signal: the probe is shared (see linuxHomePath).
      const value = (await runCapture([wslPath, "-d", distro, "--exec", "sh", "-c", script])).trim();
      return value.startsWith("/") ? value : undefined;
    } catch {
      return undefined;
    }
  };
  // No "bash" placeholder: a failed probe (a cold distro, a flaky first
  // `wsl.exe` call) used to be pinned as the literal shell for the
  // executor's lifetime. `undefined` tells the caller both answers failed;
  // it may retry later or fall back itself. The shared cache keeps a
  // confirmed answer and drops an unresolved one, so that retry can still
  // happen.
  return sharedProbe(
    shellProbes,
    probeKey(wslPath, distro),
    async () => (
      (await ask('getent passwd "$(id -u)" | cut -d: -f7')) ??
      (await ask('printf %s "$SHELL"')) ??
      undefined
    ),
    (value) => value !== undefined,
    options.signal,
  );
}
