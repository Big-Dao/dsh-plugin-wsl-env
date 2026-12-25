/**
 * Pure builders for the session-scoped sandbox launcher (ADR 0001).
 *
 * The runtime is one transient systemd **user scope** per session, running the
 * agent as its main process; commands are the agent's children, so a
 * background dev server stays in the scope's cgroup, `/tmp` is the distro's
 * real `/tmp`, and `ps` sees the session. Session end stops the scope and the
 * cgroup reaps everything.
 *
 * Nothing here spawns: the host inserts {@link sessionScopePrefix} between
 * `wsl.exe --exec` and the agent's own argv, runs
 * {@link sessionScopeProbeArgv} before enabling the mode, and runs
 * {@link sessionScopeStopArgv} when the session ends. Keeping the shapes pure
 * is what lets the launcher be tested without systemd.
 *
 * This is a TypeScript source built to `lib/session-scope.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/session-scope
 */

import { t } from "./messages.js";

/** The longest piece of a unit name this builder emits, per component. */
const MAX_COMPONENT = 64;

/**
 * How long a `dsh-wsl-*.scope` may stay agent-less before the sweep may stop
 * it. `systemd-run --scope` creates the unit before it execs the agent, so a
 * scope that is merely starting has an empty cgroup for a moment; the sweep
 * must not mistake that for a crash leftover.
 */
export const SCOPE_STARTUP_GRACE_SECONDS = 120;

/**
 * Characters systemd accepts in a unit name; everything else is folded to `_`.
 * The allowed set is `[A-Za-z0-9:_.\-]`; `:` is legal in unit names but not
 * useful here, so it is folded too, keeping the name easy to copy into a
 * shell.
 */
const UNIT_CHARS = /[^A-Za-z0-9_.-]/gu;

/**
 * Sanitize one component of a unit name.
 *
 * @param value - the raw component.
 * @param fallback - the component to use when nothing survives.
 * @returns the sanitized, length-capped component.
 */
function component(value: string, fallback: string): string {
  const clean = value.replace(UNIT_CHARS, "_").slice(0, MAX_COMPONENT);
  return clean.length > 0 ? clean : fallback;
}

/**
 * Build the systemd user unit name for one session runtime.
 *
 * The caller supplies a token that is unique for the session (a random hex
 * string, a session id); the distro name is part of the name so two distros'
 * runtimes are never confused in `systemctl --user list-units`. The result is
 * deterministic for the pair, which is what lets the host stop the unit later
 * without keeping a map.
 *
 * @param distro - the distro name.
 * @param token - the per-session unique token.
 * @returns a unit name safe for `systemd-run --unit`.
 */
export function sessionScopeUnit(distro: string, token: string): string {
  return `dsh-wsl-${component(distro, "distro")}-${component(token, "session")}`;
}

/**
 * Resource bounds passed to `systemd-run --user --scope` via `--property=`.
 * Verified strictly host-side before spawning so arbitrary flags cannot reach
 * `systemd-run`.
 */
export interface SessionLimits {
  /** systemd cgroup soft memory throttle (e.g. `"4G"`, `"512M"`, `"80%"`, `"infinity"`). */
  memoryHigh?: string;
  /** systemd cgroup hard memory limit (e.g. `"8G"`, `"1024M"`, `"90%"`, `"infinity"`). */
  memoryMax?: string;
  /** systemd cgroup max tasks/processes (integer in 1..1_000_000). */
  tasksMax?: number;
  /** systemd cgroup CPU quota percentage (e.g. `"200%"`, `"50%"`, `"150.5%"`). */
  cpuQuota?: string;
}

const MEMORY_LIMIT_RE = /^(?:[1-9]\d*[KMGT%]?|infinity)$/u;
const CPU_QUOTA_RE = /^[1-9]\d*(?:\.\d+)?%$/u;
const MAX_TASKS_LIMIT = 1_000_000;

/**
 * Validate and format systemd resource-limit `--property=` arguments in a
 * deterministic order. Throws `RangeError` if any limit value is malformed.
 *
 * @param limits - optional resource limits for the transient user scope.
 * @returns the `--property=Key=Value` arguments to place before `--`.
 */
export function sessionLimitProperties(limits?: SessionLimits): string[] {
  if (limits === undefined) return [];
  const props: string[] = [];
  if (limits.memoryHigh !== undefined) {
    if (!MEMORY_LIMIT_RE.test(limits.memoryHigh)) {
      throw new RangeError(`Invalid sessionLimits.memoryHigh "${limits.memoryHigh}": expected <positive>[K|M|G|T|%] or "infinity".`);
    }
    props.push(`--property=MemoryHigh=${limits.memoryHigh}`);
  }
  if (limits.memoryMax !== undefined) {
    if (!MEMORY_LIMIT_RE.test(limits.memoryMax)) {
      throw new RangeError(`Invalid sessionLimits.memoryMax "${limits.memoryMax}": expected <positive>[K|M|G|T|%] or "infinity".`);
    }
    props.push(`--property=MemoryMax=${limits.memoryMax}`);
  }
  if (limits.tasksMax !== undefined) {
    if (!Number.isInteger(limits.tasksMax) || limits.tasksMax < 1 || limits.tasksMax > MAX_TASKS_LIMIT) {
      throw new RangeError(`Invalid sessionLimits.tasksMax "${String(limits.tasksMax)}": expected integer in 1..${MAX_TASKS_LIMIT}.`);
    }
    props.push(`--property=TasksMax=${limits.tasksMax}`);
  }
  if (limits.cpuQuota !== undefined) {
    if (!CPU_QUOTA_RE.test(limits.cpuQuota)) {
      throw new RangeError(`Invalid sessionLimits.cpuQuota "${limits.cpuQuota}": expected <positive>% (e.g. "200%" or "50%").`);
    }
    props.push(`--property=CPUQuota=${limits.cpuQuota}`);
  }
  return props;
}

/**
 * The arguments inserted after `wsl.exe --exec` to run the agent in a
 * transient user scope. The agent's own argv (its confinement prefix, the
 * shell and the script) follows the `--` terminator.
 *
 * `--scope` is deliberate: a scope's stdio is inherited, so the protocol's
 * pipes stay the transport's; a transient *service* would need `--pipe` and a
 * fresh verification of its EOF/exit-code semantics (ADR open question).
 *
 * @param unit - the unit name from {@link sessionScopeUnit}.
 * @param limits - optional cgroup resource bounds for the scope.
 * @returns the argv fragment, ending with `--`.
 */
export function sessionScopePrefix(unit: string, limits?: SessionLimits): string[] {
  return ["systemd-run", "--user", "--scope", "--quiet", "--unit", unit, ...sessionLimitProperties(limits), "--"];
}

/**
 * The host argv that stops one session runtime. Stopping the scope is the
 * cleanup step that replaces the per-command PID namespace: the cgroup kills
 * every descendant, including a background dev server a command left behind.
 *
 * The stop names the `.scope` unit systemd creates: `systemd-run --scope`
 * appends that suffix to {@link sessionScopeUnit}'s bare name, while
 * `systemctl stop` resolves a suffix-less name as a `.service` — never
 * loaded, so the stop exits 5 and the scope outlives the session. (Without a
 * background process the scope dies with its agent anyway, which is why only
 * a session that leaves one shows the difference.)
 *
 * It is a plain `stop`. `--collect` belongs to `systemctl start` and
 * `systemd-run`; `systemctl stop` rejects it on every systemd ("unrecognized
 * option", exit 1), so a stop carrying it stops nothing. It was carried from
 * 793b8b3b to 2026-12-26 on the theory that a stopped scope whose job failed
 * lingers in the failed list; a scope does not: its unit unloads with its
 * last process whatever that process's exit status, failed list included.
 *
 * @param options - the transport path, distro and unit name.
 * @returns the `wsl.exe --exec systemctl --user stop` argv.
 */
export function sessionScopeStopArgv({ wslPath, distro, unit }: {
  /** The `wsl.exe` path. */
  wslPath: string;
  /** The distro name; empty means the default distro. */
  distro: string;
  /** The bare unit name from {@link sessionScopeUnit}, exactly as it was started with. */
  unit: string;
}): string[] {
  return [
    wslPath,
    ...(distro.length > 0 ? ["-d", distro] : []),
    "--exec",
    "systemctl",
    "--user",
    "stop",
    `${unit}.scope`,
  ];
}

/**
 * `running` OR `degraded`: a user manager in `degraded` still lists and stops
 * units, and `is-system-running` exits 1 for it — a gate that only accepted a
 * zero exit never swept a degraded distro's stale scopes.
 */
export const USER_MANAGER_GATE = 'state=$(systemctl --user is-system-running 2>/dev/null || true)';

/**
 * The user-manager states a scope sweep runs under.
 */
export const USER_MANAGER_STATES = 'running|degraded';

/**
 * The processes whose presence in a `dsh-wsl-*.scope` cgroup means a live
 * owner: the shell agent, the native agent, or the `environment-wsl` daemon
 * (`node …/dsh-wsl/environment/…/daemon-N.js serve --stdio`). Only the first
 * two used to count, so the sweep read a healthy daemon's scope as stale and
 * stopped it from under a running session.
 */
export const SCOPE_LIVENESS_GREP = "grep -q -e 'wsl-agent.sh' -e 'dsh-wsl-agent' -e 'dsh-wsl/environment/'";

/**
 * The script the preflight runs inside the distro before the session runtime
 * is enabled. It answers one word so the host can map the answer to a remedy:
 *
 * - `ok` — systemd is PID 1, the user manager answers, `systemd-run` exists
 *   and the user lingers (a headless `wsl.exe --exec` has no login session).
 * - `no-systemd` — `/run/systemd/system` is absent (systemd is not PID 1).
 * - `no-user-manager` — `systemctl --user` does not report running/degraded.
 * - `no-systemd-run` — the `systemd-run` binary is missing.
 * - `no-linger` — the user manager would stop with the last session; the
 *   remedy is `loginctl enable-linger <user>`.
 *
 * `degraded` is accepted: a partially failed unit elsewhere does not make the
 * user manager unable to create a scope.
 *
 * @returns the shell script.
 */
export function sessionScopeProbeScript(): string {
  return [
    '[ -d /run/systemd/system ] || { echo no-systemd; exit 0; }',
    USER_MANAGER_GATE,
    'case "$state" in running|degraded) ;; *) echo no-user-manager; exit 0;; esac',
    'command -v systemd-run >/dev/null 2>&1 || { echo no-systemd-run; exit 0; }',
    'loginctl show-user "$(id -un)" -p Linger 2>/dev/null | grep -q "^Linger=yes$" || { echo no-linger; exit 0; }',
    "echo ok",
  ].join("\n");
}

/**
 * The script the session preflight runs to stop scopes a crashed app left
 * behind. A scope is stale when its cgroup has no agent process: the shell
 * `wsl-agent.sh` or the native `dsh-wsl-agent` is the liveness marker. A live
 * agent means another session still owns it, so it must not be stopped.
 * The script only lists `dsh-wsl-*.scope` units and only stops the ones it
 * can prove stale; if there is no user manager it exits 0 (the session
 * preflight reports that condition separately).
 *
 * Two checks keep a scope that is still starting from being swept: an
 * unreadable `cgroup.procs` says nothing (the cgroup may not exist yet), and
 * a unit younger than {@link SCOPE_STARTUP_GRACE_SECONDS} is left alone —
 * `systemd-run --scope` creates the unit before exec'ing the agent, so its
 * `cgroup.procs` is briefly empty. Only a scope older than that with no agent
 * in its cgroup is provably stale.
 *
 * @returns the shell script.
 */
export function sessionScopeSweepScript(): string {
  return [
    // Without a user manager (running or degraded) there is nothing to list.
    USER_MANAGER_GATE,
    `case "$state" in ${USER_MANAGER_STATES}) ;; *) exit 0;; esac`,
    "systemctl --user list-units 'dsh-wsl-*.scope' --all --plain --no-legend --no-pager 2>/dev/null | while read -r unit _; do",
    '  [ -n "$unit" ] || continue',
    '  cg=$(systemctl --user show -p ControlGroup --value "$unit" 2>/dev/null)',
    '  [ -n "$cg" ] || continue',
    '  [ -r "/sys/fs/cgroup$cg/cgroup.procs" ] || continue',
    '  started=$(systemctl --user show -p ActiveEnterTimestampMonotonic --value "$unit" 2>/dev/null)',
    '  case "$started" in ""|*[!0-9]*) continue;; esac',
    '  [ "$started" -gt 0 ] || continue',
    "  now=$(awk '{ printf \"%.0f\", $1 * 1000000 }' /proc/uptime 2>/dev/null) || continue",
    '  [ -n "$now" ] || continue',
    '  [ $((now - started)) -ge ' + String(SCOPE_STARTUP_GRACE_SECONDS * 1_000_000) + ' ] || continue',
    '  alive=0',
    '  while read -r pid; do',
    '    [ -n "$pid" ] || continue',
    `    if tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | ${SCOPE_LIVENESS_GREP}; then alive=1; break; fi`,
    '  done < "/sys/fs/cgroup$cg/cgroup.procs"',
    '  [ "$alive" -eq 1 ] || systemctl --user stop "$unit" >/dev/null 2>&1 || true',
    'done',
    'exit 0',
  ].join("\n");
}

/**
 * Map the preflight's answer to a user-facing refusal, or `null` when the
 * platform can host a session runtime. The probe prints one word (it always
 * exits 0 so the host reads a verdict, not a spawn error); an empty or unknown
 * answer is reported with whatever diagnostic the host captured.
 *
 * @param options - the probe output and the distro it ran in.
 * @returns the refusal with a remedy, or null.
 */
export function sessionScopeProblem({ output, distro }: {
  /** The probe's stdout, or the host error when it could not run. */
  output: { stdout: string, error?: string };
  /** The distro the probe ran in. */
  distro: string;
}): string | null {
  const word = output.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  switch (word) {
    case "ok":
      return null;
    case "no-systemd":
      return t("sessionScopeNoSystemd", { distro });
    case "no-user-manager":
      return t("sessionScopeNoUserManager", { distro });
    case "no-systemd-run":
      return t("sessionScopeNoSystemdRun", { distro });
    case "no-linger":
      return t("sessionScopeNoLinger", { distro });
    default:
      return t("sessionScopeUnknownAnswer", {
        distro,
        answer: word === "" ? "(nothing)" : `"${word}"`,
        errorSuffix: output.error === undefined ? "" : `: ${output.error}`,
      });
  }
}

/**
 * The host argv for the preflight probe.
 *
 * @param options - the transport path and distro.
 * @returns the `wsl.exe --exec sh -c <script>` argv.
 */
export function sessionScopeProbeArgv({ wslPath, distro }: {
  /** The `wsl.exe` path. */
  wslPath: string;
  /** The distro name; empty means the default distro. */
  distro: string;
}): string[] {
  return [
    wslPath,
    ...(distro.length > 0 ? ["-d", distro] : []),
    "--exec",
    "sh",
    "-c",
    sessionScopeProbeScript(),
  ];
}
