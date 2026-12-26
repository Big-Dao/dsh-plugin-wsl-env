#!/usr/bin/env node
/**
 * Print or write the complete `- id: preset-wsl` block (P0.3 / WSL-103).
 *
 * `wsl-shell` and `wsl-fs` live inside the `preset-wsl` row's `config.plugins`,
 * so a patch that targets them by id changes nothing — the loader logs
 * `patch: entry "wsl-shell" not found` and boots the shipped values. The only
 * route that works is replacing the whole `preset-wsl` row, which must carry
 * every nested plugin verbatim. This helper extracts that row from the shipped
 * `cordis.patch.yml`, applies the common edits, and can validate or write a
 * profile layer.
 *
 *   node scripts/profile-preset.mjs [--distro Debian] [--session-sandbox false|auto]
 *        [--sandbox false] [--mask-windows-drive true] [--agent-backend native]
 *        [--writable-roots '~/.npm,~/.cache'] [--deny-reads '~/.ssh,~/.aws']
 *        [--display-name 'Standard mode (WSL)'] [--description '...']
 *        [--out <profile/cordis.patch.yml>] [--check <file>] [--force]
 *
 * When `--deny-reads` is passed, the helper also appends a matching top-level
 * `- id: subprocess-wsl` override row after `preset-wsl`, keeping all three
 * planes (`wsl-shell`, `wsl-fs`, `subprocess-wsl`) on the same list.
 *
 * With no `--out`/`--check`, the block (with the edits) goes to stdout.
 * `--check` fails loudly on a nested id patch and prints the block to paste.
 * `--out` refuses to overwrite a patch carrying rows this helper does not
 * write (or any other override the new block does not replace) unless
 * `--force`, so it cannot silently drop another override.
 *
 * @module dsh-plugin-wsl/scripts/profile-preset
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs as parseNodeArgs } from "node:util";
import { Document, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { validateDenyReadsConfig } from "../lib/deny-reads.js";
import { findRowDeep } from "./yaml-scan.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = join(ROOT, "cordis.patch.yml");

/**
 * Parse YAML through the `yaml` Document API, rejecting syntax errors while
 * leaving unresolved application tags (`!!js`) intact as warnings.
 * @param {string} text - the YAML source.
 * @param {string} label - the file/block name for error messages.
 * @returns {ReturnType<typeof parseDocument>} the parsed document.
 */
function parseYamlDocument(text, label) {
  let doc;
  try {
    doc = parseDocument(text.replace(/\r\n/gu, "\n"), { prettyErrors: true });
  } catch (error) {
    throw new Error(`profile-preset: ${label} could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (doc.errors.length > 0) {
    throw new Error(`profile-preset: ${label} is not valid YAML: ${doc.errors[0]?.message ?? "parse error"}`);
  }
  return doc;
}

/**
 * Render a document with stable formatting and no trailing newline.
 * @param {Document} doc - the document.
 * @returns {string} the YAML text.
 */
function renderDocument(doc) {
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false }).replace(/\s+$/u, "");
}

/**
 * Build a compact YAML node for one config value; arrays use flow style like
 * the policy editor's output.
 * @param {Document} doc - the target document.
 * @param {unknown} value - the plain JavaScript value.
 * @returns {import("yaml").Node} the created node.
 */
function valueNode(doc, value) {
  const node = doc.createNode(value);
  if (isSeq(node) || isMap(node)) {
    node.flow = true;
    if (isMap(node)) {
      for (const pair of node.items) {
        if (isSeq(pair.value) || isMap(pair.value)) pair.value.flow = true;
      }
    }
  }
  return node;
}

/**
 * A row's `config` mapping for editing, creating an empty mapping when absent
 * and refusing a non-mapping config instead of rewriting it.
 * @param {Document} doc - the target document.
 * @param {import("yaml").YAMLMap} row - the row mapping.
 * @param {string} id - the row id, for the error.
 * @returns {import("yaml").YAMLMap} the editable config mapping.
 */
function editableConfig(doc, row, id) {
  let config = row.get("config");
  if (config === undefined) {
    config = doc.createNode({});
    row.set("config", config);
  }
  if (!isMap(config)) {
    throw new Error(`profile-preset: the "${id}" row's config is not a YAML mapping; edit it manually`);
  }
  return config;
}

/**
 * Set one config key, skipping no-op writes and replacing only the value node.
 * @param {Document} doc - the target document.
 * @param {import("yaml").YAMLMap} config - the config mapping.
 * @param {string} key - the config key.
 * @param {unknown} value - the plain JavaScript value.
 */
function setConfigValue(doc, config, key, value) {
  const current = config.get(key, true);
  if (current !== undefined) {
    const currentValue = isScalar(current) ? current.value : typeof current?.toJSON === "function" ? current.toJSON() : current;
    if (isDeepStrictEqual(currentValue, value)) return;
  }
  const next = valueNode(doc, value);
  if (isScalar(current) || isSeq(current) || isMap(current)) {
    if (current.comment !== undefined) next.comment = current.comment;
    if (current.commentBefore !== undefined) next.commentBefore = current.commentBefore;
    if (current.spaceBefore !== undefined) next.spaceBefore = current.spaceBefore;
  }
  config.set(key, next);
}

/**
 * Build a top-level patch row with a compact `config` mapping.
 * @param {Document} doc - the target document.
 * @param {string} id - the row id.
 * @param {Array<[string, unknown]>} entries - config keys and values in order.
 * @returns {import("yaml").YAMLMap} the row mapping.
 */
function topLevelRow(doc, id, entries) {
  const row = /** @type {import("yaml").YAMLMap<unknown, unknown>} */ (doc.createNode({ id }));
  if (!isMap(row)) throw new Error("profile-preset: could not create a YAML row");
  const config = /** @type {import("yaml").YAMLMap<unknown, unknown>} */ (doc.createNode({}));
  if (!isMap(config)) throw new Error("profile-preset: could not create a YAML config mapping");
  for (const [key, value] of entries) config.set(key, valueNode(doc, value));
  row.set("config", config);
  return row;
}

/**
 * The top-level nested-row ids a profile layer wrongly targets.
 * @param {Document} doc - a parsed profile patch document.
 * @returns {string[]} the offending ids, in file order.
 */
function topLevelNestedRowIds(doc) {
  /** @type {string[]} */
  const found = [];
  if (!isSeq(doc.contents)) return found;
  for (const item of doc.contents.items) {
    if (!isMap(item)) continue;
    const id = item.get("id");
    if ((id === "wsl-shell" || id === "wsl-fs") && !found.includes(id)) found.push(id);
  }
  return found;
}

/**
 * The top-level row ids a parsed profile patch carries, in file order.
 * @param {Document} doc - a parsed profile patch document.
 * @returns {string[]} the row ids.
 */
function topLevelRowIds(doc) {
  /** @type {string[]} */
  const found = [];
  if (!isSeq(doc.contents)) return found;
  for (const item of doc.contents.items) {
    if (!isMap(item)) continue;
    const id = item.get("id");
    if (typeof id === "string") found.push(id);
    else if (item.has("insert")) found.push("insert");
  }
  return found;
}

/**
 * Extract the shipped `preset-wsl` row, dedented to a top-level patch entry.
 * @param {string} source - the `cordis.patch.yml` text.
 * @returns {string} the block, without a trailing newline.
 */
export function presetBlock(source) {
  const doc = parseYamlDocument(source, "cordis.patch.yml");
  const row = findRowDeep(doc.contents, "preset-wsl");
  if (row === undefined) throw new Error("profile-preset: cordis.patch.yml carries no `- id: preset-wsl` row");
  const blockDoc = new Document();
  const seq = /** @type {import("yaml").YAMLSeq} */ (blockDoc.createNode([]));
  if (!isSeq(seq)) throw new Error("profile-preset: could not render the `preset-wsl` block");
  seq.items.push(row.clone());
  blockDoc.contents = seq;
  return renderDocument(blockDoc);
}

/**
 * The top-level nested-row ids a profile layer wrongly targets.
 * @param {string} text - a profile patch file.
 * @returns {string[]} the offending ids, in file order.
 */
export function nestedRowIds(text) {
  const doc = parseYamlDocument(text, "Profile cordis.patch.yml");
  return topLevelNestedRowIds(doc);
}

/**
 * Apply the supported edits to a preset block.
 * @param {string} block - the block from {@link presetBlock}.
 * @param {{ distro?: string, sessionSandbox?: boolean | "auto", sandbox?: boolean, maskWindowsDrive?: boolean, agentBackend?: string, writableRoots?: string[], denyReads?: string[], socketIsolation?: "off" | "session-bus" | "strict", networkIsolation?: "inherit" | "none", interopVisibility?: "visible" | "masked" | "disabled", displayName?: string, description?: string }} edits - the edits.
 * @returns {string} the edited block (plus a matching top-level `subprocess-wsl` row when `denyReads` is set).
 */
export function applyEdits(block, edits) {
  const doc = parseYamlDocument(block, "preset block");
  if (!isSeq(doc.contents)) {
    throw new Error("profile-preset: the preset block is not a top-level YAML sequence; edit it manually");
  }
  const shellRow = findRowDeep(doc.contents, "wsl-shell");
  if (shellRow === undefined) throw new Error('profile-preset: the preset block carries no "wsl-shell" row');
  const fsRow = findRowDeep(doc.contents, "wsl-fs");
  if (fsRow === undefined) throw new Error('profile-preset: the preset block carries no "wsl-fs" row');
  const shellConfig = editableConfig(doc, shellRow, "wsl-shell");
  const fsConfig = editableConfig(doc, fsRow, "wsl-fs");
  const both = /** @type {Array<[string, unknown]>} */ ([
    ["distro", edits.distro],
    ["sessionSandbox", edits.sessionSandbox],
    ["sandbox", edits.sandbox],
    ["maskWindowsDrive", edits.maskWindowsDrive],
    ["socketIsolation", edits.socketIsolation],
    ["interopVisibility", edits.interopVisibility],
  ]);
  for (const [key, value] of both) {
    if (value === undefined) continue;
    setConfigValue(doc, shellConfig, key, value);
    setConfigValue(doc, fsConfig, key, value);
  }
  if (edits.displayName !== undefined || edits.description !== undefined) {
    const presetRow = findRowDeep(doc.contents, "preset-wsl");
    if (presetRow === undefined) throw new Error("profile-preset: the preset block carries no \"preset-wsl\" row");
    const presetConfig = editableConfig(doc, presetRow, "preset-wsl");
    if (edits.displayName !== undefined) setConfigValue(doc, presetConfig, "name", edits.displayName);
    if (edits.description !== undefined) setConfigValue(doc, presetConfig, "description", edits.description);
  }
  if (edits.agentBackend !== undefined) setConfigValue(doc, shellConfig, "agentBackend", edits.agentBackend);
  if (edits.networkIsolation !== undefined) setConfigValue(doc, shellConfig, "networkIsolation", edits.networkIsolation);
  if (edits.writableRoots !== undefined) {
    setConfigValue(doc, shellConfig, "writableRoots", edits.writableRoots);
    setConfigValue(doc, fsConfig, "writableRoots", edits.writableRoots);
  }
  if (edits.denyReads !== undefined) {
    validateDenyReadsConfig(edits.denyReads);
    setConfigValue(doc, shellConfig, "denyReads", edits.denyReads);
    setConfigValue(doc, fsConfig, "denyReads", edits.denyReads);
  }
  if (edits.denyReads !== undefined) {
    /** @type {Array<[string, unknown]>} */
    const entries = [];
    // Omit `distro` when unset rather than writing `distro: ''`, which doctor's
    // `config.deprecated` scan flags and which schema default already provides.
    if (edits.distro !== undefined) entries.push(["distro", edits.distro]);
    entries.push(["denyReads", edits.denyReads]);
    doc.contents.items.push(topLevelRow(doc, "subprocess-wsl", entries));
  }
  /** @type {Array<[string, unknown]>} */
  const sandboxEntries = [];
  if (edits.writableRoots !== undefined) sandboxEntries.push(["writableRoots", edits.writableRoots]);
  if (edits.denyReads !== undefined) sandboxEntries.push(["denyReads", edits.denyReads]);
  if (edits.socketIsolation !== undefined) sandboxEntries.push(["socketIsolation", edits.socketIsolation]);
  if (edits.interopVisibility !== undefined) sandboxEntries.push(["interopVisibility", edits.interopVisibility]);
  if (edits.maskWindowsDrive !== undefined) sandboxEntries.push(["maskWindowsDrive", edits.maskWindowsDrive]);
  if (sandboxEntries.length > 0) {
    doc.contents.items.push(topLevelRow(doc, "sandbox-wsl", sandboxEntries));
  }
  return renderDocument(doc);
}

/**
 * Parse the helper's arguments.
 * @param {string[]} argv - `process.argv.slice(2)`.
 * @returns {{ edits: Record<string, string | boolean | string[]>, out?: string, check?: string, force: boolean }} the options.
 */
function parseArgs(argv) {
  const USAGE = "dsh-wsl-preset / node scripts/profile-preset.mjs [--distro NAME] [--session-sandbox true|false|auto] [--sandbox true|false] [--mask-windows-drive true|false] [--interop-visibility visible|masked|disabled] [--network-isolation inherit|none] [--socket-isolation off|session-bus|strict] [--strict] [--agent-backend auto|native|shell] [--writable-roots 'PATH,...'] [--deny-reads 'PATH,...'] [--display-name 'TEXT'] [--description 'TEXT'] [--out FILE] [--check FILE] [--force]";
  let parsed;
  try {
    parsed = parseNodeArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        distro: { type: "string" },
        "session-sandbox": { type: "string" },
        sandbox: { type: "string" },
        "mask-windows-drive": { type: "string" },
        "agent-backend": { type: "string" },
        "socket-isolation": { type: "string" },
        "network-isolation": { type: "string" },
        "interop-visibility": { type: "string" },
        "writable-roots": { type: "string" },
        "deny-reads": { type: "string" },
        "display-name": { type: "string" },
        description: { type: "string" },
        out: { type: "string" },
        check: { type: "string" },
        strict: { type: "boolean" },
        force: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw new Error(`profile-preset: ${/** @type {Error} */ (error).message}`);
  }
  const values = /** @type {Record<string, string | boolean | undefined>} */ (parsed.values);
  if (values.help === true) {
    console.log(USAGE);
    process.exit(0);
  }
  /** @type {Record<string, string | boolean | string[]>} */
  const edits = {};
  /** @type {{ edits: Record<string, string | boolean | string[]>, out?: string, check?: string, force: boolean }} */
  const options = { edits, force: values.force === true };
  if (values.out !== undefined) options.out = /** @type {string} */ (values.out);
  if (values.check !== undefined) options.check = /** @type {string} */ (values.check);
  if (values.distro !== undefined) {
    if (values.distro === "") throw new Error("profile-preset: --distro needs a name");
    edits.distro = String(values.distro);
  }
  if (values["display-name"] !== undefined) {
    const name = String(values["display-name"]).trim();
    if (name === "") throw new Error("profile-preset: --display-name needs non-empty text");
    edits.displayName = name;
  }
  if (values.description !== undefined) {
    const description = String(values.description).trim();
    if (description === "") throw new Error("profile-preset: --description needs non-empty text");
    edits.description = description;
  }
  if (values["session-sandbox"] !== undefined) edits.sessionSandbox = parseSandboxMode("--session-sandbox", String(values["session-sandbox"]));
  if (values.sandbox !== undefined) edits.sandbox = parseBoolean("--sandbox", String(values.sandbox));
  if (values["mask-windows-drive"] !== undefined) edits.maskWindowsDrive = parseBoolean("--mask-windows-drive", String(values["mask-windows-drive"]));
  if (values["agent-backend"] !== undefined) {
    const value = String(values["agent-backend"]);
    if (!["auto", "native", "shell"].includes(value)) throw new Error(`profile-preset: --agent-backend must be auto, native or shell (got "${value}")`);
    edits.agentBackend = value;
  }
  if (values["socket-isolation"] !== undefined) {
    const value = String(values["socket-isolation"]);
    if (!["off", "session-bus", "strict"].includes(value)) throw new Error(`profile-preset: --socket-isolation must be off, session-bus or strict (got "${value}")`);
    edits.socketIsolation = value;
  }
  if (values["network-isolation"] !== undefined) {
    const value = String(values["network-isolation"]);
    if (!["inherit", "none"].includes(value)) throw new Error(`profile-preset: --network-isolation must be inherit or none (got "${value}")`);
    edits.networkIsolation = value;
  }
  if (values["interop-visibility"] !== undefined) {
    const value = String(values["interop-visibility"]);
    if (!["visible", "masked", "disabled"].includes(value)) throw new Error(`profile-preset: --interop-visibility must be visible, masked or disabled (got "${value}")`);
    edits.interopVisibility = value;
  }
  if (values.strict === true) {
    edits.socketIsolation = "strict";
    edits.maskWindowsDrive = true;
  }
  if (values["writable-roots"] !== undefined) {
    const roots = String(values["writable-roots"]).split(",").map((root) => root.trim()).filter((root) => root.length > 0);
    if (roots.length === 0) throw new Error("profile-preset: --writable-roots needs a comma-separated list of distro paths");
    edits.writableRoots = roots;
  }
  if (values["deny-reads"] !== undefined) {
    const paths = String(values["deny-reads"]).split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    if (paths.length === 0) throw new Error("profile-preset: --deny-reads needs a comma-separated list of distro paths");
    validateDenyReadsConfig(paths);
    edits.denyReads = paths;
  }
  return options;
}

/**
 * Parse one boolean flag value.
 * @param {string} flag - the flag, for the error.
 * @param {string} value - the value.
 * @returns {boolean} the boolean.
 */
function parseBoolean(flag, value) {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`profile-preset: ${flag} takes true or false (got "${value}")`);
}

/**
 * Parse the `--session-sandbox` value: the boolean modes plus `auto`.
 * @param {string} flag - the flag, for the error.
 * @param {string} value - the value.
 * @returns {boolean | "auto"} the mode.
 */
function parseSandboxMode(flag, value) {
  if (value === "auto") return "auto";
  return parseBoolean(flag, value);
}

/**
 * Report a nested id patch with the exact block to paste.
 * @param {string} file - the profile patch.
 * @param {string[]} ids - the offending ids.
 * @param {string} block - the corrected block.
 * @returns {number} the exit status.
 */
function nestedFailure(file, ids, block) {
  console.error(`profile-preset: ${file} patches ${ids.map((id) => `"${id}"`).join(" and ")} by id.`);
  console.error("Those rows live inside preset-wsl's config.plugins; the loader ignores the");
  console.error("entry and boots the shipped values. Replace that entry with this complete");
  console.error("preset-wsl block (it also carries the edits you asked for):");
  console.error("");
  console.error(block);
  return 1;
}

/**
 * Run the helper.
 * @param {string[]} argv - `process.argv.slice(2)`.
 * @returns {number} the exit status.
 */
function main(argv) {
  const options = parseArgs(argv);
  const block = applyEdits(presetBlock(readFileSync(SOURCE, "utf8")), options.edits);

  if (options.check !== undefined) {
    if (!existsSync(options.check)) throw new Error(`profile-preset: no such patch: ${options.check}`);
    const ids = nestedRowIds(readFileSync(options.check, "utf8"));
    if (ids.length > 0) return nestedFailure(options.check, ids, block);
    console.log(`ok: ${options.check} has no nested wsl-shell/wsl-fs id patch`);
  }

  if (options.out !== undefined) {
    /** @type {number | undefined} */
    let existingMode;
    if (existsSync(options.out)) {
      const stat = statSync(options.out);
      if (!stat.isFile()) throw new Error(`profile-preset: ${options.out} exists and is not a file`);
      existingMode = stat.mode & 0o777;
      const existing = readFileSync(options.out, "utf8");
      const existingDoc = parseYamlDocument(existing, "Profile cordis.patch.yml");
      const ids = topLevelNestedRowIds(existingDoc);
      if (ids.length > 0) return nestedFailure(options.out, ids, block);
      // The generated block replaces every row it writes. Any top-level row
      // the block does not carry belongs to someone else and would be lost;
      // refuse unless the caller explicitly asks for the overwrite.
      const generatedIds = new Set(topLevelRowIds(parseYamlDocument(`${block}\n`, "generated preset patch")));
      const extras = isSeq(existingDoc.contents)
        ? topLevelRowIds(existingDoc).filter((id) => !generatedIds.has(id))
        : existingDoc.contents === null ? [] : ["(a non-sequence YAML document)"];
      if (extras.length > 0 && !options.force) {
        console.error(`profile-preset: ${options.out} exists and has other overrides (${extras.join(", ")}); refusing to replace its other overrides (pass --force to overwrite and lose them)`);
        return 1;
      }
    }
    const directory = dirname(options.out);
    mkdirSync(directory, { recursive: true });
    // The temporary lives beside the target: renameSync is atomic and cannot
    // hit EXDEV when the target and the OS temp directory are on different
    // filesystems (Windows drives, mounted profile directories).
    const temporary = join(directory, `.${basename(options.out)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(temporary, `${block}\n`, { encoding: "utf8", mode: existingMode ?? 0o666, flag: "wx" });
      renameSync(temporary, options.out);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // Best effort: the write may not have created the temporary at all.
      }
      throw error;
    }
    console.log(`wrote ${options.out}`);
    return 0;
  }

  if (options.check === undefined) process.stdout.write(`${block}\n`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(/** @type {Error} */ (error).message);
    process.exitCode = 1;
  }
}
