/**
 * Host-locale catalog loader and check-text localizer for the doctor CLI.
 */

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ── Host-locale output catalogs ──────────────────────────────────────────────
//
// The human output renders in the host's language: the doctor detects the
// Windows locale through the registry (fast, no PowerShell startup), the
// `--locale` flag and `DSH_WSL_DOCTOR_LOCALE` override it, and `--json`
// honors the same override (it stays English without one). This block
// catalogs the fixed skeleton (verdict, summary, section marks, hints) in
// `locale/doctor/{en,zh}.json`; a test pins their key parity. The per-check
// titles/details/remedies go through the paired patterns further down.

/** The languages the doctor's own catalogs ship. @type {Record<string, Record<string, string> | undefined>} */
const CATALOGS = {};
/** The active catalog language; English until a detection or flag selects otherwise. */
let LOCALE = "en";

/**
 * Load one catalog, falling back to the English file when the requested one
 * is missing or unreadable (a truncated install must not break the run).
 *
 * @param {string} name - the catalog language id.
 * @returns {Record<string, string>} the catalog table.
 */
function doctorCatalog(name) {
  if (CATALOGS[name] === undefined) {
    try {
      CATALOGS[name] = JSON.parse(readFileSync(join(ROOT, "locale", "doctor", `${name}.json`), "utf8"));
    } catch {
      CATALOGS[name] = {};
    }
  }
  return CATALOGS[name] ?? {};
}

/**
 * Select the output language. `zh` requires its catalog to have loaded; any
 * other id renders English.
 *
 * @param {string} name - the requested language id.
 */
export function setDoctorLocale(name) {
  LOCALE = name === "zh" && Object.keys(doctorCatalog("zh")).length > 0 ? "zh" : "en";
}

/**
 * Render one catalog message in the active language, substituting
 * `{placeholder}` tokens; a key the active catalog lacks falls back to the
 * English entry.
 *
 * @param {string} key - the catalog key.
 * @param {Record<string, string | number>} [params] - the placeholder values.
 * @returns {string} the rendered line.
 */
export function doctorT(key, params = {}) {
  const template = doctorCatalog(LOCALE)[key] ?? doctorCatalog("en")[key] ?? key;
  return template.replace(/\{(\w+)\}/gu, (whole, name) => (params[name] === undefined ? whole : String(params[name])));
}

// ── Per-check output localization ────────────────────────────────────────────
// The check titles/details/remedies are authored as English at the call sites
// (the model-tool path and the test suite read that English). Rather than
// rewrite every emission, the report localizes the FINAL text: a paired catalog
// (locale/doctor/checks.json) matches the English output against a pattern with
// `{param}` holes and renders the Chinese counterpart with the captured values.
// English returns the text unchanged; an output no pattern matches stays English
// (graceful fallback), so a call-site wording change degrades to English rather
// than to a wrong translation.

/** One paired check-text entry: an English match pattern and its Chinese render. @typedef {{ id: string, field: string, en: string, zh: string }} CheckTextEntry */
/** @type {CheckTextEntry[] | undefined} */
let CHECK_TEXT;

/**
 * Load the paired check-text catalog once; a missing or malformed file yields an
 * empty catalog (every output then stays English).
 * @returns {CheckTextEntry[]} the entries.
 */
function checkTextCatalog() {
  if (CHECK_TEXT === undefined) {
    try {
      const parsed = JSON.parse(readFileSync(join(ROOT, "locale", "doctor", "checks.json"), "utf8"));
      CHECK_TEXT = Array.isArray(parsed) ? parsed : [];
    } catch {
      CHECK_TEXT = [];
    }
  }
  return CHECK_TEXT;
}

/**
 * Match one English output against a pattern with `{param}` holes, capturing the
 * dynamic values. Static text is regex-escaped; each hole becomes a non-greedy
 * capture anchored by the surrounding literals.
 * @param {string} pattern - the English pattern.
 * @param {string} text - the output to match.
 * @returns {Record<string, string> | undefined} the captured params, or undefined when it does not match.
 */
function matchCheckTemplate(pattern, text) {
  /** @type {string[]} */
  const names = [];
  const parts = pattern.split(/\{(\w+)\}/u);
  let source = "^";
  for (let index = 0; index < parts.length; index += 1) {
    if (index % 2 === 0) source += (parts[index] ?? "").replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    else { names.push(parts[index] ?? ""); source += "([\\s\\S]*?)"; }
  }
  const match = text.match(new RegExp(`${source}$`, "u"));
  if (match === null) return undefined;
  /** @type {Record<string, string>} */
  const params = {};
  names.forEach((name, index) => { params[name] = match[index + 1] ?? ""; });
  return params;
}

/**
 * Localize one check output field for the active language. English (the default)
 * and unmatched text return unchanged; a matched pattern renders its Chinese
 * counterpart with the captured values.
 * @param {string} id - the check id.
 * @param {string} field - `title`, `detail` or `remedy`.
 * @param {string | undefined} text - the English output.
 * @returns {string | undefined} the localized output.
 */
export function localizeCheckText(id, field, text) {
  if (LOCALE === "en" || typeof text !== "string" || text.length === 0) return text;
  for (const entry of checkTextCatalog()) {
    if (entry.id !== id || entry.field !== field) continue;
    const params = matchCheckTemplate(entry.en, text);
    if (params !== undefined) return entry.zh.replace(/\{(\w+)\}/gu, (whole, name) => (params[name] === undefined ? whole : params[name]));
  }
  return text;
}

/**
 * Extract the locale name from a `reg query ... /v LocaleName` answer.
 *
 * @param {string} text - the command's stdout.
 * @returns {string} the `LocaleName` value, or "" when the answer names none.
 */
export function localeNameFromReg(text) {
  const match = text.match(/LocaleName\s+REG_SZ\s+(\S+)/);
  return match === null ? "" : match[1] ?? "";
}

/**
 * Map a BCP 47-style tag onto a catalog language: `zh*` renders Chinese,
 * everything else English.
 *
 * @param {string} tag - the locale tag (may be empty).
 * @returns {"en" | "zh"} the catalog language.
 */
export function localeFromTag(tag) {
  return /^zh/iu.test(tag) ? "zh" : "en";
}

/**
 * Resolve the output language: the `--locale` flag wins, then
 * `DSH_WSL_DOCTOR_LOCALE`, then English (the caller probes the registry only
 * when neither override is set).
 *
 * @param {string} flag - the `--locale` value, possibly empty.
 * @returns {"en" | "zh"} the catalog language the overrides select, when they select one.
 */
export function overrideLocale(flag) {
  const tag = flag.length > 0 ? flag : process.env.DSH_WSL_DOCTOR_LOCALE ?? "";
  return tag.length > 0 ? localeFromTag(tag) : "en";
}
