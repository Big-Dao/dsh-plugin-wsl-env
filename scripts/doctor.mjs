#!/usr/bin/env node
/**
 * One-command environment doctor for this plugin (P0.2 / WSL-102; the verdict
 * and per-distro shape: WSL-316).
 *
 * Answers "will this plugin work here, and if not, what do I paste?" in one
 * read-only pass: the Windows/WSL platform, the distro identity, bubblewrap
 * usability, systemd / the user manager / `systemd-run` / Linger, the optional
 * tools, the peer versions the plugin is loaded against, the native agent and
 * its cache, a fresh-agent handshake, the shell and native smoke legs, stale
 * session scopes, the host volume and the Windows share, and the known
 * profile-patch / deprecated-key traps. The update check is deliberately NOT
 * here: it is not a diagnosis, and the plugin's delegated update service plus
 * the app's Versions page already answer it without a registry GET per run.
 *
 *   node scripts/doctor.mjs [distro] [--json] [--fix] [--fix-owned] [--install] [--install-only] [--yes] [--read-only]
 *                            [--wsl <path to wsl.exe>]
 *
 * Exit status is 0 when the verdict is `ready` and 1 when it is `blocked`;
 * `ready` means every check that can fail the first command passed **under the
 * effective configuration** (the profile layers the app actually loads, not the
 * shipped defaults). The blocking rule has one invariant: a `fail` blocks —
 * config-awareness downgrades a check's *status* (a missing systemd only fails
 * under `sessionSandbox: true`; `auto` and `false` downgrade it to a warning),
 * so there is no per-id exception table to drift. `skipped` marks a check that
 * could not run because another check failed. `unknown` marks a read the
 * wsl.exe transport could not vouch for (a flake that survived one retry) —
 * it never blocks and never feeds a config verdict; rerun for a clean answer. `--fix` performs only safe
 * actions: it sweeps stale `dsh-wsl-*.scope` units (the same sweep the session
 * preflight runs) and purges the plugin-owned agent cache when an entry is not
 * executable, re-probing both afterwards. Installing packages needs `--install`
 * *and* an explicit confirmation (`--yes` skips the prompt, not the flag), so a
 * fix run can never install silently. `--fix-owned` narrows the fix loop to the
 * plugin-owned state (the scope sweep and the cache purge): it skips the
 * package install and the Windows git whitelist, and it cannot be combined
 * with `--install`. `--install-only` is the narrow panel install action: it
 * installs only `bubblewrap` and skips the scope sweep, cache purge, linger and
 * Windows git whitelist. The sidebar's status panel uses `--fix-owned` for its
 * repair action and `--install-only` for its install action.
 *
 * `--read-only` refuses `--fix`/`--install`; `scripts/diagnose.sh` uses it to stay an
 * alias that can never change the machine.
 *
 * `--json` prints one machine-readable report instead of the human sections.
 * The report shape is versioned (`schemaVersion: 2`): `verdict`, `blockers`,
 * `distroVerdicts`, the effective `config`, and per-check `distro` /
 * `blocksFirstCommand` fields.
 *
 * The doctor is the standalone surface by design: it loads **no peer
 * dependency and no host service**, so it still starts when the plugin's own
 * runtime is the thing that is broken (the chicken-and-egg failure the
 * in-process tool path cannot escape). Only pure, peer-free lib modules are
 * imported; the one helper that lived behind a peer-tainted module is inlined
 * below and drift-pinned by test.
 *
 * This CLI always probes a **fresh** resident — the app process's live
 * resident's `deaths`/`lastError` are host-private (no IPC), and the report
 * says so at the handshake check. Consumers holding the plugin's context
 * merge them through `doctorReport()` in `lib/index.js` / the
 * `mergeLiveResidentStatus` helper in `lib/doctor-live.js` (WSL-313).
 *
 * @module dsh-plugin-wsl/scripts/doctor
 */

import { existsSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { parseArgs as parseNodeArgs } from "node:util";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDistroList, partitionWslDistros } from "../lib/wsl.js";
import { parseListeningPorts, procNetScript } from "../lib/ports.js";
import { readMigrationJournal } from "../lib/workspace-migration-state.js";
import {
  ROOT,
  doctorT,
  localeFromTag,
  localeNameFromReg,
  localizeCheckText,
  overrideLocale,
  setDoctorLocale,
} from "./doctor/locale.mjs";
import {
  DAEMON_NODE_RANGE,
  MANAGED_NODE_VERSION,
  MANAGED_RIPGREP_VERSION,
  QUICK_SECTIONS,
  SECTIONS,
  STALE_SCOPE_REPORT,
  compareVersions,
  composeBatch,
  composeSystemdBatch,
  distroPath,
  effectiveConfig,
  effectiveMaskWindowsDrive,
  gitCredentialsVerdict,
  gitTrustVerdict,
  hostDiskVerdict,
  hostPeerVersions,
  installRemedy,
  installedPeer,
  isLoopbackOrUnspecified,
  isSupportedDaemonNode,
  isSupportedRipgrepVersion,
  judgeDnsAnswers,
  outputTail,
  parseBatchFacts,
  parseIni,
  parseWslConfig,
  parseWslSize,
  parseWslVerbose,
  peerPackageDir,
  peerSatisfied,
  rowBlock,
  rowKey,
  rowList,
  sectionOf,
  usernsBlocker,
  wslConfigNetworkingMode,
  wslErrorClass,
} from "./doctor/parsers.mjs";
import {
  DISTRO_CONCURRENCY,
  getCmdExe,
  getWslExe,
  inDistro,
  isFlake,
  mapWithConcurrency,
  probeHandshake,
  run,
  setCmdExe,
  setWslExe,
} from "./doctor/transport.mjs";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { findPairsDeep } from "./yaml-scan.mjs";
import { collectDistroChecks } from "./doctor/distro-checks.mjs";
import { applyFixes } from "./doctor/fixes.mjs";
import { report } from "./doctor/report.mjs";

/** @typedef {import("./doctor/parsers.mjs").Check} Check */
/** @typedef {import("./doctor/parsers.mjs").EffectiveConfig} EffectiveConfig */
/** @typedef {import("./doctor/distro-checks.mjs").DistroCheckOutcome} DistroCheckOutcome */

export {
  DAEMON_NODE_RANGE,
  MANAGED_NODE_VERSION,
  MANAGED_RIPGREP_VERSION,
  STALE_SCOPE_REPORT,
  SECTIONS,
  compareVersions,
  composeBatch,
  composeSystemdBatch,
  distroPath,
  doctorT,
  effectiveConfig,
  effectiveMaskWindowsDrive,
  gitCredentialsVerdict,
  gitTrustVerdict,
  hostDiskVerdict,
  installRemedy,
  isFlake,
  isLoopbackOrUnspecified,
  isSupportedDaemonNode,
  isSupportedRipgrepVersion,
  judgeDnsAnswers,
  localeFromTag,
  localeNameFromReg,
  localizeCheckText,
  outputTail,
  overrideLocale,
  parseBatchFacts,
  parseIni,
  parseWslConfig,
  parseWslSize,
  parseWslVerbose,
  peerPackageDir,
  peerSatisfied,
  probeHandshake,
  rowBlock,
  rowKey,
  rowList,
  run,
  sectionOf,
  setDoctorLocale,
  usernsBlocker,
  wslConfigNetworkingMode,
  wslErrorClass,
};

/**
 * Parse the doctor's own arguments.
 * @param {string[]} argv - `process.argv.slice(2)`.
 * @returns {{ distro: string, wsl: string, cmd: string, json: boolean, fix: boolean, fixOwned: boolean, install: boolean, installOnly: boolean, yes: boolean, readOnly: boolean, all: boolean, bundle: string, redact: boolean, sections: string, quick: boolean, help: boolean, locale: string, probeTimeout: number }} the options.
 */
function parseArgs(argv) {
  let parsed;
  try {
    parsed = parseNodeArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        distro: { type: "string" },
        wsl: { type: "string" },
        cmd: { type: "string" },
        json: { type: "boolean" },
        fix: { type: "boolean" },
        "fix-owned": { type: "boolean" },
        install: { type: "boolean" },
        "install-only": { type: "boolean" },
        yes: { type: "boolean", short: "y" },
        "read-only": { type: "boolean" },
        all: { type: "boolean" },
        bundle: { type: "string" },
        redact: { type: "boolean" },
        sections: { type: "string" },
        quick: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        locale: { type: "string" },
        "probe-timeout": { type: "string" },
      },
    });
  } catch (error) {
    throw new Error(`doctor: ${/** @type {Error} */ (error).message}`);
  }
  const v = /** @type {Record<string, string | boolean | undefined>} */ (parsed.values);
  /** @param {string} name - option name. @returns {string} its string value or "". */
  const str = (name) => (typeof v[name] === "string" ? /** @type {string} */ (v[name]) : "");
  /** Reads a positive-integer millisecond value, rejecting the rest.
   * @param {string} value - the raw flag value.
   * @returns {number} the milliseconds. */
  const ms = (value) => {
    const parsedCount = Number(value);
    if (!Number.isInteger(parsedCount) || parsedCount <= 0) throw new Error(`doctor: --probe-timeout needs a positive integer of milliseconds, got "${value}"`);
    return parsedCount;
  };
  const positional = parsed.positionals.at(-1);
  const flagDistro = str("distro");
  return {
    distro: flagDistro.length > 0 ? flagDistro : positional ?? "",
    wsl: str("wsl"),
    cmd: str("cmd"),
    json: v.json === true,
    fix: v.fix === true,
    fixOwned: v["fix-owned"] === true,
    install: v.install === true,
    installOnly: v["install-only"] === true,
    yes: v.yes === true,
    readOnly: v["read-only"] === true,
    all: v.all === true,
    bundle: str("bundle"),
    redact: v.redact === true,
    sections: str("sections"),
    quick: v.quick === true,
    help: v.help === true,
    locale: str("locale"),
    probeTimeout: v["probe-timeout"] === undefined ? 0 : ms(str("probe-timeout")),
  };
}

/**
 * Refuse a fix through the read-only alias.
 * @returns {number} the exit status.
 */
function rejectReadOnly() {
  console.error(doctorT("refusal.read-only"));
  return 2;
}

/**
 * Run the doctor.
  * @param {{ distro: string, wsl: string, json: boolean, fix: boolean, fixOwned: boolean, install: boolean, installOnly: boolean, yes: boolean, readOnly: boolean, all: boolean, bundle: string, redact: boolean, help: boolean }} options - the parsed options.
 * @returns {Promise<number>} the exit status.
 */
/**
 * The doctor run: collect the checks under the effective configuration and
 * the requested scope, then report.
 * @param {ReturnType<typeof parseArgs>} options - the parsed arguments.
 * @returns {Promise<number>} 0 when the verdict is `ready`, 1 when `blocked`.
 */
async function main(options) {
  // Validate a section filter before touching the host: an all-invalid list
  // used to fall through to `wanted = null` (a full run) and silently
  // diagnose more than the caller asked for.
  /** @type {string[] | null} */
  let sectionList = null;
  if (options.sections.length > 0) {
    const tokens = options.sections.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
    const unknown = tokens.filter((s) => !SECTIONS.includes(s));
    if (tokens.length === 0 || unknown.length > 0) {
      console.error(`doctor: --sections accepts ${SECTIONS.join(", ")} (got "${options.sections}")`);
      return 2;
    }
    sectionList = tokens;
  }
  // One rebinding covers every probe below (`-l -q`, `inDistro`, the
  // resident handshake, the sessions survey): an explicit `--wsl` replaces
  // the module-level default for this whole run, and `--cmd` does the same
  // for the Windows-side reads (registry locale, build, .wslconfig). It
  // comes before the locale probe on purpose — that probe is the first
  // cmd.exe call of a human run, and the test suite answers it through the
  // seam like every other Windows-side read.
  const wslExe = options.wsl.length > 0 ? options.wsl : getWslExe();
  setWslExe(wslExe);
  if (options.cmd.length > 0) setCmdExe(options.cmd);
  // The output language: an explicit `--locale` / `DSH_WSL_DOCTOR_LOCALE`
  // wins without probing; otherwise a human run detects the Windows locale
  // through the registry (fast, no PowerShell startup) — the refusals below
  // render in the detected language too. `--json` honors the same override
  // (the panel passes its active language); without an override it stays
  // English and pays no extra subprocess.
  setDoctorLocale(overrideLocale(options.locale));
  if (!options.json && options.locale.length === 0 && (process.env.DSH_WSL_DOCTOR_LOCALE ?? "").length === 0) {
    // The key path travels as its own argv word, never quoted inside one
    // argument: reached through WSL interop, an embedded double quote comes
    // backslash-escaped and cmd.exe fails the command (the same reason the
    // `.wslconfig` read below hands its path over the same way).
    const query = await run([getCmdExe(), "/c", "reg", "query", "HKCU\\Control Panel\\International", "/v", "LocaleName"]);
    setDoctorLocale(localeFromTag(localeNameFromReg(query.stdout)));
  }
  if (options.fixOwned && (options.install || options.installOnly)) {
    console.error(doctorT("refusal.owned-install"));
    return 2;
  }
  // `--fix-owned` names a fix subset, so it implies the fix loop; the
  // read-only gate below then still refuses it. `--install-only` implies both
  // the install flag and an otherwise narrow fix loop.
  if (options.fixOwned) options.fix = true;
  if (options.installOnly) {
    options.install = true;
    options.fix = true;
  }
  if (options.readOnly && (options.fix || options.install)) return rejectReadOnly();
  const WSL = wslExe;
  const CMD = getCmdExe();
  /** @type {Check[]} */
  const checks = [];
  // A5: per-phase wall clock. The doctor must be fast enough to run twice;
  // the timings make a slow machine visible instead of felt, and give support
  // triage the per-section duration without a separate durations column.
  const runStart = Date.now();
  let phaseStart = Date.now();
  // The package manifest, read once: the peers check and the bundle both need it.
  const manifest = /** @type {{ name?: string, version?: string, peerDependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
  /** @type {Record<string, number>} */
  const timingsMs = {};
  /** Close the open phase under `name` and open the next one.
   * @param {string} name - the phase that just ended. */
  const phase = (name) => {
    timingsMs[name] = Date.now() - phaseStart;
    phaseStart = Date.now();
  };
  /**
   * @param {string} id - the check id.
   * @param {Check["status"]} status - the verdict.
   * @param {string} title - what was checked.
   * @param {string} [detail] - the evidence.
   * @param {string} [remedy] - the next step.
   */
  const check = (id, status, title, detail, remedy) => {
    checks.push({ id, status, title, ...(detail === undefined ? {} : { detail }), ...(remedy === undefined ? {} : { remedy }) });
  };

  // ---- scope ----------------------------------------------------------------
  // `--quick` and `--sections` bound what this run probes and reports: a
  // scoped run still probes `distro.reachable` (the transport gate) but its
  // report carries only the requested sections, and the expensive legs — the
  // resident smokes, the fence smoke, the port survey —
  // run only when their section is selected and the run is not quick. A full
  // run (the default) sets `wanted = null`: every section, no gating.
  const wanted = options.quick
    ? new Set(QUICK_SECTIONS)
    : sectionList !== null
      ? new Set(sectionList)
      : null;
  const quick = options.quick;
  /** Whether a section is in this run's scope. */
  const want = (/** @type {string} */ section) => wanted === null || wanted.has(section);
  /** @type {{ sections: string[], quick: boolean } | undefined} */
  let scope;
  if (wanted !== null) scope = { sections: [...wanted], quick };

  // ---- host platform -------------------------------------------------------
  // One row for the two facts that gate WSL 2 itself: the Windows build (WSL 2
  // needs 19041 or later) and the WSL version string. A build below that floor
  // cannot run the plugin at all, so it fails rather than reading as context;
  // an unreadable host (the doctor running inside a distro without interop)
  // stays `info` — the distro checks below still speak for themselves.
  const windows = await run([CMD, "/c", "ver"]);
  const buildText = /[0-9]+\.[0-9]+\.[0-9]+(?:\.[0-9]+)?/.exec(windows.stdout.replace(/\0/g, ""))?.[0] ?? "";
  const buildNumber = buildText === "" ? 0 : Number(buildText.split(".")[2] ?? 0);
  const version = await run([wslExe, "--version"]);
  const wslVersion = version.stdout.replace(/\0/g, "").split(/\r?\n/).filter((line) => line.trim().length > 0).slice(0, 2).join(" ").trim();
  const platformDetail = [buildText === "" ? "" : `Windows ${buildText}`, wslVersion].filter((part) => part.length > 0).join("; ");
  if (buildText === "" && wslVersion === "") {
    check("host.platform", "info", "Windows and WSL", "neither the Windows build nor the WSL version is readable through cmd.exe — run the doctor from Windows or a WSL with interop enabled");
  } else if (buildNumber > 0 && buildNumber < 19041) {
    check("host.platform", "fail", "Windows and WSL", `${platformDetail} — WSL 2 needs Windows 10 build 19041 or later`, "upgrade Windows to a WSL 2-capable build; this plugin runs commands only in WSL 2 distros");
  } else if (!version.ok || wslVersion === "") {
    check("host.platform", "warn", "Windows and WSL", `${buildText === "" ? "the Windows build is unreadable" : `Windows ${buildText}`}; wsl.exe --version failed — WSL 1 or an old WSL 2 build`, "wsl.exe --update, then confirm the distro runs as WSL 2 (wsl.exe -l -v shows VERSION 2)");
  } else {
    check("host.platform", "ok", "Windows and WSL", platformDetail);
  }

  phase("host");
  // ---- .wslconfig (the global VM config; host-level) ------------------------
  // WSL silently ignores a malformed file, so interop/masking advice can fail
  // to apply without a trace; this parser is where the trap gets named. The
  // read rides cmd.exe (the same interop path `host.platform` uses), which
  // works from Windows and from a WSL with interop regardless of where the
  // automount root sits — the route's own failure is reported, not guessed.
  const userProfile = (await run([CMD, "/c", "echo %USERPROFILE%"])).stdout.replace(/\0/g, "").trim();
  // The mode the file asks for travels to `distro.dns`: a probe that dies
  // under `networkingMode=mirrored` names the class and its remedy instead of
  // the generic one. Empty when the file is unreadable or sets no mode (NAT).
  let networkingMode = "";
  // The path reaches cmd.exe as its own argv word: refused here when it
  // carries a cmd metacharacter, and never quoted inside one argument —
  // reached through WSL interop, an embedded double quote comes
  // backslash-escaped and cmd.exe then fails the read, which this block used
  // to report as "no content (WSL defaults apply)" for a file that exists.
  if (!/^[A-Za-z]:\\[^"&|<>^%]*$/u.test(userProfile)) {
    check("config.wslconfig", "info", ".wslconfig", "USERPROFILE unreadable through cmd.exe — run the doctor from Windows or a WSL with interop to inspect the global VM config");
  } else {
    const wslConfigPath = `${userProfile}\\.wslconfig`;
    // `if exist` tells an absent file — the common case, where WSL defaults
    // apply — from a read that failed for any other reason, whatever the UI
    // language: the route's failure is reported instead of read as "no
    // content". A path carrying parentheses would close cmd's blocks unquoted,
    // so that shape falls back to the bare read.
    const answer = await run(/[()]/u.test(wslConfigPath)
      ? [CMD, "/c", "type", wslConfigPath]
      : [CMD, "/c", "if", "exist", wslConfigPath, "(type", wslConfigPath, ")", "else", "(echo", "DSH_WSLCONFIG_ABSENT", ")"]);
    const text = answer.ok ? answer.stdout.replace(/\0/g, "") : "";
    networkingMode = wslConfigNetworkingMode(text);
    if (!answer.ok) {
      check("config.wslconfig", "info", ".wslconfig", `${wslConfigPath} could not be read through cmd.exe — run the doctor from Windows or a WSL with interop to inspect the global VM config`);
    } else if (text.trim().length === 0 || text.includes("DSH_WSLCONFIG_ABSENT")) {
      check("config.wslconfig", "ok", ".wslconfig", `no content in ${userProfile}\\.wslconfig (WSL defaults apply)`);
    } else {
      const { problems, keyCount } = parseWslConfig(text);
      if (problems.length > 0) {
        check("config.wslconfig", "warn", ".wslconfig", `${keyCount} key(s) read; ${problems.length} finding(s): ${problems.join("; ")}`, `fix ${userProfile}\\.wslconfig, then run "wsl.exe --shutdown" — the VM returns ~8 s later and reads the file fresh`);
      } else {
        check("config.wslconfig", "ok", ".wslconfig", `${keyCount} key(s) parsed from ${userProfile}\\.wslconfig, no findings`);
      }
    }
  }

  const listed = await run([wslExe, "-l", "-q"]);
  const listedText = listed.ok
    ? listed.stdout.replace(/\0/g, "").split(/\r?\n/).map((line) => line.trim().replace(/^\*\s*/u, "")).join("\n")
    : "";
  const distros = listed.ok ? parseDistroList(listedText) : [];
  const partitioned = partitionWslDistros(distros);
  const autoDistros = partitioned.distros.length > 0 ? partitioned.distros : distros;
  if (distros.length === 0) {
    check("host.distros", "fail", "Installed distros", "none", "wsl.exe --list --online lists names; wsl.exe --install -d <name> installs one, then reopen the session");
  } else {
    const skippedNote = partitioned.internal.length > 0 && partitioned.distros.length > 0
      ? ` (internal skipped in auto: ${partitioned.internal.join(", ")})`
      : "";
    check("host.distros", "ok", "Installed distros", `${distros.join(", ")}${skippedNote}`);
  }

  // ---- host volume (the drive holding the distro) ---------------------------
  // `distro.disk` reads the ext4 volume's own `df`; when the Windows volume
  // that holds the VHDX is full, that df still looks healthy and every write
  // fails anyway. The default distro location lives under `%LOCALAPPDATA%`, so
  // that drive is the one this check answers for.
  if (process.platform !== "win32") {
    // `info` here means NOT CHECKED, not passed: the row renders with a check
    // mark in grouped listings, so the detail must say the probe never ran.
    check("host.disk", "info", "Host disk", "not checked — only the Windows entry can read the volume holding the distro (this doctor runs inside a distro)");
  } else {
    const drive = /^([A-Za-z]):/.exec(process.env.LOCALAPPDATA ?? "")?.[1] ?? /^([A-Za-z]):/.exec(ROOT)?.[1] ?? "";
    if (drive === "") {
      check("host.disk", "info", "Host disk", "the volume holding the distro is unknown (%LOCALAPPDATA% is unreadable)");
    } else {
      try {
        const stats = statfsSync(`${drive}:\\`);
        const freeBytes = Number(stats.bavail) * Number(stats.bsize);
        const totalBytes = Number(stats.blocks) * Number(stats.bsize);
        const verdict = hostDiskVerdict(freeBytes, totalBytes);
        check("host.disk", verdict.status, "Host disk", `${drive}: ${verdict.detail} (the default distro location under %LOCALAPPDATA%)`, verdict.remedy);
      } catch (error) {
        check("host.disk", "info", "Host disk", `unreadable (${/** @type {Error} */ (error).message})`);
      }
    }
  }
  // ---- effective configuration (read once, before anything config-gated) ---
  // The blocking verdict answers under the values the user actually runs, so
  // the shipped preset is overlaid by the profile layers before the target
  // set is derived (an effective `distro` pin narrows it) and the session
  // checks below assign their statuses. The `config.effective` row is emitted
  // later, in the config section, so the human output keeps its grouping.
  const dshHomeEarly = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), ".dsh");
  const { config: effective, recognized: configRecognized } = effectiveConfig(dshHomeEarly, ROOT);
  const scopeMode = effective.sessionSandbox;
  /** The status a session-scope prerequisite gets when it is missing. */
  const sessionStatus = () => (scopeMode === "true" ? "fail" : "warn");
  const scopeNote = scopeMode === "auto"
    ? " — sessionSandbox: auto falls back to the per-command bwrap profile"
    : scopeMode === "false"
      ? " — sessionSandbox: false does not use the session scope"
      : "";
  /** Append the config-aware note to a prerequisite's evidence when the scope is not required.
   * @param {string} detail - the prerequisite's own evidence.
   * @returns {string} the evidence, with the fallback named when the scope is optional. */
  const withScopeNote = (detail) => (scopeMode === "true" ? detail : `${detail}${scopeNote}`);
  /** The drive-masking stance in effect, computed with the shipped precedence (interopVisibility over maskWindowsDrive). */
  const interopMasked = effectiveMaskWindowsDrive({
    interopVisibility: effective.interopVisibility === "" ? undefined : /** @type {"visible" | "masked" | "disabled"} */ (effective.interopVisibility),
    maskWindowsDrive: effective.maskWindowsDrive === "true",
  });

  phase("wslconfig");
  // ---- target selection ----------------------------------------------------
  // An explicit `--distro` wins; `--all` checks every installed distro;
  // otherwise the effective configuration decides: `auto` (the shipped
  // default) means the workspace decides, so every installed distro is a
  // candidate and all are checked; `default` resolves to the distro WSL
  // itself marks as default; a pinned name checks exactly that one.
  const runInfo = /** @type {{ distros: string[], config?: EffectiveConfig, timingsMs?: Record<string, number>, scope?: { sections: string[], quick: boolean }, bundle?: { path: string, redact: boolean, manifest: { name?: string, version?: string, peerDependencies?: Record<string, string> } } }} */ ({ distros: [], timingsMs });
  if (options.bundle.length > 0) runInfo.bundle = { path: options.bundle, redact: options.redact, manifest };
  runInfo.config = { ...effective };
  if (options.fix && wanted !== null) {
    console.error(doctorT("refusal.scoped-fix"));
    return 2;
  }
  if (scope !== undefined) runInfo.scope = scope;
  /** The `wsl.exe -l -v` table, parsed once: the default marker feeds target selection, the VERSION column feeds `distro.wsl-mode`. */
  const wslTable = parseWslVerbose((await run([wslExe, "-l", "-v"])).stdout.replace(/\0/g, ""));
  /** @type {string[]} */
  const targets = [];
  if (options.distro.length > 0) targets.push(options.distro);
  else if (options.all) targets.push(...distros);
  else if (effective.distro === "auto") targets.push(...autoDistros);
  else if (effective.distro === "default") {
    const defaultDistro = wslTable.find((entry) => entry.isDefault)?.name;
    targets.push(...(defaultDistro !== undefined ? [defaultDistro] : autoDistros));
  } else targets.push(effective.distro);

  const distrosByLower = new Map(distros.map((name) => [name.toLowerCase(), name]));
  /** @type {string[]} */
  const resolvedTargets = [];
  /** @type {string[]} */
  const missing = [];
  for (const target of targets) {
    const canonical = distros.includes(target) ? target : distrosByLower.get(target.toLowerCase());
    if (canonical === undefined) {
      missing.push(target);
    } else if (!resolvedTargets.includes(canonical)) {
      resolvedTargets.push(canonical);
    }
  }
  if (missing.length > 0) {
    for (const name of missing) {
      checks.push({ id: "distro.present", status: "fail", title: `Distro "${name}"`, detail: `not in [${distros.join(", ")}]`, remedy: `wsl.exe --install -d ${name}; this doctor never installs a distro for you`, distro: name });
    }
    runInfo.distros = missing;
    return report(checks, { json: options.json }, runInfo);
  }
  if (resolvedTargets.length === 0) return report(checks, { json: options.json }, runInfo);
  runInfo.distros = resolvedTargets;


  phase("target");
  /** @type {Map<string, DistroCheckOutcome>} */
  const states = new Map();
  const outcomes = await mapWithConcurrency(resolvedTargets, DISTRO_CONCURRENCY, async (target) => {
    const distroStart = Date.now();
    const outcome = await collectDistroChecks(target, { probeTimeout: options.probeTimeout, effective, wslTable, want, quick, interopMasked, sessionStatus, withScopeNote, networkingMode });
    return { target, outcome, ms: Date.now() - distroStart };
  });
  for (const { target, outcome, ms } of outcomes) {
    checks.push(...outcome.checks);
    states.set(target, outcome);
    timingsMs[`distro:${target}`] = ms;
    phaseStart = Date.now();
  }

  // ---- Windows git trust (WSL change review) ------------------------------
  // The change-review pipeline's discovery call runs the WINDOWS git against
  // a \\wsl.localhost UNC when Windows git is installed; git's
  // dubious-ownership check refuses the share unless it is whitelisted, and
  // the pipeline silently degrades to "git is unavailable" (no diff cards for
  // WSL workspaces). A machine without Windows git is fine too — the provider
  // resolves git to a distro sentinel and routes everything. What the doctor
  // can probe cheaply from here is interop git.exe and its whitelist.
  let winGitOk = false;
  if (quick) {
    // quick profile: the trust check needs interop git.exe and is advice, not
    // a prerequisite — a scoped run leaves it out.
  } else {
  const winGitVersion = await run(["git.exe", "--version"]);
  if (!winGitVersion.ok) {
    check("git.win-safe", "info", "Windows git trust", "Windows git not found through interop — WSL change review uses the distro fallback; host (C:\\...) workspaces would need git for their own review");
  } else {
    winGitOk = true;
    const entries = (await run(["git.exe", "config", "--global", "--get-all", "safe.directory"])).stdout.split(/\r?\n/).filter(Boolean);
    const trust = gitTrustVerdict(entries);
    check("git.win-safe", trust.status, "Windows git trust", trust.detail, trust.remedy);
  }
  }

  phase("git");
  // ---- sessions across running distros (WSL-309) ----------------------------
  // The single-distro checks above answer "is this distro healthy?"; this
  // survey answers "what is running right now, everywhere?" — the concurrent
  // sessions coordinate routing makes possible, made visible. Idle timers are
  // the host process's private state and stay out: a scope's presence and its
  // resident pids are the facts the distro side can attest.
  // The distro lists both surveys share: `run` settles an object
  // ({ ok, stdout, code }); `-q` prints plain names, and the running list's
  // header is dropped by the intersection with them. The default distro
  // carries a localized marker ("ubuntu (默认值)" / "ubuntu (default)") —
  // strip a trailing parenthesized note before the intersection. Both spawns
  // answer the human surveys alone — a `--json` run never reads them.
  const listLines = (/** @type {string | undefined} */ text) => String(text ?? "").replace(/\0/g, "").split(/\r?\n/).map((line) => line.trim().replace(/^\*\s*/u, "")).filter((line) => line.length > 0);
  const distroNames = options.json ? [] : listLines((await run([WSL, "--list", "-q"])).stdout);
  const running = options.json ? [] : listLines((await run([WSL, "--list", "--running"])).stdout).map((line) => line.replace(/\s+\([^)]*\)$/, "")).filter((line) => distroNames.includes(line));
  if (!options.json) {
    console.log("");
    console.log(doctorT("sessions.title"));
    if (running.length === 0) {
      console.log(doctorT("sessions.none"));
    } else {
      for (const d of running) {
        const report = (await inDistro(d, STALE_SCOPE_REPORT)).stdout.trim();
        const lines = report === "none" || report.length === 0 ? [] : report.split(/\r?\n/);
        if (report === "none") {
          console.log(`  ${d}  ${doctorT("sessions.no-user-manager")}`);
          continue;
        }
        if (lines.length === 0) {
          console.log(`  ${d}  ${doctorT("sessions.no-scopes")}`);
          continue;
        }
        for (const line of lines) {
          const m = /^(\S+) (active|stale) pids:(.*)$/.exec(line);
          if (m === null) { console.log(`  ${d}  ${line}`); continue; }
          const scope = m[1] ?? line;
          const state = m[2] ?? "";
          const pidNote = m[3] === "none" ? "" : `  resident pids:${(m[3] ?? "").trim()}`;
          console.log(`  ${d}  ${scope}  ${state}${pidNote}`);
        }
      }
    }
  }

  // ---- listening ports across running distros (WSL-308) ----------------------
  // The port poller serves the model's session (DSH_WSL_PORTS); this survey
  // serves the human, with the two actions the facts imply: the localhost URL
  // WSL2's forwarding already makes reachable, and the netsh line that would
  // extend reach beyond the host (printed, never applied).
  if (!options.json && !quick) {
    const portScript = procNetScript();
    let anyPorts = false;
    for (const d of running) {
      const answer = await inDistro(d, portScript);
      const ports = parseListeningPorts(answer.stdout);
      if (ports.length === 0) continue;
      anyPorts = true;
      const ip = ((await inDistro(d, "hostname -I")).stdout ?? "").trim().split(/\s+/)[0] ?? "";
      console.log("");
      console.log(doctorT("ports.title", { distro: d }));
      for (const port of ports) {
        console.log(`  :${port}  http://localhost:${port}   (LAN: netsh interface portproxy add v4tov4 listenport=${port} listenaddress=0.0.0.0 connectport=${port} connectaddress=${ip})`);
      }
    }
    if (!anyPorts && running.length > 0) console.log(doctorT("ports.none"));
  }

  // ---- peers ---------------------------------------------------------------
  // The host runtime projects a linked plugin's declared peers onto the
  // installation's single copies, so the spawning in-app process hands its
  // resolved set over. When that variable is present it is authoritative even
  // if partial or empty: a peer it omits could not be resolved by the host,
  // and falling back to this process's own lookup would report a stale copy
  // beside the plugin. Only the standalone CLI, with no variable at all,
  // looks in the plugin's tree; there, a peer nobody can see is unchecked
  // rather than failed, because the runtime may project an installation copy.
  const peers = Object.entries(manifest.peerDependencies ?? {});
  const hostPeers = hostPeerVersions();
  const badPeers = [];
  const unknownPeers = [];
  const uncheckedPeers = [];
  let matchedPeers = 0;
  /** Peers matched on the floor but past a line the plugin never claimed. */
  const beyondPeers = [];
  for (const [name, range] of peers) {
    const installed = hostPeers === undefined ? installedPeer(name) : hostPeers[name];
    if (installed === undefined) {
      uncheckedPeers.push(name);
      continue;
    }
    const satisfied = peerSatisfied(installed, range);
    if (satisfied === false) badPeers.push(`${name}: ${installed} (want ${range})`);
    else if (satisfied === undefined) unknownPeers.push(`${name}: ${installed} (range ${range} unchecked)`);
    else {
      matchedPeers += 1;
      // A floor range states no upper bound, so a match alone cannot say the
      // harness is a COMPATIBLE one. Crossing a major version is the point
      // where an unbounded floor stops meaning anything; naming it keeps
      // "match" from reading as "verified against this line".
      const floorMajor = /^>=?\s*\^?v?(\d+)/u.exec(range)?.[1] ?? /^\^?v?(\d+)/u.exec(range)?.[1];
      const installedMajor = /^(\d+)/u.exec(installed)?.[1];
      if (floorMajor !== undefined && installedMajor !== undefined && Number(installedMajor) > Number(floorMajor)) beyondPeers.push(`${name}: ${installed} (line ${floorMajor}.x)`);
    }
  }
  if (badPeers.length === 0) {
    const hostNote = hostPeers === undefined ? "" : " (host runtime)";
    const unknownNote = unknownPeers.length > 0 ? `; ${unknownPeers.length} unrecognized range` : "";
    const uncheckedNote = uncheckedPeers.length > 0
      ? (hostPeers === undefined
        ? `; ${uncheckedPeers.length} not visible to this process (the runtime projects peers from the installation)`
        : `; ${uncheckedPeers.length} not resolved by the host runtime`)
      : "";
    const beyondNote = beyondPeers.length > 0
      ? `; ${beyondPeers.length} past the declared major line (${beyondPeers.join(", ")}) — the floor has no upper bound, so this is a match, not a compatibility claim`
      : "";
    check("peers.versions", "ok", "Peer versions", `${matchedPeers} pinned peer(s) match${hostNote}${unknownNote}${uncheckedNote}${beyondNote}`);
  } else {
    check("peers.versions", "fail", "Peer versions", badPeers.join("; "), "install the peer set this plugin pins (pnpm install in the plugin, or reinstall/upgrade it against this harness); see docs/PEER-PARITY.md");
  }

  phase("surveys");
  // ---- effective configuration (verdict inputs, reported) ------------------
  check("config.effective", configRecognized ? "ok" : "info", "Effective configuration",
    configRecognized
      ? `distro=${effective.distro}, sessionSandbox=${effective.sessionSandbox}, agentBackend=${effective.agentBackend}, sandbox=${effective.sandbox}, maskWindowsDrive=${effective.maskWindowsDrive}, interopVisibility=${effective.interopVisibility || "unset"} — from ${effective.source}${effective.overrides.length > 0 ? ` (overrides: ${effective.overrides.join("; ")})` : ""}`
      : "the shipped preset rows were not recognized; the conservative defaults apply (sessionSandbox: true, so a missing systemd blocks) — see docs/CONFIGURATION.md");

  phase("profiles");
  // ---- profile-patch trap and deprecated keys ------------------------------
  const dshHome = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), ".dsh");
  const profilesDir = join(dshHome, "profiles");
  if (!existsSync(profilesDir)) {
    check("config.deprecated", "info", "Deprecated keys", `no profile layers under ${profilesDir} to scan`);
  } else {
    /** @type {string[]} */
    const trapped = [];
    /** @type {string[]} */
    const retired = [];
    /** @type {string[]} */
    const emptyDistro = [];
    let seen = 0;
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const patch = join(profilesDir, entry.name, "cordis.patch.yml");
      if (!existsSync(patch)) continue;
      seen += 1;
      const text = readFileSync(patch, "utf8");
      // Parsed, not pattern-matched: a comment reading `# substrate: share`
      // used to trip the retired check, and a quoted id, a block-format row or
      // a trailing comment used to slip past the others. The patch document
      // is a sequence of `- id:` rows; only a ROOT-level row is a patch by id
      // (an entry indented under `insert:` adds a real top-level row).
      let doc;
      try {
        doc = parseDocument(text);
      } catch {
        // A patch the parser rejects is reported by the app, not by this scan.
        continue;
      }
      if (isSeq(doc.contents)) {
        for (const item of doc.contents.items) {
          if (!isMap(item)) continue;
          const id = item.items.find((pair) => isScalar(pair.key) && pair.key.value === "id")?.value;
          if (isScalar(id) && (id.value === "wsl-shell" || id.value === "wsl-fs")) trapped.push(entry.name);
        }
      }
      const hasRetiredSubstrate = findPairsDeep(doc.contents, "substrate")
        .some((pair) => isScalar(pair.value) && pair.value.value !== null && String(pair.value.value).trim() === "share");
      if (hasRetiredSubstrate) retired.push(entry.name);
      const hasEmptyDistro = findPairsDeep(doc.contents, "distro")
        .some((pair) => isScalar(pair.value) && pair.value.value === "");
      if (hasEmptyDistro) emptyDistro.push(entry.name);
    }
    if (trapped.length > 0) {
      check("config.preset-trap", "warn", "Nested row patches",
        `root-level id patch for a nested row in: ${trapped.join(", ")} — the wsl-shell / wsl-fs entry matches no top-level row and is ignored`,
        'those names are profile directories; to add these providers at the top level use "- insert:", and to change the preset\'s nested rows replace the whole preset-wsl row. Run "pnpm run preset --check <patch>" for the complete block, or see docs/CONFIGURATION.md#configure-wsl-shell-and-wsl-fs');
    }
    if (retired.length > 0) {
      check("config.deprecated", "fail", "Deprecated keys", `substrate: share in ${retired.join(", ")} — the plugin refuses to boot this profile, because serving the 9p share is exactly what it must not do`, "delete the substrate line (the agent substrate is the only shape), then restart the session — docs/MIGRATION.md#keeping-the-old-spelling");
    } else if (emptyDistro.length > 0) {
      check("config.deprecated", "info", "Deprecated keys", `distro: '' in ${emptyDistro.join(", ")} — empty has meant auto (follow the workspace) since 0.12.0, not WSL's default`, `pin distro: default on both rows to keep the old posture — docs/MIGRATION.md#case-study-distro-0120`);
    } else {
      check("config.deprecated", "ok", "Deprecated keys", `${seen} profile patch(es) scanned, none carry retired keys`);
    }
  }

  const migrationState = join(dshHome, "data", "dsh-plugin-wsl-env", "workspace-migration.json");
  if (!existsSync(migrationState)) {
    check("config.migration", "info", "Legacy WSL workspace upgrade", "no legacy WSL workspace upgrade journal yet");
  } else {
    const journal = readMigrationJournal(migrationState);
    if (journal === undefined) {
      check("config.migration", "warn", "Legacy WSL workspace upgrade", "the workspace migration journal is unreadable");
    } else {
      const entries = Object.values(journal.entries);
      const count = (/** @type {string} */ state) => entries.filter((entry) => entry?.state === state).length;
      const pending = entries.filter((entry) => entry?.state === "pending");
      const skippedOrFailed = entries.filter((entry) => entry?.state === "skipped" || entry?.state === "failed" || entry?.state === "pending");
      const pendingDetail = pending.length > 0 ? `, pending ${pending.length}` : "";
      const detail = `migrated ${count("migrated")}, skipped ${count("skipped")}, failed ${count("failed")}, rolled back ${count("rolledBack")}${pendingDetail}${skippedOrFailed.length > 0 ? ` — ${skippedOrFailed.slice(0, 3).map((entry) => `${entry.workspaceId}: ${entry.reason ?? entry.state}`).join("; ")}` : ""}`;
      check("config.migration", skippedOrFailed.length > 0 ? "warn" : "ok", "Legacy WSL workspace upgrade", detail,
        "open the WSL Environment panel to retry skipped/failed workspaces, or run dsh-wsl-migrate retry <workspaceId>");
    }
  }

  phase("config");

  if (options.fix) {
    await applyFixes({ checks, states, options, effective, winGitOk });
  }

  phase("fix");
  timingsMs.total = Date.now() - runStart;
  return report(checks, { json: options.json }, runInfo);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log("node scripts/doctor.mjs [distro] [--all] [--json] [--quick] [--sections host,sandbox,session,conf,net,agent] [--probe-timeout <ms>] [--wsl <path>] [--cmd <path>] [--fix] [--fix-owned] [--install] [--install-only] [--yes] [--read-only] [--bundle <path>] [--redact] [--locale <tag>]");
  } else {
    process.exitCode = await main(options);
  }
}
