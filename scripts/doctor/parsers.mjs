/**
 * Pure configuration, INI, wsl.exe table, batch fact, peer version, and verdict
 * parsers shared across the doctor modules.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import * as semver from "semver";
import { isMap, isScalar, isSeq, parseDocument, stringify } from "yaml";
import { findPairDeep, findRowItem, scalarText } from "../yaml-scan.mjs";
import { effectiveMaskWindowsDrive } from "../../lib/policy-core.js";
import { socketIsolationProbeScript } from "../../lib/socket-isolation.js";
import { SCOPE_LIVENESS_GREP, USER_MANAGER_GATE, USER_MANAGER_STATES } from "../../lib/session-scope.js";
import { ROOT } from "./locale.mjs";

export { effectiveMaskWindowsDrive };

/**
 * Quote one value for interpolation into a `sh -c` body: single quotes keep
 * every metacharacter (`$`, backtick, `"`, whitespace) literal, and a
 * single quote inside the value is spelled `'\''`. A Windows user name or a
 * repository path with such a character used to break — or inject into —
 * the probe that read it.
 * @param {string} value - the value to quote.
 * @returns {string} the quoted spelling.
 */
export function shQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

// ── Peer-free inlining of peer-tainted helpers ────────────────────────────────
//
// The doctor must start even when the plugin's runtime is the thing that is
// broken (and when no `@deepseek-ai/dsh-*` peer dependency is installed beside
// it). `lib/index.js` and `lib/environment-wsl-core.js` pull `@deepseek-ai/*`
// peers at load time, while the helpers below are tiny and pure, so they are
// inlined here instead. Tests in `test/doctor.test.mjs` compare these copies
// against the lib exports (`src/provider-common.ts`, `src/environment-wsl-core.ts`)
// to pin them against drift.
//
// Inlined from `src/environment-wsl-core.ts`:
/** Upstream `dsh-exec-host/daemon.js` supported Node versions. */
export const DAEMON_NODE_RANGE = "^24.22.3 || >=26.13.1";
/** The pinned Node release the managed bootstrap installs. */
export const MANAGED_NODE_VERSION = "24.22.3";
/** The pinned ripgrep package release the managed bootstrap installs. */
export const MANAGED_RIPGREP_VERSION = "1.18.0";
const DAEMON_NODE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)/u;

/**
 * Check whether a `node -v` string satisfies `@deepseek-ai/dsh-exec-host/daemon.js`
 * (`^24.22.3 || >=26.13.1`).
 *
 * @param {string} version - raw stdout from `node -v` (with or without leading `v`).
 * @returns {boolean} true when the runtime satisfies the daemon requirement.
 */
export function isSupportedDaemonNode(version) {
  const match = DAEMON_NODE_SEMVER_RE.exec(version.trim());
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1);
  return major > 26;
}


/**
 * Check whether an `rg --version` first line reports ripgrep 14.0.0 or later.
 * Mirrors `isSupportedRipgrepVersion` from `src/environment-wsl-core.ts`.
 * @param {string} output - a `rg --version` first line.
 * @returns {boolean} true for ripgrep 14 or newer.
 */
export function isSupportedRipgrepVersion(output) {
  const line = String(output ?? "").split(/\r?\n/u).find((entry) => entry.trim().length > 0)?.trim() ?? "";
  const match = /^ripgrep\s+(\d+)\.(\d+)\.(\d+)/u.exec(line);
  if (match === null) return false;
  return Number(match[1]) >= 14;
}

/**
 * The path one distro sees for a host file. A POSIX host path (the doctor
 * running inside a distro) is returned as-is; a Windows drive path is
 * translated through the distro's automount root, so the Windows entry can
 * hand `wsl.exe` a script path the distro can actually read. Anything else
 * (a UNC root, an unreadable root) is undefined — the caller reports why
 * instead of passing a Windows path to `sh`.
 *
 * @param {string} hostPath - the path as this host names it.
 * @param {string} mountRoot - the distro's automount root (`/mnt` when unset).
 * @returns {string | undefined} the distro-side path, or undefined when it cannot be expressed.
 */
export function distroPath(hostPath, mountRoot) {
  if (hostPath.startsWith("/")) return hostPath;
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath);
  if (match === null) return undefined;
  const drive = (match[1] ?? "").toLowerCase();
  const rest = (match[2] ?? "").replace(/\\/g, "/");
  return `${mountRoot.replace(/\/+$/, "")}/${drive}/${rest}`;
}

/**
 * The host-volume verdict: the Windows drive holding the distro (the VHDX)
 * fails writes the moment it is full, even while the distro's own `df` looks
 * healthy, so this row answers that volume rather than the ext4 one.
 *
 * @param {number} freeBytes - bytes available to the current user.
 * @param {number} totalBytes - the volume's size.
 * @returns {{ status: "ok" | "warn" | "fail", detail: string, remedy: string | undefined }} the verdict.
 */
export function hostDiskVerdict(freeBytes, totalBytes) {
  const gib = (/** @type {number} */ bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  const detail = `${gib(freeBytes)} free of ${gib(totalBytes)}`;
  if (freeBytes < 2 * 1024 ** 3) {
    return {
      status: "fail",
      detail: `${detail} — the Windows volume holding the distro is nearly full; writes into the ext4 VHDX fail even when the distro's own df looks fine`,
      remedy: 'free space on that Windows volume, or move the distro ("wsl --export" then "wsl --import" to another drive); sparseVhd plus "wsl.exe --shutdown" reclaims deleted data',
    };
  }
  if (freeBytes < 5 * 1024 ** 3) {
    return {
      status: "warn",
      detail: `${detail} — plan a cleanup before writes start failing`,
      remedy: 'free space on the Windows volume holding the distro, or enable sparseVhd and "wsl.exe --shutdown" to shrink the VHDX',
    };
  }
  return { status: "ok", detail, remedy: undefined };
}

/**
 * Name the reason a bubblewrap profile failed, from the distro's own
 * unprivileged-user-namespace facts. bubblewrap's user namespace is granted by
 * the kernel; when it is withheld the read-only profile fails on a healthy
 * install, and every later confined command fails closed. Three knobs cover
 * the cases seen in the field, and each carries its own remedy because the
 * reinstall advice is actively wrong for all three:
 *
 *   - `apparmor_restrict_unprivileged_userns=1` — Ubuntu 23.10+ restricts the
 *     namespace to profiles that AppArmor allows;
 *   - `unprivileged_userns_clone=0` — the Debian-family sysctl that withholds
 *     it outright;
 *   - `max_user_namespaces=0` — the namespace limit itself is zeroed.
 *
 * An unreadable knob is not evidence: a fact the probe could not read is
 * skipped rather than reported as the cause.
 *
 * @param {Record<string, string>} facts - the batch facts (`USERNS*` keys).
 * @returns {{ detail: string, remedy: string }} the named cause and its remedy;
 *   empty strings when no known knob explains the failure.
 */
export function usernsBlocker(facts) {
  const value = (/** @type {string} */ key) => (facts[key] ?? "").trim();
  if (value("USERNS_APPARMOR") === "1") {
    return {
      detail: "kernel.apparmor_restrict_unprivileged_userns=1 blocks unprivileged user namespaces",
      remedy: 'sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or add an AppArmor profile for bwrap; the setting returns after a reboot unless it is in /etc/sysctl.d/ — see docs/LIMITATIONS.md',
    };
  }
  if (value("USERNS_CLONE") === "0") {
    return {
      detail: "kernel.unprivileged_userns_clone=0 disables unprivileged user namespaces",
      remedy: 'sudo sysctl -w kernel.unprivileged_userns_clone=1, and persist it in /etc/sysctl.d/ — reinstall the package instead and it fails the same way',
    };
  }
  const limit = value("USERNS");
  if (limit !== "" && Number(limit) === 0) {
    return {
      detail: "user.max_user_namespaces=0 leaves no user namespace to create",
      remedy: "sudo sysctl -w user.max_user_namespaces=63000, and persist it in /etc/sysctl.d/ — see docs/LIMITATIONS.md",
    };
  }
  return { detail: "", remedy: "" };
}

/**
 * The Windows-git trust verdict for the `\\wsl.localhost` share.
 *
 * Git's `safe.directory` accepts one path per entry, and only an entry that
 * names the share itself (with `*` standing for its children) makes every WSL
 * workspace trusted. A substring match over the raw entries — the check this
 * replaced — accepted anything mentioning the host, including a single
 * workspace path that leaves every other one untrusted. Git on Windows stores
 * that entry as `//wsl.localhost/*`, and recent versions may prefix it with
 * `%(prefix)/`, so both spellings are recognized; anything narrower does not
 * cover the share and is reported with the fix instead of passing.
 *
 * @param {string[]} entries - `git config --global --get-all safe.directory`.
 * @returns {{ status: "ok" | "warn", detail: string, remedy: string | undefined }} the verdict.
 */
export function gitTrustVerdict(entries) {
  const normalize = (/** @type {string} */ entry) => entry.trim().replace(/%\(prefix\)\/?/u, "").replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase();
  const coversShare = (/** @type {string} */ entry) => {
    const path = normalize(entry);
    // `//wsl.localhost/*` covers the share; a bare `//wsl.localhost` is
    // accepted too, because git treats the directory itself as trusted and
    // its children are reached through it.
    return path === "//wsl.localhost/*" || path === "//wsl.localhost";
  };
  if (entries.some(coversShare)) {
    return { status: "ok", detail: `the \\\\wsl.localhost share is whitelisted (${entries.length} entr${entries.length === 1 ? "y" : "ies"})`, remedy: undefined };
  }
  const narrowed = entries.filter((entry) => /wsl\.localhost/iu.test(entry));
  if (narrowed.length > 0) {
    return {
      status: "warn",
      detail: `Windows git trusts only ${narrowed.length} narrower path(s) under \\\\wsl.localhost, not the share — other WSL workspaces still degrade to file-tool edits`,
      remedy: 'on Windows: git config --global --add safe.directory "//wsl.localhost/*", then restart the app',
    };
  }
  return {
    status: "warn",
    detail: "Windows git does not trust the \\\\wsl.localhost share; WSL workspaces' change review silently degrades to file-tool edits",
    remedy: 'on Windows: git config --global --add safe.directory "//wsl.localhost/*", then restart the app',
  };
}

/**
 * Evaluate whether Git push/fetch authentication inside a confined distro
 * sandbox matches the active interop, socket, and `denyReads` stance.
 * @param {{
 *   helpers: readonly string[],
 *   sshState: string,
 *   interopVisibility: string,
 *   socketIsolation: string,
 *   maskWindowsDrive: boolean,
 *   denyReads: readonly string[],
 *   home: string,
 * }} input - gathered distro credential facts and effective policy.
 * @returns {{ status: "ok" | "warn" | "info", detail: string, remedy: string | undefined }} the verdict.
 */
export function gitCredentialsVerdict({
  helpers,
  sshState,
  interopVisibility,
  socketIsolation,
  maskWindowsDrive,
  denyReads,
  home,
}) {
  const cleanHelpers = helpers.map((line) => line.trim()).filter((line) => line.length > 0);
  const winHelper = cleanHelpers.find((helper) => /(?:\.exe(?:\s|$)|^\/mnt\/)/iu.test(helper));
  const confinedInterop = interopVisibility !== "visible" || socketIsolation === "strict" || maskWindowsDrive === true;
  if (winHelper !== undefined && confinedInterop) {
    return {
      status: "warn",
      detail: `Windows credential helper (${winHelper}) cannot be reached inside confined commands under ${interopVisibility} interop / ${socketIsolation} sockets`,
      remedy: 'configure a Linux-native credential helper in the distro (e.g. "gh auth setup-git" or libsecret/SSH), or run git push from the host/terminal',
    };
  }
  const normHome = home.trim().replace(/\/+$/u, "");
  const hidesSsh = denyReads.some((entry) => {
    const trimmed = entry.trim().replace(/\/+$/u, "");
    return trimmed === "~"
      || trimmed === "~/.ssh"
      || trimmed === "$HOME"
      || trimmed === "$HOME/.ssh"
      || (normHome.length > 0 && (trimmed === normHome || trimmed === `${normHome}/.ssh`));
  });
  if (sshState.includes("dir") && hidesSsh) {
    return {
      status: "warn",
      detail: "~/.ssh is present but hidden from confined commands by denyReads",
      remedy: "SSH keys stay protected (expected with denyReads); forward an SSH agent via SSH_AUTH_SOCK, use HTTPS credentials, or push from the host/terminal",
    };
  }
  if (cleanHelpers.length > 0 && sshState.length > 0 && sshState !== "none") {
    return {
      status: "ok",
      detail: `helper=${cleanHelpers.join(", ")}; ssh=${sshState}`,
      remedy: undefined,
    };
  }
  if (cleanHelpers.length > 0) {
    return {
      status: "ok",
      detail: `helper=${cleanHelpers.join(", ")}`,
      remedy: undefined,
    };
  }
  if (sshState.length > 0 && sshState !== "none") {
    return {
      status: "ok",
      detail: `ssh=${sshState}`,
      remedy: undefined,
    };
  }
  return {
    status: "info",
    detail: "no git credential helper or ~/.ssh directory detected (HTTPS pushes may fail non-interactively)",
    remedy: undefined,
  };
}

/** The package families the install remedies know, in probe order. */
const FAMILIES = ["apt-get", "dnf", "pacman", "zypper", "apk"];
/** The package names the plugin uses, per family. */
export const PACKAGES = "bubblewrap git ripgrep inotify-tools";
/** The one package a sandbox-only install needs (`--install-only`). */
export const BWRAP_PACKAGE = "bubblewrap";
/**
 * One install command per family; `zypper` spells its non-interactive flag
 * differently. apt refreshes its package index first — a freshly installed
 * Debian or Ubuntu has none, and `install` alone answers `E: Unable to locate
 * package` — and pacman takes `-S`, not `-Sy`: refreshing the index without
 * upgrading the system is the partial-upgrade form Arch advises against.
 * The commands run through `sh -c`, so apt's `&&` is the distro's to read.
 */
export const INSTALL = /** @type {Record<string, string>} */ ({
  "apt-get": `apt-get update -qq && apt-get install -y --no-install-recommends ${PACKAGES}`,
  dnf: `dnf install -y ${PACKAGES}`,
  pacman: `pacman -S --noconfirm --needed ${PACKAGES}`,
  zypper: `zypper --non-interactive install ${PACKAGES}`,
  apk: `apk add --no-cache ${PACKAGES}`,
});
/** The bubblewrap-only install commands used by the panel's narrow install action. */
export const INSTALL_BWRAP = /** @type {Record<string, string>} */ ({
  "apt-get": `apt-get update -qq && apt-get install -y --no-install-recommends ${BWRAP_PACKAGE}`,
  dnf: `dnf install -y ${BWRAP_PACKAGE}`,
  pacman: `pacman -S --noconfirm --needed ${BWRAP_PACKAGE}`,
  zypper: `zypper --non-interactive install ${BWRAP_PACKAGE}`,
  apk: `apk add --no-cache ${BWRAP_PACKAGE}`,
});
/** The one package the shell agent needs beyond the generic set: GNU find. */
export const FINDUTILS = /** @type {Record<string, string>} */ ({
  "apt-get": "apt-get install -y findutils",
  dnf: "dnf install -y findutils",
  pacman: "pacman -S --noconfirm findutils",
  zypper: "zypper --non-interactive install findutils",
  apk: "apk add --no-cache findutils",
});
/**
 * The read-only stale-scope report; `--fix` runs the shipped sweep instead.
 * Exported for the test that runs it against a fake `systemctl`.
 */
export const STALE_SCOPE_REPORT = [
  // `running` or `degraded` only: a degraded user manager still lists units,
  // and `is-system-running` exits 1 for it.
  USER_MANAGER_GATE,
  `case "$state" in ${USER_MANAGER_STATES}) ;; *) echo none; exit 0;; esac`,
  "systemctl --user list-units 'dsh-wsl-*.scope' --all --plain --no-legend --no-pager 2>/dev/null | while read -r unit _; do",
  '  [ -n "$unit" ] || continue',
  '  cg=$(systemctl --user show -p ControlGroup --value "$unit" 2>/dev/null)',
  "  alive=0",
  '  pids=""',
  '  if [ -n "$cg" ] && [ -r "/sys/fs/cgroup$cg/cgroup.procs" ]; then',
  '    while read -r pid; do',
  // WSL's own cgroup for non-systemd sessions lists a `0` no process owns;
  // reading its cmdline is noise on stderr, not a finding.
  '      case "$pid" in ""|0|*[!0-9]*) continue ;; esac',
      `      if tr '\\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | ${SCOPE_LIVENESS_GREP}; then alive=1; pids="$pids $pid"; fi`,
  '    done < "/sys/fs/cgroup$cg/cgroup.procs"',
  "  fi",
  '  echo "$unit $([ "$alive" -eq 1 ] && echo active || echo stale) pids:${pids:-none}"',
  "done",
].join("\n");
/** The agent-cache inventory: one `state digest` line per cached binary. */
export const CACHE_REPORT = [
  'd="$HOME/.local/lib/dsh-wsl/agent"',
  '[ -d "$d" ] || { echo none; exit 0; }',
  'for f in "$d"/*/dsh-wsl-agent; do',
  "  [ -e \"$f\" ] || continue",
  '  name=$(basename "$(dirname "$f")")',
  // The cache is content-addressed: only a 64-hex directory name is an agent
  // entry. A stray directory (a probe fixture, a hand-made copy) is not, and
  // must not turn into a cache warning the user cannot explain.
  '  printf "%s" "$name" | grep -Eq "^[0-9a-f]{64}$" || continue',
  '  if [ ! -x "$f" ]; then echo "noexec $f"; continue; fi',
  '  if command -v timeout >/dev/null 2>&1; then',
  '    if timeout 3 "$f" </dev/null >/dev/null 2>&1; then echo "exec $f"; else echo "broken $f"; fi',
  '  else',
  '    if "$f" </dev/null >/dev/null 2>&1; then echo "exec $f"; else echo "broken $f"; fi',
  '  fi',
  "done",
].join("\n");

/**
 * Which probe groups a composed batch carries. Every flag is the caller's
 * section gate already folded with the config-aware conditions (`sandbox`
 * means "sandbox wanted AND the effective configuration enables it"), so the
 * composers stay pure string builders.
 * @typedef {object} BatchInclude
 * @property {boolean} sandbox - the bubblewrap path/usability and socket-facts probes.
 * @property {boolean} session - the PID-1 and systemd-run probes in batch A;
 *   the user-manager, linger and scope probes in batch B.
 * @property {boolean} conf - the binfmt probe.
 * @property {boolean} net - the resolv.conf and DNS probes.
 * @property {boolean} host - the optional-tools probe.
 * @property {boolean} agent - the architecture, cache and home probes in
 *   batch A; the agent-script readability probe in batch B.
 */

/** How long one DNS lookup may take inside the batch: a query parked on a dead resolver otherwise holds every later fact hostage until the transport deadline. */
const DNS_TIMEOUT_S = 5;
/** How long one systemd-class command may take inside batch B. `systemctl --user` against a half-booted user manager can sit far longer than the answer is worth. */
const SYSTEMD_TIMEOUT_S = 10;
/** Wraps one command in the distro's `timeout` when it has one, so a hung command costs its own slice instead of the whole batch.
 * @param {string} seconds - the timeout, in seconds.
 * @param {string} command - the command line to wrap.
 * @returns {string} the guarded command. */
const withTimeout = (seconds, command) => `if command -v timeout >/dev/null 2>&1; then timeout ${seconds} ${command}; else ${command}; fi`;

/**
 * The names `distro.dns` resolves, in the order a failure hurts: the mirror
 * family the bootstrap installs from, the git host a clone needs, the host
 * the managed Node release is downloaded from. The npm registry is not among
 * them — the style gate keeps that host out of runtime and doctor code. The
 * batch answers them as the fact keys `DNS`, `DNS_GITHUB` and `DNS_NODE`, in
 * this order.
 */
export const DNS_PROBE_NAMES = Object.freeze(["deb.debian.org", "github.com", "nodejs.org"]);

/** The fact key each probe name's first answer line rides in, by the same index as `DNS_PROBE_NAMES`. */
const DNS_FACT_KEYS = Object.freeze(["DNS", "DNS_GITHUB", "DNS_NODE"]);

/**
 * Whether a resolved address can only be the distro itself: an IPv4 or IPv6
 * loopback (a hosts entry redirecting the name, or a proxy's local listener)
 * or the unspecified address (a hosts blocklist line). An IPv4-mapped IPv6
 * spelling counts as its IPv4 address; everything else is a routable answer,
 * a fake-IP range (198.18.0.0/15) and link-local addresses included.
 * @param {string} address - the first field of a `getent hosts` answer.
 * @returns {boolean} whether the answer names no other machine.
 */
export function isLoopbackOrUnspecified(address) {
  const bare = address.trim().toLowerCase().replace(/^\[([^\]]*)\]$/u, "$1").replace(/^::ffff:/u, "");
  return bare === "::" || bare === "::1" || bare === "0.0.0.0" || /^127\./u.test(bare);
}

/**
 * Read the first-run name answers out of the batch facts. A name whose fact is
 * missing or empty is unresolved — as is every name behind a probe name that
 * did not answer, because the batch runs the extra probes only after the
 * probe name has answered.
 * @param {Record<string, string>} facts - the parsed batch facts.
 * @returns {{ answers: Array<{ name: string, address: string }>, redirected: Array<{ name: string, address: string }>, unresolved: string[] }} the answers in probe order, the ones that point at the distro itself, and the names with no answer.
 */
export function judgeDnsAnswers(facts) {
  /** @type {Array<{ name: string, address: string }>} */
  const answers = [];
  /** @type {string[]} */
  const unresolved = [];
  DNS_PROBE_NAMES.forEach((name, index) => {
    const line = (facts[/** @type {string} */ (DNS_FACT_KEYS[index])] ?? "").trim();
    if (line.length === 0) {
      unresolved.push(name);
      return;
    }
    answers.push({ name, address: line.split(/\s+/)[0] ?? "" });
  });
  return { answers, redirected: answers.filter((answer) => isLoopbackOrUnspecified(answer.address)), unresolved };
}

/**
 * The pure-read batch: one `wsl.exe` spawn answers every fact that cannot
 * hang, each emitter producing one `KEY=value` line. Multiline readings ride
 * base64 (`*_B64`), and every emitter is guarded so one failing command costs
 * its own key, not the batch.
 * @param {BatchInclude} include - the probe groups to emit.
 * @returns {string} the `sh -c` body.
 */
export function composeBatch(include) {
  /** @type {string[]} */
  const lines = [
    "printf 'DSHBATCH=ok\\n'",
    `s=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f7); [ -n "$s" ] || s=$SHELL; printf 'SH=%s\\nHM=%s\\n' "$s" "$HOME"`,
    `printf 'FAMILY=%s\\n' "$(for f in ${FAMILIES.join(" ")}; do command -v "$f" >/dev/null 2>&1 && { printf %s "$f"; exit 0; }; done; printf unknown)"`,
    `printf 'DF=%s\\n' "$(df -Pm / 2>/dev/null | sed -n '2p')"`,
    `printf 'DATE=%s\\n' "$(date +%s 2>/dev/null)"`,
    `printf 'CONF_B64=%s\\n' "$(cat /etc/wsl.conf 2>/dev/null | base64 | tr -d '\\n')"`,
  ];
  if (include.sandbox) {
    lines.push(
      `printf 'BWRAP=%s\\n' "$(command -v bwrap 2>/dev/null)"`,
      `printf 'BWTEST=%s\\n' "$(bwrap --ro-bind / / -- true >/dev/null 2>&1 && printf ok || printf no)"`,
      // The root cause behind a failed `BWTEST`: bubblewrap needs an
      // unprivileged user namespace, and a kernel can withhold it in three
      // ways. Each fact is a plain file read that cannot hang, answered in the
      // same spawn so the diagnosis costs no extra process. `apparmor` is the
      // Ubuntu 23.10+ restriction; `clone` is the Debian-family sysctl; the
      // empty string means the knob does not exist on this kernel.
      `printf 'USERNS=%s\\n' "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null)"`,
      `printf 'USERNS_CLONE=%s\\n' "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null)"`,
      `printf 'USERNS_APPARMOR=%s\\n' "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)"`,
      `printf 'SOCK_B64=%s\\n' "$( { ${socketIsolationProbeScript()} ; } 2>/dev/null | base64 | tr -d '\\n' )"`,
    );
  }
  if (include.session) {
    lines.push(
      `printf 'PID1=%s\\n' "$(if [ -d /run/systemd/system ]; then printf 'systemd %s' "$(cat /proc/1/comm 2>/dev/null)"; else printf 'none %s' "$(cat /proc/1/comm 2>/dev/null)"; fi)"`,
      `printf 'SYSTEMD_RUN=%s\\n' "$(command -v systemd-run 2>/dev/null)"`,
    );
  }
  if (include.conf) {
    lines.push(`printf 'BINFMT=%s\\n' "$([ -e /proc/sys/fs/binfmt_misc/WSLInterop ] && printf yes || printf no)"`);
  }
  if (include.net) {
    lines.push(`printf 'RESOLV=%s\\n' "$(wc -c < /etc/resolv.conf 2>/dev/null || printf 0)"`);
    // The probe name, then the two names the first run cannot do without. A
    // hosts entry that points one of them at the distro itself answers "the
    // network is broken" for a resolver that works, so `distro.dns` judges
    // these answers by address class. The extra probes sit behind the first
    // answer: a dead resolver then pays one timeout, not three.
    lines.push(`d="$( ${withTimeout(String(DNS_TIMEOUT_S), "getent hosts deb.debian.org 2>/dev/null")} | head -n 1 )"; printf 'DNS=%s\\n' "$d"`);
    lines.push(`if [ -n "$d" ]; then printf 'DNS_GITHUB=%s\\n' "$( ${withTimeout(String(DNS_TIMEOUT_S), "getent hosts github.com 2>/dev/null")} | head -n 1 )"; printf 'DNS_NODE=%s\\n' "$( ${withTimeout(String(DNS_TIMEOUT_S), "getent hosts nodejs.org 2>/dev/null")} | head -n 1 )"; fi`);
  }
  if (include.host) {
    lines.push(`printf 'TOOLS_B64=%s\\n' "$(for t in rg git inotifywait; do if p=$(command -v "$t" 2>/dev/null); then v=""; if [ "$t" = rg ]; then v=$("$p" --version 2>/dev/null | head -n 1); fi; printf 'found %s %s\\t%s\\n' "$t" "$p" "$v"; else printf 'missing %s\\n' "$t"; fi; done | base64 | tr -d '\\n')"`);
    lines.push(`printf 'NODE_VER=%s\\n' "$(node -v 2>/dev/null || true)"`);
    lines.push(`printf 'GIT_CRED_B64=%s\\n' "$(git config --get-all credential.helper 2>/dev/null | base64 | tr -d '\\n')"`);
    lines.push(`printf 'SSH_STATE=%s\\n' "$(s=none; [ -d "$HOME/.ssh" ] && s=dir; [ -n "\${SSH_AUTH_SOCK:-}" ] && [ -S "$SSH_AUTH_SOCK" ] && s="\${s}+sock"; printf %s "$s")"`);
  }
  if (include.agent) {
    lines.push(
      `printf 'ARCH=%s\\n' "$(uname -m 2>/dev/null)"`,
      `printf 'CACHE_B64=%s\\n' "$( { ${CACHE_REPORT} ; } 2>/dev/null | base64 | tr -d '\\n' )"`,
      `printf 'HOMEEXEC=%s\\n' "$(d=$(mktemp -d "$HOME/.dsh-doctor-XXXXXXXX" 2>/dev/null) || { printf nowrite; exit 0; }; trap 'rm -rf "\${d:-}" 2>/dev/null || :' EXIT; printf '#!/bin/sh\\n' > "$d/x" && chmod 755 "$d/x" && "$d/x" >/dev/null 2>&1 && printf ok || printf noexec; rm -rf "$d")"`,
    );
  }
  return lines.join("\n");
}

/**
 * The systemd-class batch: the commands that talk to the user manager each
 * ride their own `timeout`, in a spawn of their own so a wedged manager
 * cannot hold the pure-read batch's facts hostage. It runs AFTER batch A
 * because the agent-script readability probe needs the automount root the
 * conf read produced.
 * @param {BatchInclude} include - the probe groups to emit.
 * @param {string} agentReadPath - the agent script as a Linux path inside the distro; empty emits nothing.
 * @returns {string} the `sh -c` body.
 */
export function composeSystemdBatch(include, agentReadPath) {
  /** @type {string[]} */
  const lines = ["printf 'DSHBATCHB=ok\\n'"];
  if (include.session) {
    lines.push(
      `printf 'USER=%s\\n' "$( ${withTimeout(String(SYSTEMD_TIMEOUT_S), "systemctl --user is-system-running 2>/dev/null")} || true )"`,
      `printf 'LINGER=%s\\n' "$( ${withTimeout(String(SYSTEMD_TIMEOUT_S), `loginctl show-user "$(id -un)" -p Linger 2>/dev/null`)} || true )"`,
      `printf 'SCOPES_B64=%s\\n' "$( { ${STALE_SCOPE_REPORT} ; } 2>/dev/null | base64 | tr -d '\\n' )"`,
    );
  }
  if (include.agent && agentReadPath.length > 0) {
    lines.push(`printf 'AGENT_READ=%s\\n' "$([ -f ${shQuote(agentReadPath)} ] && printf yes || printf no)"`);
  }
  return lines.join("\n");
}

/**
 * Reads one composed batch's `KEY=value` lines. Values of `*_B64` keys are
 * decoded from base64; unknown or malformed lines are ignored, and a missing
 * key simply stays absent — every consumer treats absence the way it treated
 * a failed standalone probe before the batches.
 * @param {string} stdout - the batch's stdout.
 * @returns {Record<string, string>} the facts, multiline values decoded.
 */
export function parseBatchFacts(stdout) {
  /** @type {Record<string, string>} */
  const facts = {};
  for (const line of String(stdout).replace(/\0/g, "").split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    facts[key] = key.endsWith("_B64") ? Buffer.from(value, "base64").toString("utf8") : value;
  }
  return facts;
}

/**
 * One check result.
 * @typedef {object} Check
 * @property {string} id - stable dotted id.
 * @property {"ok"|"warn"|"fail"|"info"|"skipped"|"unknown"} status - the verdict.
 *   `unknown` marks a read the transport could not vouch for (a wsl.exe flake
 *   that survived one retry): it never blocks, and it never feeds a config
 *   verdict — a flaked read of `wsl.conf` must not report the file broken.
 * @property {string} title - what was checked.
 * @property {string} [detail] - the evidence.
 * @property {string} [remedy] - a copy-paste next step when not ok.
 * @property {string} [distro] - the distro the check ran against (distro-scoped checks only).
 * @property {boolean} [blocksFirstCommand] - whether a `fail` here blocks the first command (stamped by `report()`: true for every `fail`; config-awareness downgrades statuses rather than keeping a per-id exception table).
 */

/** The check sections a scoped run can select, in the order the tool names them. */
export const SECTIONS = ["host", "sandbox", "session", "conf", "net", "agent"];

/**
 * The section one check id belongs to — the single mapping the CLI's
 * `--sections` filter and the `wsl_doctor` tool's per-section summary both
 * read, so a tool digest and the report can never disagree about where a
 * check lives. `host` is the default: the cheap environment basics every
 * scoped run still probes.
 * @param {string} id - the check id.
 * @returns {"host"|"sandbox"|"session"|"conf"|"net"|"agent"} the section.
 */
export function sectionOf(id) {
  if (id.startsWith("sandbox.") || id === "functional.sandbox") return "sandbox";
  if (id.startsWith("session.") || id === "runtime.scopes" || id === "distro.wsl-conf-boot") return "session";
  if (id.startsWith("config.") || id === "distro.wsl-conf-interop" || id === "distro.wsl-conf-automount") return "conf";
  if (id === "distro.dns") return "net";
  if (id.startsWith("agent.") || id === "functional.exec" || id === "functional.fs" || id === "functional.native") return "agent";
  return "host";
}

/** The sections a `--quick` run selects: first-command prerequisites only. */
export const QUICK_SECTIONS = ["host", "session", "sandbox"];

/**
 * The effective configuration the blocking verdict answers under.
 * @typedef {object} EffectiveConfig
 * @property {string} distro - `auto`, `default` or a pinned distro name.
 * @property {string} sessionSandbox - `true`, `false` or `auto`.
 * @property {string} agentBackend - `auto`, `native` or `shell`.
 * @property {string} sandbox - the fs-routing confinement stance.
 * @property {string} maskWindowsDrive - the drive-masking stance (when `interopVisibility` is unset).
 * @property {string} interopVisibility - the one-key stance (`""` unset, `visible`, `masked` or `disabled`); when set it takes precedence over `maskWindowsDrive`.
 * @property {string[]} writableRoots - the `wsl-shell` row's extra `workspace-write` grants (the command plane).
 * @property {string[]} writableRootsFs - the `wsl-fs` row's grants; the two rows must agree.
 * @property {string[] | undefined} [writableRootsSandbox] - the optional `sandbox-wsl` row's grants when configured.
 * @property {Record<string, string[]> | undefined} [writableRootsByDistro] - the `wsl-shell` row's per-distro overrides of `writableRoots`; an entry (even `[]`) replaces the shared list for that distro.
 * @property {Record<string, string[]> | undefined} [writableRootsFsByDistro] - the `wsl-fs` row's per-distro overrides.
 * @property {Record<string, string[]> | undefined} [writableRootsSandboxByDistro] - the optional `sandbox-wsl` row's per-distro overrides.
 * @property {string[]} denyReads - the `wsl-shell` row's hidden paths (command plane).
 * @property {string[]} denyReadsFs - the `wsl-fs` row's hidden paths (file tools).
 * @property {string[]} denyReadsSubprocess - the `subprocess-wsl` row's hidden paths (search).
 * @property {string[] | undefined} [denyReadsSandbox] - the optional `sandbox-wsl` row's hidden paths when configured.
 * @property {string} socketIsolation - the command/write rows' socket stance (`off`, `session-bus` or `strict`).
 * @property {string} source - where the values came from.
 * @property {string[]} overrides - the profile layers that changed keys, "`<name>`: `<keys>`".
 */

/**

/** How much of a failed command's output a fix row quotes. */
const OUTPUT_TAIL = 300;

/**
 * The end of a failed command's output, for a fix row that says why it failed.
 *
 * `run()` captures output and prints none of it, so a row that said "see the
 * output above" pointed at output nobody could see; the tail rides the row.
 *
 * @param {{ stdout: string, stderr: string }} answer - the capture.
 * @returns {string} ` (last output: "…")`, or an empty string when there was no output.
 */
export function outputTail(answer) {
  const text = `${answer.stdout}\n${answer.stderr}`.replace(/\s+/g, " ").trim();
  if (text.length === 0) return "";
  return ` (last output: "${text.length > OUTPUT_TAIL ? `…${text.slice(-OUTPUT_TAIL)}` : text}")`;
}

/**
 * wsl.exe's own error class in a capture (`Wsl/Service/WSAETIMEDOUT` and the
 * like). The sentence around it is localized and long, the class is neither.
 * @param {string} text - the capture's output.
 * @returns {string | undefined} the class, when there is one.
 */
export function wslErrorClass(text) {
  return /\bWsl\/[A-Za-z]+\/[A-Za-z0-9_]+/i.exec(text)?.[0];
}

/**
 * Parse `wsl.exe -l -v`'s table. The state column is localized, so only the
 * shape is trusted: `NAME[*] <state> <version>` — with the default marker
 * BEFORE the name on WSL 3.x (`* ubuntu`) and after it on 2.x (`ubuntu*`).
 * The version digit is what `distro.wsl-mode` classifies.
 * @param {string} stdout - the command's output, nulls stripped.
 * @returns {Array<{ name: string, isDefault: boolean, version: string }>} one entry per table row; the header drops out by shape.
 */
export function parseWslVerbose(stdout) {
  /** @type {Array<{ name: string, isDefault: boolean, version: string }>} */
  const entries = [];
  // Some wsl.exe builds write UTF-16LE, which arrives with NUL bytes between
  // every character; strip them before tokenizing. The default marker also
  // appears both as `* name` and `name*`, and may arrive glued to the name.
  const text = String(stdout).replace(/\0/g, "");
  for (const rawLine of text.split(/\r?\n/)) {
    let rest = rawLine.trim();
    let isDefault = false;
    if (rest.startsWith("*")) {
      isDefault = true;
      rest = rest.slice(1).trimStart();
    }
    const match = /^(\S+?)(\*)?\s+\S+\s+(\d+)\s*$/.exec(rest);
    if (match === null) continue;
    const columns = /** @type {RegExpExecArray} */ (match);
    const name = (columns[1] ?? "").replace(/^\*+/, "").replace(/\*+$/, "");
    if (name.length === 0) continue;
    entries.push({
      name,
      isDefault: isDefault || columns[2] === "*",
      version: columns[3] ?? "",
    });
  }
  return entries;
}

/**
 * The `[wsl2]` keys the `.wslconfig` validator knows; anything else is reported as ignored by WSL.
 * The list follows the settings table at learn.microsoft.com/windows/wsl/wsl-config
 * (read 2026-12-19); `pageReporting` and `earlyBootLogging` stay because older
 * WSL builds accepted them. A key missing here is a false "WSL ignores it".
 */
const WSLCONFIG_KEYS = new Set([
  "kernel", "kernelModules", "kernelCommandLine", "memory", "processors", "swap", "swapFile", "pageReporting",
  "localhostForwarding", "nestedVirtualization", "guiApplications", "debugConsole", "debugConsoleLogFile",
  "earlyBootLogging", "vmIdleTimeout", "safeMode", "defaultVhdSize", "networkingMode", "dnsProxy", "dnsTunneling",
  "firewall", "autoProxy", "maxCrashDumpCount", "virtiofs", "kernelDebugPort", "gpuSupport", "systemDistro",
  "telemetry", "kernelBootTimeout", "distributionStartTimeout", "mountDeviceTimeout", "crashDumpFolder",
  "loadDefaultKernelModules", "loadKernelModules", "isolateDistroCgroup",
]);
/** The `[experimental]` keys the validator knows. */
const WSLCONFIG_EXPERIMENTAL_KEYS = new Set(["sparseVhd", "autoMemoryReclaim", "hostAddressLoopback", "guiApplications", "bestEffortDnsParsing", "dnsTunnelingIpAddress", "initialAutoProxyTimeout", "ignoredPorts"]);
/** The `[general]` keys the validator knows. */
const WSLCONFIG_GENERAL_KEYS = new Set(["instanceIdleTimeout", "distributionInstallPath"]);
/**
 * The modes `networkingMode` takes. WSL answers a value outside this set with
 * NAT and no message. `bridged` is deprecated and `virtioproxy` the former
 * name of `consomme`; both stay accepted so neither is a false alarm.
 */
const WSL_NETWORKING_MODES = new Set(["none", "nat", "bridged", "mirrored", "consomme", "virtioproxy"]);

/**
 * Byte-parse one WSL size scalar ("4GB", "512MB", "8368805888", "0").
 * @param {string} value - the raw scalar.
 * @returns {number | undefined} the size in bytes, or undefined when the shape is not a size.
 */
export function parseWslSize(value) {
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?$/i.exec(value.trim());
  if (match === null) return undefined;
  const columns = /** @type {RegExpExecArray} */ (match);
  const scale = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4 }[(columns[2] ?? "b").toLowerCase()] ?? 1;
  return Math.round(Number(columns[1] ?? 0) * scale);
}

/**
 * Parse and validate `%USERPROFILE%\.wslconfig`. WSL **silently ignores** a
 * malformed file and unknown keys, so this parser is the only place the trap
 * gets named; known keys with semantic hazards (no memory, tiny memory, the
 * localhost forwarding the port survey depends on) are called out with their
 * consequence. Findings are warnings, never blockers — the file degrades
 * advice, not the first command.
 * @param {string} text - the file's text.
 * @returns {{ problems: string[], keyCount: number }} the findings, each naming its line.
 */
export function parseWslConfig(text) {
  /** @type {string[]} */
  const problems = [];
  let keyCount = 0;
  let section = "";
  for (const [index, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const heading = /^\[(.+)\]$/.exec(line);
    if (heading !== null) {
      section = (/** @type {RegExpExecArray} */ (heading)[1] ?? "").trim().toLowerCase();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) {
      problems.push(`line ${index + 1} is not "key = value" — WSL silently ignores a malformed file`);
      continue;
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    keyCount += 1;
    const known = section === "wsl2" ? WSLCONFIG_KEYS : section === "experimental" ? WSLCONFIG_EXPERIMENTAL_KEYS : section === "general" ? WSLCONFIG_GENERAL_KEYS : null;
    if (known === null) {
      problems.push(`line ${index + 1}: unknown section [${section}] — WSL ignores it`);
      continue;
    }
    if (!known.has(key)) {
      problems.push(`line ${index + 1}: unknown key "${key}" in [${section}] — WSL ignores it`);
      continue;
    }
    if ((key === "memory" || key === "swap") && section === "wsl2") {
      const bytes = parseWslSize(value);
      if (bytes === undefined) problems.push(`line ${index + 1}: ${key}="${value}" is not a size (expect 4GB, 512MB, …)`);
      else if (key === "memory" && bytes === 0) problems.push(`line ${index + 1}: memory=0 — the VM gets no memory and every distro misbehaves`);
      else if (key === "memory" && bytes < 512 * 1024 * 1024) problems.push(`line ${index + 1}: memory="${value}" is below 512MB — the VM will thrash or OOM`);
    }
    if (key === "localhostForwarding" && section === "wsl2" && value === "false") {
      problems.push(`line ${index + 1}: localhostForwarding=false — the port survey's http://localhost:<port> URLs will not resolve on the Windows side`);
    }
    if (key === "networkingMode" && section === "wsl2" && !WSL_NETWORKING_MODES.has(value.toLowerCase())) {
      problems.push(`line ${index + 1}: networkingMode="${value}" is not one of none, nat, mirrored, consomme — WSL silently uses NAT`);
    }
  }
  return { problems, keyCount };
}

/**
 * The networking mode `.wslconfig` asks for, as WSL reads it: the `[wsl2]`
 * key's value, lowercased, or "" when the file sets none (NAT is then the
 * default) or sets it under another section. The value comes back as
 * written — `parseWslConfig` is what flags a spelling WSL would not know.
 * @param {string} text - the file's text.
 * @returns {string} the mode, trimmed and lowercased.
 */
export function wslConfigNetworkingMode(text) {
  return (parseIni(text).wsl2?.networkingmode ?? "").trim().toLowerCase();
}

/**
 * Parse an INI-shaped file (`wsl.conf` and `.wslconfig` share the shape) into
 * sections. Section and key names are lowercased for lookup; the last value
 * per key wins; comment lines and lines without `=` are skipped.
 * @param {string} text - the file's text.
 * @returns {Record<string, Record<string, string>>} the sections, keyed by their lowercase name.
 */
export function parseIni(text) {
  /** @type {Record<string, Record<string, string>>} */
  const sections = {};
  let current = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    const heading = /^\[(.+)\]$/.exec(line);
    if (heading !== null) {
      current = (/** @type {RegExpExecArray} */ (heading)[1] ?? "").trim().toLowerCase();
      sections[current] ??= {};
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const section = sections[current] ?? (sections[current] = {});
    section[line.slice(0, eq).trim().toLowerCase()] = line.slice(eq + 1).trim();
  }
  return sections;
}

/**
 * Parse one YAML patch/row block through the `yaml` Document API. Syntax
 * errors make the layer unreadable (undefined), so doctor ignores it and keeps
 * its conservative defaults; unresolved application tags such as `!!js` are
 * only warnings and do not reject the document.
 * @param {string} text - the YAML source.
 * @returns {ReturnType<typeof parseDocument> | undefined} the document, or undefined when unreadable.
 */
function parseDoctorYaml(text) {
  try {
    const doc = parseDocument(String(text).replace(/\0/g, "").replace(/\r\n/gu, "\n"), { prettyErrors: true });
    if (doc.errors.length > 0) return undefined;
    return doc;
  } catch {
    return undefined;
  }
}

/**
 * Parse a row block string into its root node.
 * @param {string} block - the YAML text.
 * @returns {unknown} the root node, or undefined when unreadable.
 */
function parseBlockContents(block) {
  return parseDoctorYaml(block)?.contents;
}

/**
 * One key's scalar value as text.
 * @param {unknown} node - a row/block YAML node.
 * @param {string} key - the YAML key.
 * @returns {string | undefined} the scalar, or undefined when unset.
 */
function rowKeyFromNode(node, key) {
  const pair = findPairDeep(node, key);
  if (pair === undefined) return undefined;
  const value = pair.value;
  if (value === null || value === undefined) return undefined;
  if (isScalar(value)) return scalarText(value);
  return stringify(value).trim();
}

/**
 * One key's list value from the YAML node. Both flow and block sequences are
 * sequences; a scalar stays a one-item list so a mistaken single value still
 * reaches validation instead of disappearing.
 * @param {unknown} node - a row/block YAML node.
 * @param {string} key - the YAML key.
 * @returns {string[] | undefined} the items (`[]` for an empty list), or undefined when unset.
 */
function rowListFromNode(node, key) {
  const pair = findPairDeep(node, key);
  if (pair === undefined) return undefined;
  const value = pair.value;
  if (value === null || value === undefined) return [];
  if (isScalar(value)) {
    const text = scalarText(value);
    return text === undefined || text.length === 0 ? [] : [text];
  }
  if (isSeq(value)) {
    /** @type {string[]} */
    const items = [];
    for (const item of value.items) {
      if (isScalar(item)) {
        const text = scalarText(item);
        if (text === undefined || text.trim().length === 0) continue;
        items.push(text);
      } else if (item !== null && item !== undefined) {
        const text = stringify(item).trim();
        if (text.length > 0) items.push(text);
      }
    }
    return items;
  }
  return [stringify(value).trim()];
}

/**
 * Read and validate `writableRootsByDistro` from a YAML node.
 * @param {unknown} node - a row/block YAML node.
 * @returns {Record<string, string[]> | undefined} the overrides, or undefined when absent or unusable.
 */
function rowRootsByDistroFromNode(node) {
  const pair = findPairDeep(node, "writableRootsByDistro");
  if (pair === undefined) return undefined;
  const value = pair.value;
  if (!isMap(value)) return undefined;
  /** @type {Record<string, string[]>} */
  const overrides = {};
  for (const entry of value.items) {
    const distro = scalarText(entry.key);
    if (distro === undefined || distro.length === 0 || distro.length > MAX_DISTRO_KEY_LENGTH || !DISTRO_KEY_RE.test(distro)) return undefined;
    if (!isSeq(entry.value)) return undefined;
    /** @type {string[]} */
    const values = [];
    for (const item of entry.value.items) {
      if (!isScalar(item) || typeof item.value !== "string") return undefined;
      values.push(item.value);
    }
    overrides[distro] = values;
  }
  return overrides;
}

/**
 * The text of one patch row (`- id: <rowId>` down to the next row at the same
 * or shallower indent). The row is located through the YAML document, then
 * returned with its original formatting and comments intact.
 * @param {string} text - the patch file's text.
 * @param {string} rowId - the row id to extract.
 * @returns {string} the row's text, or "" when the file names no such row.
 */
export function rowBlock(text, rowId) {
  const doc = parseDoctorYaml(text);
  if (doc === undefined) return "";
  const row = findRowItem(doc.contents, rowId);
  if (row === undefined) return "";
  const normalized = text.replace(/\r\n/gu, "\n");
  const range = row.range;
  if (range === undefined || range === null) return stringify([row]).replace(/\s+$/u, "");
  const startOffset = range[0];
  const lineStart = startOffset === 0 ? 0 : normalized.lastIndexOf("\n", startOffset - 1) + 1;
  const lineEnd = normalized.indexOf("\n", lineStart);
  const header = normalized.slice(lineStart, lineEnd === -1 ? normalized.length : lineEnd);
  const indent = header.length - header.trimStart().length;
  const lines = normalized.split("\n");
  const startLine = normalized.slice(0, lineStart).split("\n").length - 1;
  let end = startLine + 1;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (line.trim().length > 0 && line.length - line.trimStart().length <= indent) break;
    end += 1;
  }
  return lines.slice(startLine, end).join("\n");
}

/**
 * The value one key sets inside a row block: the FIRST occurrence wins, which
 * inside `preset-wsl` means the `wsl-shell` row's value (the command plane is
 * the first-command gate this verdict answers for). Comments are ignored by
 * the YAML parser.
 * @param {string} block - the row block's text.
 * @param {string} key - the YAML key.
 * @returns {string | undefined} the scalar with quotes resolved, or undefined when unset.
 */
export function rowKey(block, key) {
  return rowKeyFromNode(parseBlockContents(block), key);
}

/**
 * The list one key sets inside a row block, accepting the two YAML spellings
 * the documentation uses: a flow list (`writableRoots: ['~/.npm', '~/.cache']`)
 * or a block list (the key line, then indented `- value` lines). Anything else
 * is a scalar and is returned as a one-item list, so a mistaken single value
 * still reaches the validation rather than disappearing.
 * @param {string} block - the row block's text.
 * @param {string} key - the YAML key.
 * @returns {string[] | undefined} the items (`[]` for an empty list), or undefined when unset.
 */
export function rowList(block, key) {
  return rowListFromNode(parseBlockContents(block), key);
}

/** The longest distro name a `writableRootsByDistro` key may carry (the runtime's own limit). */
const MAX_DISTRO_KEY_LENGTH = 128;
/** A distro name accepted as a `writableRootsByDistro` key (the runtime's own shape). */
const DISTRO_KEY_RE = /^[A-Za-z0-9._-]+$/u;

/**
 * Read one row's `writableRootsByDistro` as the policy editor writes it: a
 * one-line YAML flow mapping. Something unparsable, non-object or
 * wrongly shaped reads as "the row carries no override" rather than as an
 * error: the runtime refuses a malformed map on its own, and the doctor's
 * job here is to answer for the config it can understand. An empty list is a
 * real entry — it means that distro gets no extra roots and does NOT fall
 * back to the shared `writableRoots` list.
 * @param {string} block - the row block's text.
 * @returns {Record<string, string[]> | undefined} the overrides, or undefined when the key is absent or unusable.
 */
export function rowRootsByDistro(block) {
  return rowRootsByDistroFromNode(parseBlockContents(block));
}

/**
 * Read the configuration the blocking verdict must answer under: the shipped
 * preset's values, overlaid by every profile layer under `$DSH_HOME/profiles/*`
 * that carries a `preset-wsl` row (the preset helper's output shape) or an
 * `fs-routing` patch (a root-plane row, patchable by id). A profile file whose
 * rows name none of the five keys changes nothing and is not an error — the
 * recognizer only claims the shapes it knows, and the `config.effective` check
 * reports exactly what was read and from where.
 * @param {string} dshHome - the harness home (`DSH_HOME` or `~/.dsh`).
 * @param {string} root - the package root holding the shipped `cordis.patch.yml`.
 * @returns {{ config: EffectiveConfig, recognized: boolean }} the effective values and whether the shipped rows were recognized at all.
 */
export function effectiveConfig(dshHome, root) {
  /** @type {EffectiveConfig} */
  let config = { distro: "auto", sessionSandbox: "auto", agentBackend: "auto", sandbox: "true", maskWindowsDrive: "false", interopVisibility: "", writableRoots: [], writableRootsFs: [], writableRootsByDistro: undefined, writableRootsFsByDistro: undefined, writableRootsSandboxByDistro: undefined, denyReads: [], denyReadsFs: [], denyReadsSubprocess: [], socketIsolation: "off", source: "the shipped preset", overrides: [] };
  let recognized = false;
  const shippedDoc = parseDoctorYaml(readFileSync(join(root, "cordis.patch.yml"), "utf8"));
  const shipped = shippedDoc?.contents;
  const preset = findRowItem(shipped, "preset-wsl");
  const routing = findRowItem(shipped, "fs-routing");
  const shippedSubprocess = findRowItem(shipped, "subprocess-wsl");
  const shippedShell = findRowItem(preset, "wsl-shell");
  const shippedFs = findRowItem(preset, "wsl-fs");
  const shippedSandbox = findRowItem(shipped, "sandbox-wsl");
  config.writableRoots = rowListFromNode(shippedShell, "writableRoots") ?? [];
  config.writableRootsFs = rowListFromNode(shippedFs, "writableRoots") ?? [];
  config.writableRootsByDistro = rowRootsByDistroFromNode(shippedShell);
  config.writableRootsFsByDistro = rowRootsByDistroFromNode(shippedFs);
  config.writableRootsSandboxByDistro = rowRootsByDistroFromNode(shippedSandbox);
  config.denyReads = rowListFromNode(shippedShell, "denyReads") ?? [];
  config.denyReadsFs = rowListFromNode(shippedFs, "denyReads") ?? [];
  config.denyReadsSubprocess = rowListFromNode(shippedSubprocess, "denyReads") ?? [];
  const distro = rowKeyFromNode(preset, "distro");
  const sessionSandbox = rowKeyFromNode(preset, "sessionSandbox");
  const agentBackend = rowKeyFromNode(preset, "agentBackend");
  // Confinement is on when ANY surface turns it on: the command row
  // (`wsl-shell`), the file row (`wsl-fs`), or the mutation fence
  // (`fs-routing`). The single effective key answers "does anything need
  // bubblewrap", which is the question the sandbox checks and the verdict ask.
  const shellSandbox = rowKeyFromNode(shippedShell, "sandbox");
  const fsSandbox = rowKeyFromNode(shippedFs, "sandbox");
  const routingSandbox = rowKeyFromNode(routing, "sandbox");
  const sandbox = shellSandbox ?? fsSandbox ?? routingSandbox;
  const maskWindowsDrive = rowKeyFromNode(preset, "maskWindowsDrive") ?? rowKeyFromNode(routing, "maskWindowsDrive");
  const interopVisibility = rowKeyFromNode(preset, "interopVisibility") ?? rowKeyFromNode(routing, "interopVisibility");
  if (sessionSandbox !== undefined) {
    recognized = true;
    config = {
      distro: distro === "" || distro === undefined ? "auto" : distro,
      sessionSandbox: sessionSandbox === "false" ? "false" : sessionSandbox === "auto" ? "auto" : "true",
      agentBackend: agentBackend ?? "auto",
      sandbox: sandbox ?? "true",
      maskWindowsDrive: maskWindowsDrive ?? "false",
      interopVisibility: interopVisibility ?? "",
      writableRoots: config.writableRoots,
      writableRootsFs: config.writableRootsFs,
      writableRootsByDistro: config.writableRootsByDistro,
      writableRootsFsByDistro: config.writableRootsFsByDistro,
      writableRootsSandboxByDistro: config.writableRootsSandboxByDistro,
      denyReads: config.denyReads,
      denyReadsFs: config.denyReadsFs,
      denyReadsSubprocess: config.denyReadsSubprocess,
      socketIsolation: rowKeyFromNode(preset, "socketIsolation") ?? rowKeyFromNode(routing, "socketIsolation") ?? "off",
      source: "the shipped preset",
      overrides: [],
    };
  }
  const profilesDir = join(dshHome, "profiles");
  if (!existsSync(profilesDir)) return { config, recognized };
  // Profile layers are ordered by name (code-point order, not the host
  // locale) so the effective configuration is deterministic across machines
  // and filesystems.
  const profileEntries = readdirSync(profilesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of profileEntries) {
    const patch = join(profilesDir, entry.name, "cordis.patch.yml");
    if (!existsSync(patch)) continue;
    const text = readFileSync(patch, "utf8");
    /** @type {string[]} */
    const changed = [];
    const next = { ...config };
    const layerDoc = parseDoctorYaml(text);
    const layerRoot = layerDoc?.contents;
    const layerPreset = findRowItem(layerRoot, "preset-wsl");
    const layerRouting = findRowItem(layerRoot, "fs-routing");
    const layerSubprocess = findRowItem(layerRoot, "subprocess-wsl");
    const layerSandbox = findRowItem(layerRoot, "sandbox-wsl");
    const layerShell = findRowItem(layerPreset, "wsl-shell");
    const layerFs = findRowItem(layerPreset, "wsl-fs");
    const layerShellRoots = rowListFromNode(layerShell, "writableRoots");
    const layerFsRoots = rowListFromNode(layerFs, "writableRoots");
    const layerSandboxRoots = rowListFromNode(layerSandbox, "writableRoots");
    const layerShellRootsByDistro = rowRootsByDistroFromNode(layerShell);
    const layerFsRootsByDistro = rowRootsByDistroFromNode(layerFs);
    const layerSandboxRootsByDistro = rowRootsByDistroFromNode(layerSandbox);
    if (layerShellRoots !== undefined && JSON.stringify(layerShellRoots) !== JSON.stringify(next.writableRoots)) {
      next.writableRoots = layerShellRoots;
      changed.push("writableRoots");
    }
    if (layerFsRoots !== undefined && JSON.stringify(layerFsRoots) !== JSON.stringify(next.writableRootsFs)) {
      next.writableRootsFs = layerFsRoots;
      changed.push("writableRoots (wsl-fs)");
    }
    if (layerSandboxRoots !== undefined && JSON.stringify(layerSandboxRoots) !== JSON.stringify(next.writableRootsSandbox)) {
      next.writableRootsSandbox = layerSandboxRoots;
      changed.push("writableRoots (sandbox-wsl)");
    }
    if (layerShellRootsByDistro !== undefined && JSON.stringify(layerShellRootsByDistro) !== JSON.stringify(next.writableRootsByDistro)) {
      next.writableRootsByDistro = layerShellRootsByDistro;
      changed.push("writableRootsByDistro");
    }
    if (layerFsRootsByDistro !== undefined && JSON.stringify(layerFsRootsByDistro) !== JSON.stringify(next.writableRootsFsByDistro)) {
      next.writableRootsFsByDistro = layerFsRootsByDistro;
      changed.push("writableRootsByDistro (wsl-fs)");
    }
    if (layerSandboxRootsByDistro !== undefined && JSON.stringify(layerSandboxRootsByDistro) !== JSON.stringify(next.writableRootsSandboxByDistro)) {
      next.writableRootsSandboxByDistro = layerSandboxRootsByDistro;
      changed.push("writableRootsByDistro (sandbox-wsl)");
    }
    const layerShellDeny = rowListFromNode(layerShell, "denyReads");
    const layerFsDeny = rowListFromNode(layerFs, "denyReads");
    const layerSubDeny = rowListFromNode(layerSubprocess, "denyReads");
    const layerSandboxDeny = rowListFromNode(layerSandbox, "denyReads");
    if (layerShellDeny !== undefined && JSON.stringify(layerShellDeny) !== JSON.stringify(next.denyReads)) {
      next.denyReads = layerShellDeny;
      changed.push("denyReads");
    }
    if (layerFsDeny !== undefined && JSON.stringify(layerFsDeny) !== JSON.stringify(next.denyReadsFs)) {
      next.denyReadsFs = layerFsDeny;
      changed.push("denyReads (wsl-fs)");
    }
    if (layerSubDeny !== undefined && JSON.stringify(layerSubDeny) !== JSON.stringify(next.denyReadsSubprocess)) {
      next.denyReadsSubprocess = layerSubDeny;
      changed.push("denyReads (subprocess-wsl)");
    }
    if (layerSandboxDeny !== undefined && JSON.stringify(layerSandboxDeny) !== JSON.stringify(next.denyReadsSandbox)) {
      next.denyReadsSandbox = layerSandboxDeny;
      changed.push("denyReads (sandbox-wsl)");
    }
    // The preset's provider rows (wsl-shell/wsl-fs) take precedence over the
    // root fs-routing row, and the shipped preset uses the same order
    // (`shellSandbox ?? fsSandbox ?? routingSandbox`). Apply the root row
    // first, then let the preset overwrite it when both are present.
    for (const [block, keys] of [
      [layerRouting, ["sandbox", "maskWindowsDrive", "interopVisibility", "socketIsolation"]],
      [layerPreset, ["distro", "sessionSandbox", "agentBackend", "sandbox", "maskWindowsDrive", "interopVisibility", "socketIsolation"]],
    ]) {
      const source = block;
      /** The scalar keys the overlay may change; `source`/`overrides` are bookkeeping, not overlay inputs. */
      const scalar = /** @type {const} */ (["distro", "sessionSandbox", "agentBackend", "sandbox", "maskWindowsDrive", "interopVisibility", "socketIsolation"]);
      for (const key of /** @type {string[]} */ (keys)) {
        const value = rowKeyFromNode(source, key);
        if (value === undefined || value === next[/** @type {keyof EffectiveConfig} */ (key)]) continue;
        const normalized = key === "distro" && value === "" ? "auto" : key === "sessionSandbox" ? (value === "false" ? "false" : value === "auto" ? "auto" : "true") : value;
        if (normalized === next[/** @type {keyof EffectiveConfig} */ (key)]) continue;
        next[/** @type {(typeof scalar)[number]} */ (key)] = normalized;
        if (!changed.includes(key)) changed.push(key);
      }
    }
    if (changed.length > 0) {
      next.source = `profile "${entry.name}"`;
      next.overrides = [...config.overrides, `${entry.name}: ${changed.join(", ")}`];
      config = next;
    }
  }
  return { config, recognized };
}

/**
 * Whether an installed version satisfies one peer range. The manifest's peer
 * ranges are floor ranges (`>=`) and caret ranges (`^`), and the
 * devDependencies carry exact pins — those three shapes are all this
 * understands; anything else is reported as unchecked rather than guessed at.
 * `includePrerelease` keeps the old policy: every prerelease on the supported
 * line is ordered against the floor, including another patch's prerelease.
 * @param {string} installed - the installed version.
 * @param {string} range - the declared peer range.
 * @returns {boolean | undefined} true/false, or undefined for an unsupported shape.
 */
export function peerSatisfied(installed, range) {
  if (range.startsWith(">=") || range.startsWith("^")) {
    if (semver.validRange(range) === null) return undefined;
    return semver.satisfies(installed, range, { includePrerelease: true });
  }
  if (/^[0-9]/.test(range)) {
    const pinned = normalizeVersion(range);
    const actual = normalizeVersion(installed);
    if (pinned === undefined || actual === undefined) return undefined;
    return semver.eq(actual, pinned);
  }
  return undefined;
}

/**
 * Normalize a version through `semver`, accepting the loose partial forms the
 * old tolerant parser handled (for example `4` or `4.0`) as well as full
 * versions with prerelease/build parts.
 * @param {string} value - one version.
 * @returns {string | undefined} the canonical semver, or undefined when unreadable.
 */
function normalizeVersion(value) {
  const valid = semver.valid(value);
  if (valid !== null) return valid;
  return semver.coerce(value, { includePrerelease: true })?.version;
}

/**
 * Compare two versions with semver precedence (prerelease sorts below its
 * release, prerelease identifiers compare per semver §11). Invalid values do
 * not throw: they sort below readable versions.
 * @param {string} left - the first version.
 * @param {string} right - the second version.
 * @returns {number} negative, zero or positive like a comparator.
 */
export function compareVersions(left, right) {
  const a = normalizeVersion(left);
  const b = normalizeVersion(right);
  if (a === undefined || b === undefined) {
    if (a === b) return 0;
    return a === undefined ? -1 : 1;
  }
  return semver.compare(a, b);
}

/** The private env contract: the peer set the spawning host process resolved. */
const HOST_PEERS_ENV = "DSH_WSL_DOCTOR_PEERS";

/** Per-directory peer declarations, read once per doctor run. */
const peerDeclarations = new Map();

/**
 * The peer names one package project declares.
 *
 * The host's linked-plugin resolution applies a peer declaration at the first
 * ancestor `node_modules` position whose project declares the name; the
 * physical copy there is the one that position owns. A `node_modules`
 * directory with no manifest above it (the stale tree a harness upgrade
 * leaves behind) declares nothing and has no vote.
 *
 * @param {string} directory - the project directory that owns one `node_modules`.
 * @returns {Set<string>} its declared peer names; empty when the manifest is absent.
 */
function declaredPeers(directory) {
  let peers = peerDeclarations.get(directory);
  if (peers === undefined) {
    try {
      const manifest = /** @type {{ peerDependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")));
      peers = new Set(Object.keys(manifest.peerDependencies ?? {}));
    } catch {
      peers = new Set();
    }
    peerDeclarations.set(directory, peers);
  }
  return peers;
}

/**
 * The directory of one peer as the plugin's own package tree carries it.
 *
 * Scoped to the first ancestor position that declares the peer. That mirrors
 * the runtime's projection rule and keeps a copy from a `node_modules` above
 * the plugin (an old installation tree, or a hoisted workspace) from being
 * reported as the plugin's peer set. When the declaring position has no
 * copy, the peer is not installed with the plugin — the standalone process
 * cannot see whether the runtime projects an installation copy, so it reports
 * that as unchecked rather than failed.
 *
 * @param {string} packageName - the peer package.
 * @param {string} [root] - the plugin root; defaults to this script's root.
 * @returns the package directory, or undefined when the plugin does not carry it.
 */
export function peerPackageDir(packageName, root = ROOT) {
  const require = createRequire(join(root, "package.json"));
  for (const searchPath of require.resolve.paths(packageName) ?? []) {
    if (!declaredPeers(dirname(searchPath)).has(packageName)) continue;
    const candidate = join(searchPath, packageName);
    return existsSync(join(candidate, "package.json")) ? candidate : undefined;
  }
  return undefined;
}

/**
 * Read the installed version of one peer, or undefined when absent.
 * @param {string} packageName - the peer package.
 * @returns {string | undefined} the installed version.
 */
export function installedPeer(packageName) {
  const directory = peerPackageDir(packageName);
  if (directory === undefined) return undefined;
  try {
    const manifest = /** @type {{ version?: string }} */ (JSON.parse(readFileSync(join(directory, "package.json"), "utf8")));
    return manifest.version;
  } catch {
    return undefined;
  }
}

/**
 * The peer versions the spawning host process resolved, or undefined when
 * this run is the standalone CLI.
 *
 * Presence of the variable is the signal: the in-app spawners always set it,
 * even when the map is empty or partial, because a JSON object can only carry
 * the peers that resolved. A missing peer then means "the host could not
 * resolve it" and is reported unchecked — never looked up again in the
 * plugin's physical tree, which may hold a stale copy from an older
 * installation. A malformed value is treated as absent: it cannot come from
 * {@link withHostPeerVersions}, so the standalone lookup is the honest
 * fallback.
 *
 * @returns the name → version map, or undefined when the variable is absent
 *   or unparseable.
 */
export function hostPeerVersions() {
  const raw = process.env[HOST_PEERS_ENV];
  if (raw === undefined || raw.length === 0) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  /** @type {Record<string, string>} */
  const versions = {};
  for (const [name, version] of Object.entries(parsed)) {
    if (typeof version === "string" && version.length > 0) versions[name] = version;
  }
  return versions;
}

/**
 * The install remedy for one distro and family: the very command `--fix
 * --install` runs, spelled for a Windows shell. `sh -c "…"` keeps the apt
 * command's `&&` inside the distro in cmd, PowerShell 5.1 and PowerShell 7
 * alike — pasted bare, each of those shells would run the second half itself.
 * @param {string} distro - the distro name.
 * @param {string} family - the detected family, or `unknown`.
 * @param {boolean} [bubblewrapOnly] - print the `--install-only` command instead of the full package set.
 * @returns {string} the copy-paste command.
 */
export function installRemedy(distro, family, bubblewrapOnly = false) {
  const commands = bubblewrapOnly ? INSTALL_BWRAP : INSTALL;
  return `wsl.exe -d ${distro} -u root -- sh -c "${commands[family] ?? commands["apt-get"]}"`;
}
