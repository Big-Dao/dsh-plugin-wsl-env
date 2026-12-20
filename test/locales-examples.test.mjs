/**
 * The shipped locale metadata and the example patch layers.
 *
 * The runtime refusal/remedy catalogs live in `src/messages.ts`, where the `zh`
 * table is type-checked against the `en` union, so those keys cannot drift.
 * The per-row locale JSONs (auto-preset, picker, preflight, shell-env,
 * subprocess) and the root plugin metadata are plain metadata with no such
 * check: a missing language file or a key present in one language only
 * silently renders a raw key or the English fallback in that UI. The metadata
 * catalogs ship the host's full shipped-locale set (en, zh, ja, es, fr, de,
 * ru, pt); the doctor CLI catalog stays en/zh — its resolver is the separate
 * `messages.ts` mechanism.
 *
 * `examples/profile.cordis.patch.yml` is copied by hand and is not part of the
 * bundle: it must parse as a patch layer, must not repeat the plugin's own
 * rows, and every entry must be addressable. The real host rows are not in a
 * checkout, so this validates the layer's shape rather than the values.
 *
 *   node test/locales-examples.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEntryYaml } from "@deepseek-ai/cordis-plugin-include";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOCALE = join(ROOT, "locale");
const EXAMPLES = join(ROOT, "examples");

/**
 * Flatten a catalog into leaf entries. Keys may themselves contain dots (the
 * doctor catalog does), so the path is display-only and the value is carried
 * directly.
 * @param {unknown} value - the parsed catalog.
 * @param {string} [prefix] - the display path so far.
 * @param {Array<[string, unknown]>} [out] - the accumulator.
 * @returns {Array<[string, unknown]>} leaf entries.
 */
function flatten(value, prefix = "", out = []) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    out.push([prefix, value]);
    return out;
  }
  for (const [key, child] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    flatten(child, prefix === "" ? key : `${prefix}.${key}`, out);
  }
  return out;
}

const { check, runChecks } = createCheckHarness();

check("every metadata locale namespace ships all eight languages with the same keys", () => {
  const METADATA_LANGS = ["en", "zh", "ja", "es", "fr", "de", "ru", "pt"];
  /** @type {string[]} */
  const namespaces = [];
  for (const entry of readdirSync(LOCALE, { withFileTypes: true })) {
    if (entry.isDirectory()) namespaces.push(entry.name);
  }
  assert.ok(namespaces.length >= 5, `the row catalogs are present (found ${namespaces.join(", ")})`);
  for (const namespace of namespaces.sort()) {
    // The doctor CLI catalog rides the messages.ts resolver (en/zh only).
    const langs = namespace === "doctor" ? ["en", "zh"] : METADATA_LANGS;
    const enLeaves = flatten(JSON.parse(readFileSync(join(LOCALE, namespace, "en.json"), "utf8")));
    for (const lang of langs) {
      const leaves = new Map(flatten(JSON.parse(readFileSync(join(LOCALE, namespace, `${lang}.json`), "utf8"))));
      assert.deepEqual([...leaves.keys()].sort(), enLeaves.map(([key]) => key).sort(), `locale/${namespace}: en and ${lang} expose the same key paths`);
      for (const [key, enValue] of enLeaves) {
        const value = leaves.get(key);
        assert.equal(typeof enValue, "string", `locale/${namespace}: en ${key} is text`);
        assert.equal(typeof value, "string", `locale/${namespace}: ${lang} ${key} is text`);
        assert.ok(/** @type {string} */ (enValue).trim().length > 0, `locale/${namespace}: en ${key} is non-empty`);
        assert.ok(/** @type {string} */ (value).trim().length > 0, `locale/${namespace}: ${lang} ${key} is non-empty`);
      }
    }
  }
});

check("the root client locale files agree on their keys across all eight languages", () => {
  const enLeaves = flatten(JSON.parse(readFileSync(join(LOCALE, "en.json"), "utf8")));
  for (const lang of ["zh", "ja", "es", "fr", "de", "ru", "pt"]) {
    const leaves = flatten(JSON.parse(readFileSync(join(LOCALE, `${lang}.json`), "utf8")));
    assert.deepEqual(leaves.map(([key]) => key).sort(), enLeaves.map(([key]) => key).sort(), `locale/en.json and locale/${lang}.json expose the same key paths`);
  }
});

check("every example patch parses, is addressable, and leaves the bundle rows alone", () => {
  const files = readdirSync(EXAMPLES).filter((name) => name.endsWith(".yml"));
  assert.ok(files.length > 0, "at least one example patch ships");
  // The rows this package's own patch inserts; an example that repeats one
  // would shadow the bundle's row by id.
  const bundle = /** @type {any[]} */ (parseEntryYaml(readFileSync(join(ROOT, "cordis.patch.yml"), "utf8")));
  /** @type {Set<string>} */
  const bundleRowIds = new Set();
  /** @param {any[]} entries */
  const collect = (entries) => {
    for (const entry of entries ?? []) {
      if (typeof entry.id === "string") bundleRowIds.add(entry.id);
      if (typeof entry.name === "string" && entry.name.startsWith("dsh-plugin-wsl-env/")) bundleRowIds.add(entry.name);
      if (entry.group && Array.isArray(entry.config)) collect(entry.config);
    }
  };
  for (const layer of bundle) if (Array.isArray(layer.insert)) collect(layer.insert);

  for (const file of files) {
    const text = readFileSync(join(EXAMPLES, file), "utf8");
    const parsed = parseEntryYaml(text);
    const entries = parsed === undefined ? [] : parsed;
    assert.ok(Array.isArray(entries), `${file}: a top-level patch array`);
    /** @type {Set<string>} */
    const seen = new Set();
    /** @param {any} row */
    const validateRow = (row) => {
      assert.equal(typeof row.id, "string", `${file}: every row is addressable (id)`);
      assert.ok(!seen.has(row.id), `${file}: id ${row.id} appears once`);
      seen.add(row.id);
      assert.ok(!bundleRowIds.has(row.id), `${file}: ${row.id} is the bundle's row, not a profile addition`);
      assert.equal(typeof row.name, "string", `${file}: inserted row ${row.id} names its plugin`);
    };
    for (const entry of /** @type {any[]} */ (entries)) {
      if (entry.insert !== undefined) {
        assert.ok(Array.isArray(entry.insert), `${file}: insert is a list`);
        for (const row of entry.insert) validateRow(row);
      } else {
        assert.equal(typeof entry.id, "string", `${file}: every override is addressable (id)`);
        assert.ok(!seen.has(entry.id), `${file}: id ${entry.id} appears once`);
        seen.add(entry.id);
        assert.ok(!bundleRowIds.has(entry.id), `${file}: ${entry.id} is the bundle's row, not a profile override`);
        if (entry.name !== undefined) assert.equal(typeof entry.name, "string", `${file}: ${entry.id} names a string`);
      }
    }
  }
});

await runChecks("locales-examples");
