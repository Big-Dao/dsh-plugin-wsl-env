/**
 * Report formatter, verdict calculator, and diagnostics bundle writer.
 */

import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { doctorT, localizeCheckText } from "./locale.mjs";
import { sectionOf } from "./parsers.mjs";

/** @typedef {import("./parsers.mjs").Check} Check */
/** @typedef {import("./parsers.mjs").EffectiveConfig} EffectiveConfig */

/**
 * Assemble the report: stamp the blocking flag onto every check, compute the
 * per-distro and overall verdicts, print, and return the exit status.
 *
 * The blocking invariant is structural: a `fail` blocks, everything else does
 * not — config-awareness lives in the statuses (see the session checks), never
 * in a per-id exception here. A `skipped` check is a consequence of a blocker,
 * not a blocker itself.
 *
 * @param {Check[]} checks - the collected checks (distro-scoped ones carry their `distro`).
 * @param {{ json: boolean }} options - the output mode.
 * @param {{ distros?: string[], config?: EffectiveConfig, timingsMs?: Record<string, number>, scope?: { sections: string[], quick: boolean }, bundle?: { path: string, redact: boolean, manifest: { name?: string, version?: string, peerDependencies?: Record<string, string> } } }} [runInfo] - the target distros, the effective configuration, the run scope, the per-phase wall clock, and the bundle request.
 * @returns {number} 0 when the verdict is `ready`, 1 when `blocked`.
 */
export function report(checks, options, runInfo = {}) {
  // Scoped run: keep only the requested sections. `distro.reachable` is the
  // transport gate every scoped run probes, so it always stays — a scoped
  // verdict answers "is this distro healthy *within the requested scope*".
  const wantedSections = runInfo.scope === undefined ? null : new Set(runInfo.scope.sections);
  /** @param {{ id: string }} entry - the check. @returns {boolean} whether it survives the scope. */
  const inScope = (entry) => wantedSections === null || wantedSections.has(sectionOf(entry.id)) || entry.id === "distro.reachable";
  const scoped = checks.filter(inScope);
  const stamped = scoped.map((entry) => ({
    ...entry,
    title: localizeCheckText(entry.id, "title", entry.title) ?? entry.title,
    ...(entry.detail === undefined ? {} : { detail: localizeCheckText(entry.id, "detail", entry.detail) }),
    ...(entry.remedy === undefined ? {} : { remedy: localizeCheckText(entry.id, "remedy", entry.remedy) }),
    blocksFirstCommand: entry.status === "fail",
  }));
  /** @param {string} status - the status to count. @returns {number} how many checks carry it. */
  const count = (status) => stamped.filter((entry) => entry.status === status).length;
  const summary = { ok: count("ok"), warn: count("warn"), fail: count("fail"), info: count("info"), skipped: count("skipped"), unknown: count("unknown") };
  const blockers = stamped.filter((entry) => entry.blocksFirstCommand).map((entry) => entry.id);
  const verdict = blockers.length === 0 ? "ready" : "blocked";
  /** The blockers a distro verdict owns: its own fails plus the host-level ones.
   * @param {string} name - the distro name.
   * @returns {string[]} the blocking ids. */
  const distroBlockers = (name) => stamped
    .filter((entry) => entry.blocksFirstCommand && (entry.distro === name || entry.distro === undefined))
    .map((entry) => entry.id);
  const targets = runInfo.distros ?? [];
  const distroVerdicts = targets.map((name) => ({
    name,
    verdict: distroBlockers(name).length === 0 ? "ready" : "blocked",
    blockers: distroBlockers(name),
  }));
  if (options.json) {
    console.log(JSON.stringify({
      schemaVersion: 2,
      generatedAt: new Date().toISOString(),
      ...(runInfo.config === undefined ? {} : { config: runInfo.config }),
      ...(runInfo.scope === undefined ? {} : { scope: runInfo.scope }),
      checks: stamped,
      summary,
      distroVerdicts,
      verdict,
      blockers,
      ...(runInfo.timingsMs === undefined ? {} : { timingsMs: runInfo.timingsMs }),
    }, null, 2));
  } else {
    console.log(doctorT("app"));
    let section = "";
    let lastDistro = /** @type {string | undefined} */ (undefined);
    for (const entry of stamped) {
      if (entry.distro !== undefined && entry.distro !== lastDistro && targets.length > 1) {
        console.log(`\n[${entry.distro}]`);
        section = "";
        lastDistro = entry.distro;
      }
      const current = entry.id.split(".")[0] ?? "";
      if (current !== section) {
        section = current;
        console.log(`\n${section}`);
      }
      const mark = doctorT(`mark.${entry.status}`);
      console.log(`  ${mark}  ${entry.title}${entry.detail === undefined ? "" : ` — ${entry.detail}`}`);
      if (entry.remedy !== undefined) console.log(doctorT("fix.prefix", { remedy: entry.remedy }));
    }
    const summaryLine = doctorT("summary", { ok: summary.ok, warn: summary.warn, fail: summary.fail, info: summary.info })
      + (summary.skipped > 0 ? doctorT("summary.skipped", { n: summary.skipped }) : "")
      + (summary.unknown > 0 ? doctorT("summary.unknown", { n: summary.unknown }) : "");
    console.log(`\n${summaryLine}`);
    const timingLine = Object.entries(runInfo.timingsMs ?? {}).filter(([key]) => key !== "total").map(([key, ms]) => `${key} ${ms}ms`).join(", ");
    if (timingLine.length > 0) console.log(doctorT("timings", { line: timingLine, total: runInfo.timingsMs?.total ?? "?" }));
    if (verdict === "ready") {
      console.log(targets.length === 1 && targets[0] !== undefined
        ? doctorT("verdict.ready.one", { target: targets[0] })
        : targets.length > 1
          ? doctorT("verdict.ready.many", { targets: targets.join(", ") })
          : doctorT("verdict.ready.none"));
      // A ready run is the one moment the tool has nothing to fix; ask for the
      // feedback that keeps it maintained. Advisory text only: no telemetry,
      // and `--json` keeps stdout to the report.
      console.log(doctorT("verdict.invite"));
    }
    else console.log(doctorT("verdict.blocked", { blockers: blockers.join(", ") }));
    if (summary.fail > 0 || summary.skipped > 0) console.log(doctorT("fix.hint"));
  }
  if (runInfo.bundle !== undefined) {
    const bundle = {
      kind: "dsh-plugin-wsl-env doctor bundle",
      contentNote: "the doctor report, the plugin and peer versions, and the effective configuration. No file contents, no environment variables, no telemetry — attach this file to a setup report.",
      plugin: { name: runInfo.bundle.manifest.name ?? "dsh-plugin-wsl-env", version: runInfo.bundle.manifest.version ?? "", peers: runInfo.bundle.manifest.peerDependencies ?? {} },
      ...(runInfo.config === undefined ? {} : { config: runInfo.config }),
      report: { schemaVersion: 2, generatedAt: new Date().toISOString(), checks: stamped, summary, distroVerdicts, verdict, blockers, ...(runInfo.timingsMs === undefined ? {} : { timingsMs: runInfo.timingsMs }) },
      redacted: runInfo.bundle.redact ? "home and DSH paths replaced with <redacted-*>" : false,
    };
    let payload = `${JSON.stringify(bundle, null, 2)}\n`;
    if (runInfo.bundle.redact) {
      const homeReal = homedir();
      const dshReal = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homeReal, ".dsh");
      // The DISTRO user's home rides the identity row ("shell, /home/name"),
      // and on a real Windows machine it is not the host's home — the split
      // below never touched it, so `--redact` left the distro user name in
      // the bundle. Replace it wherever it appears.
      const distroHome = checks
        .filter((entry) => entry.id === "distro.identity")
        .map((entry) => /^[^,]+, (\/[^,]*)$/.exec(String(entry.detail ?? ""))?.[1] ?? "")
        .filter((value) => value.length > 1);
      // The payload is JSON: a Windows path appears with its backslashes
      // doubled (`C:\\Users\\alice`), so the raw spelling never matched. Each
      // path is replaced in both spellings, longest first, so a home that
      // prefixes another (a distro home under the DSH home) is not cut short.
      /** @type {Array<[string, string]>} */
      const targets = distroHome.map((value) => /** @type {[string, string]} */ ([value, "<redacted-home>"]));
      targets.push([dshReal, "<redacted-dsh-home>"], [homeReal, "<redacted-home>"]);
      const windowsProfile = process.env.USERPROFILE ?? process.env.HOME;
      if (windowsProfile !== undefined && windowsProfile.length > 0) targets.push([windowsProfile, "<redacted-home>"]);
      targets.sort((a, b) => b[0].length - a[0].length);
      for (const [path, token] of targets) {
        for (const spelling of new Set([path, JSON.stringify(path).slice(1, -1)])) {
          payload = payload.split(spelling).join(token);
        }
      }
      // A WSL-hosted run can still report Windows-side paths and the literal
      // `%USERPROFILE%` token from cmd.exe, and the Windows user name is not
      // the host's home directory. Cover both spellings (JSON doubles the
      // backslashes) so the bundle never leaks the Windows profile name.
      payload = payload.replace(/%USERPROFILE%/giu, "<redacted-home>");
      payload = payload.replace(/\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[^\\/"\r\n]+/giu, "<redacted-home>");
    }
    writeFileSync(runInfo.bundle.path, payload);
    // A note about a file, not report content: `--json` keeps stdout to the report.
    console.error(doctorT("bundle.written", { path: runInfo.bundle.path, bytes: payload.length, redacted: runInfo.bundle.redact ? doctorT("bundle.redacted") : "" }));
  }
  return verdict === "blocked" ? 1 : 0;
}
