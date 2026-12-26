/**
 * Reversible `--fix` actions: sweep stale systemd scopes, purge invalid cached
 * native binaries (and re-probe agent handshake), optional distro package install,
 * and optional Windows git safe.directory registration.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "../../lib/agent-protocol.js";
import { agentCachePurgeScript } from "../../lib/owned-path.js";
import { sessionScopeSweepScript } from "../../lib/session-scope.js";
import { ROOT, doctorT } from "./locale.mjs";
import {
  CACHE_REPORT,
  INSTALL,
  INSTALL_BWRAP,
  PACKAGES,
  STALE_SCOPE_REPORT,
  gitTrustVerdict,
  installRemedy,
  shQuote,
  outputTail,
} from "./parsers.mjs";
import {
  INSTALL_TIMEOUT_MS,
  askDistro,
  confirm,
  getWslExe,
  inDistro,
  probeHandshake,
  run,
  unreadReason,
} from "./transport.mjs";

/** Purge only the physical plugin-owned agent cache (shared guard implementation). */
export const AGENT_CACHE_PURGE_SCRIPT = agentCachePurgeScript();

/** @typedef {import("./parsers.mjs").Check} Check */
/** @typedef {import("./parsers.mjs").EffectiveConfig} EffectiveConfig */
/** @typedef {import("./distro-checks.mjs").DistroCheckOutcome} DistroCheckOutcome */

/**
 * Execute requested `--fix` actions and mutate `checks` in place with verified
 * after-state rows.
 * @param {{
 *   checks: Check[],
 *   states: Map<string, DistroCheckOutcome>,
 *   options: { fixOwned: boolean, install: boolean, installOnly?: boolean, yes: boolean },
 *   effective: EffectiveConfig,
 *   winGitOk: boolean,
 * }} ctx - checks, per-distro collected state, options, effective config, and Windows git presence.
 */
export async function applyFixes(ctx) {
  const { checks, states, options, effective, winGitOk } = ctx;
  const WSL = getWslExe();
  const wslExe = WSL;
  const narrowInstall = options.installOnly === true;
  /** Replace one pushed check's verdict in place — the fix loop's "after".
   * @param {string} id - the check id.
   * @param {string | undefined} distro - the distro scope, for distro-scoped ids.
   * @param {Partial<Check>} patch - the fields to revise. */
  const reviseCheck = (/** @type {string} */ id, /** @type {string | undefined} */ distro, /** @type {Partial<Check>} */ patch, /** @type {string | undefined} */ title = undefined) => {
    const entry = checks.find((entry) => entry.id === id && (distro === undefined || entry.distro === distro));
    if (entry === undefined) {
      // A check the first pass never pushed (its prerequisite was missing)
      // still deserves an after-state row once the fix created it.
      if (title === undefined) return;
      const created = /** @type {Check} */ ({ id, status: "ok", title: title ?? id, detail: "", ...(distro === undefined ? {} : { distro }) });
      Object.assign(created, patch);
      checks.push(created);
      return;
    }
    Object.assign(entry, patch);
  };
  for (const [target, state] of states) {
    if (!state.reachable) continue;
    const fixCheck = (/** @type {string} */ id, /** @type {Check["status"]} */ status, /** @type {string} */ title, /** @type {string | undefined} */ detail = undefined, /** @type {string | undefined} */ remedy = undefined) => {
      checks.push({ id, status, title, ...(detail === undefined ? {} : { detail }), ...(remedy === undefined ? {} : { remedy }), distro: target });
    };
    if (!narrowInstall && state.stale > 0) {
      const swept = await inDistro(target, sessionScopeSweepScript());
      // The recheck takes the flake-aware probe like every first-pass read.
      // A read that did not answer used to count as "0 stale" and record the
      // sweep as done; it proves nothing either way, so it earns `unknown`.
      const after = await askDistro(target, STALE_SCOPE_REPORT);
      if (!after.ok || after.flaked) {
        fixCheck("fix.scopes", swept.ok ? "unknown" : "warn", "Swept stale scopes",
          `the sweep ${swept.ok ? "ran" : `did not complete${outputTail(swept)}`}, but its recheck did not answer (${unreadReason(after)}); ${state.stale} stale before → unknown after`,
          `rerun the doctor; if stale scopes remain, systemctl --user list-units 'dsh-wsl-*.scope' inside "${target}"`);
        reviseCheck("runtime.scopes", target, { status: "unknown", detail: `${state.stale} stale before the fix; the recheck after it did not answer`, remedy: "rerun the doctor" });
      } else {
        const afterReport = after.stdout.trim();
        const afterLines = afterReport === "none" || afterReport.length === 0 ? [] : afterReport.split(/\r?\n/);
        const afterStale = afterLines.filter((line) => /\sstale(\s|$)/.test(line)).length;
        const fixed = swept.ok && afterStale === 0;
        fixCheck("fix.scopes", fixed ? "ok" : "warn", "Swept stale scopes",
          `${state.stale} stale before → ${afterStale} after${fixed ? "" : outputTail(swept)}`,
          fixed ? undefined : `systemctl --user list-units 'dsh-wsl-*.scope' inside "${target}"`);
        reviseCheck("runtime.scopes", target, afterLines.length === 0
          ? { status: "info", detail: "none (the fix above swept them)", remedy: undefined }
          : { status: afterStale === 0 ? "ok" : "warn", detail: `${afterLines.length} live, ${afterStale} stale after the fix`, remedy: afterStale === 0 ? undefined : "--fix stops them; they are safe to stop when no agent process is inside" });
      }
    }
    if (!narrowInstall && state.cacheBad > 0) {
      // The cache is plugin-owned and content-addressed: every entry is
      // re-extracted from the shipped agent on the next command, so purging
      // it is safe and reversible. The after-state is a fresh inventory, and
      // a failed handshake is re-probed because a corrupt cache is one of its
      // causes.
      const purged = await inDistro(target, AGENT_CACHE_PURGE_SCRIPT);
      const inspectCache = `inspect ~/.local/lib/dsh-wsl/agent and every parent for symlinks inside "${target}"; never purge through a symlink, then rerun the doctor`;
      // Same guard as the scope recheck: an inventory that did not answer is
      // not "0 invalid". The before-state row keeps its verdict here — an
      // invalid cache blocks the native backend, and stays a blocker until a
      // read says otherwise — and only the fix row says the purge is
      // unverified.
      const after = await askDistro(target, CACHE_REPORT);
      if (!after.ok || after.flaked) {
        fixCheck("fix.cache", purged.ok ? "unknown" : "warn", "Purged the agent cache",
          `the purge ${purged.ok ? "ran" : `did not complete${outputTail(purged)}`}, but its recheck did not answer (${unreadReason(after)}); ${state.cacheEntries} cached, ${state.cacheBad} invalid before → unknown after`,
          `rerun the doctor; if the purge still fails, ${inspectCache}`);
        reviseCheck("agent.cache", target, { remedy: "the purge above ran, but its recheck did not answer — rerun the doctor; until a read says otherwise this row keeps its before-the-fix verdict" });
      } else {
        const afterRaw = after.stdout.trim();
        const afterLines = afterRaw === "none" || afterRaw.length === 0 ? [] : afterRaw.split(/\r?\n/).filter((line) => line.trim().length > 0);
        const afterBad = afterLines.filter((line) => line.startsWith("noexec ") || line.startsWith("broken ")).length;
        const fixed = purged.ok && afterBad === 0;
        const cacheTone = fixed ? "ok" : effective.agentBackend === "native" ? "fail" : "warn";
        fixCheck("fix.cache", fixed ? "ok" : "warn", "Purged the agent cache",
          `${state.cacheEntries} cached, ${state.cacheBad} invalid before → ${afterLines.length} cached, ${afterBad} invalid after${fixed ? "" : outputTail(purged)}`,
          fixed ? undefined : purged.ok
            ? `rerun pnpm run doctor --fix-owned for "${target}" after checking the cache path has no symlinked ancestors; the next command repopulates it`
            : `the purge did not complete; ${inspectCache}`);
        reviseCheck("agent.cache", target, afterLines.length === 0
          ? { status: cacheTone === "ok" ? "info" : cacheTone, detail: "empty after the fix (the next command repopulates it)", remedy: undefined }
          : { status: cacheTone, detail: `${afterLines.length} cached binary(ies)${afterBad > 0 ? `, ${afterBad} not executable or not runnable after the fix` : ""}`, remedy: fixed ? undefined : `the cache is still invalid; ${inspectCache}` });
      }
      const handshakeEntry = checks.find((entry) => entry.id === "agent.handshake" && entry.distro === target);
      const scriptPath = state.agentScriptDistro;
      const scriptProbe = scriptPath !== undefined && existsSync(join(ROOT, "agent", "wsl-agent.sh"))
        ? (await inDistro(target, `[ -f ${shQuote(scriptPath)} ] && printf yes || printf no`)).stdout.trim()
        : "no";
      if (handshakeEntry !== undefined && handshakeEntry.status === "fail" && scriptProbe === "yes" && scriptPath !== undefined) {
        const again = await probeHandshake(target, scriptPath, wslExe, join(ROOT, "agent", "wsl-agent.sh"));
        reviseCheck("agent.handshake", target, again.ok && again.digestMatches
          ? { status: "ok", detail: `re-probed after the cache purge: pid ${again.pid}, protocol ${PROTOCOL_VERSION}, digest matches`, remedy: undefined }
          : { detail: `re-probed after the cache purge: ${again.ok ? "digest MISMATCH — the distro reads a different script than this package" : again.detail}` });
      }
    }
    if (!narrowInstall && state.systemdReady && state.lingerMissing && !options.fixOwned) {
      // `loginctl enable-linger` for a non-root user goes through polkit, which
      // is usually unavailable to a non-interactive wsl.exe exec. Detect that
      // up front and skip with the root command instead of prompting for an
      // operation that cannot succeed.
      const identity = await inDistro(target, 'printf "%s\\n%s\\n" "$(id -u)" "$(id -un)"');
      const identityLines = identity.ok ? identity.stdout.replace(/\0/g, "").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0) : [];
      const uid = identityLines[0] ?? "";
      const userName = identityLines[1] ?? "";
      if (uid.length === 0 || !/^\d+$/u.test(uid)) {
        fixCheck("fix.linger", "warn", "Linger", "unable to determine current uid; refusing to attempt an unreliable linger fix",
          `run as root: wsl.exe -d ${target} -u root -- loginctl enable-linger <user>`);
      } else if (uid !== "0") {
        const who = userName.length > 0 ? `"${userName}"` : "the default user";
        if (!(await confirm(`Enable systemd user linger for ${who} through the root launch in "${target}"?`, options.yes))) {
          fixCheck("fix.linger", "info", "Linger", "declined", `re-run with --fix --yes, or run as root: wsl.exe -d ${target} -u root -- loginctl enable-linger ${userName.length > 0 ? shQuote(userName) : "<user>"}`);
        } else if (userName.length === 0) {
          fixCheck("fix.linger", "warn", "Linger", "non-root uid found but the username could not be determined",
            `run as root: wsl.exe -d ${target} -u root -- loginctl enable-linger <user>`);
        } else {
          const enabled = await run([WSL, "-d", target, "-u", "root", "--", "loginctl", "enable-linger", "--", userName]);
          const lingerAfter = (await askDistro(target, `loginctl show-user ${shQuote(userName)} -p Linger 2>/dev/null || true`)).stdout.trim();
          const done = enabled.ok && lingerAfter === "Linger=yes";
          fixCheck("fix.linger", done ? "ok" : "warn", "Linger", done
            ? "enabled for default user (Linger=yes)"
            : `enable-linger did not verify (${lingerAfter || "unset"})${outputTail(enabled)}`,
            done ? undefined : `wsl.exe -d ${target} -u root -- loginctl enable-linger ${shQuote(userName)}`);
          if (done) reviseCheck("session.linger", target, { status: "ok", detail: "Linger=yes — enabled during this fix", remedy: undefined });
        }
      } else if (await confirm(`Enable systemd user linger for the default user in "${target}"?`, options.yes)) {
        const enabled = await inDistro(target, 'loginctl enable-linger "$(id -un)"');
        const lingerAfter = (await askDistro(target, 'loginctl show-user "$(id -un)" -p Linger 2>/dev/null || true')).stdout.trim();
        const done = enabled.ok && lingerAfter === "Linger=yes";
        fixCheck("fix.linger", done ? "ok" : "warn", "Linger", done
          ? "enabled for default user (Linger=yes)"
          : `enable-linger did not verify (${lingerAfter || "unset"})${outputTail(enabled)}`,
          done ? undefined : `wsl.exe -d ${target} -- loginctl enable-linger "$(id -un)"`);
        if (done) reviseCheck("session.linger", target, { status: "ok", detail: "Linger=yes — enabled during this fix", remedy: undefined });
      } else {
        fixCheck("fix.linger", "info", "Linger", "declined", `re-run with --fix --yes, or run: wsl.exe -d ${target} -- loginctl enable-linger "$(id -un)"`);
      }
    }
    if (state.bwrapPath.length === 0 && !options.fixOwned) {
      const install = installRemedy(target, state.family, narrowInstall);
      const packages = narrowInstall ? "bubblewrap" : PACKAGES;
      if (!options.install) {
        fixCheck("fix.install", "info", "Package installation", "not attempted", "re-run with --fix --install (and --yes for a non-interactive run)");
      } else if (!(await confirm(doctorT("confirm.install", { packages, distro: target }), options.yes))) {
        fixCheck("fix.install", "info", "Package installation", "declined", install);
      } else {
        const commands = narrowInstall ? INSTALL_BWRAP : INSTALL;
        const command = commands[state.family] ?? commands["apt-get"] ?? `apt-get update -qq && apt-get install -y --no-install-recommends ${packages}`;
        // Its own deadline: an install downloads and configures, and one cut
        // short leaves the package manager's state half-applied.
        const installed = await run([WSL, "-d", target, "-u", "root", "--", "sh", "-c", command], INSTALL_TIMEOUT_MS);
        const bwrapAfter = (await askDistro(target, "command -v bwrap")).stdout.trim();
        const usableAfter = bwrapAfter.length > 0 ? (await askDistro(target, "bwrap --ro-bind / / -- true")).ok : false;
        const done = installed.ok && bwrapAfter.length > 0;
        fixCheck("fix.install", done ? "ok" : "warn", "Package installation", installed.ok
          ? `completed; bubblewrap ${bwrapAfter.length > 0 ? `now at ${bwrapAfter}${usableAfter ? ", a read-only profile runs" : ", but the read-only profile still fails"}` : "STILL MISSING after the install"}`
          : installed.timedOut
            ? `timed out after ${Math.round(INSTALL_TIMEOUT_MS / 60_000)} minutes${outputTail(installed)} — the package manager may have been interrupted; run the same command inside the distro again to let it finish`
            : `failed${outputTail(installed)}`, done ? undefined : install);
        reviseCheck("sandbox.bwrap", target, bwrapAfter.length > 0
          ? { status: "ok", detail: bwrapAfter, remedy: undefined }
          : { status: "fail", detail: "still missing after the install", remedy: install });
        reviseCheck("sandbox.bwrap-usable", target, bwrapAfter.length > 0
          ? { status: usableAfter ? "ok" : "fail", detail: usableAfter ? "a read-only profile runs" : "installed but the read-only profile failed", remedy: usableAfter ? undefined : "the kernel likely disables unprivileged user namespaces; reinstalling will not help — see docs/LIMITATIONS.md" }
          : {}, "bubblewrap usability");
      }
    }
  }
  // B3: the Windows git whitelist is user-scoped and reversible — the same
  // confirmation gate as a package install, then a fresh probe. Without a
  // TTY the fix declines loudly instead of silently doing nothing. A
  // `--fix-owned` run leaves Windows-owned state alone.
  if (winGitOk && !options.fixOwned && !narrowInstall) {
    const gitEntry = checks.find((entry) => entry.id === "git.win-safe");
    if (gitEntry !== undefined && gitEntry.status === "warn") {
      if (await confirm('Add "//wsl.localhost/*" to the Windows git safe.directory whitelist?', options.yes)) {
        const added = await run(["git.exe", "config", "--global", "--add", "safe.directory", "//wsl.localhost/*"]);
        const entries = (await run(["git.exe", "config", "--global", "--get-all", "safe.directory"])).stdout.split(/\r?\n/).filter(Boolean);
        const whitelisted = gitTrustVerdict(entries).status === "ok";
        reviseCheck("git.win-safe", undefined, whitelisted
          ? { status: "ok", detail: `the \\wsl.localhost share is whitelisted (${entries.length} entr${entries.length === 1 ? "y" : "ies"}) — it was untrusted before this run's fix`, remedy: undefined }
          : {});
        checks.push({ id: "fix.git-trust", status: added.ok && whitelisted ? "ok" : "warn", title: "Git trust whitelist", detail: added.ok && whitelisted ? 'added "//wsl.localhost/*" to the Windows git safe.directory whitelist' : `the add did not take effect${outputTail(added)}`, remedy: added.ok && whitelisted ? undefined : 'on Windows: git config --global --add safe.directory "//wsl.localhost/*", then restart the app' });
      } else {
        checks.push({ id: "fix.git-trust", status: "info", title: "Git trust whitelist", detail: "declined", remedy: 're-run with --fix (and --yes for a non-interactive run), or on Windows: git config --global --add safe.directory "//wsl.localhost/*"' });
      }
    }
  }
}
