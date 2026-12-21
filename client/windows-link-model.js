/**
 * Browser-side model for the mapped-drive preview strip: parse the closing
 * reply's Markdown links, recognise WSL file paths, and name their Windows
 * drive spelling. Pure data functions only; {@link ./windows-paths.js} owns
 * the fetch store and React rendering.
 */

import { fromMarkdown } from "mdast-util-from-markdown";
import { decodeString } from "micromark-util-decode-string";
import {
  mappedWindowsPath,
  mappingForDistro,
  parseWslUnc,
} from "../lib/windows-path-core.js";

/** @typedef {import("../lib/windows-path-core.js").WslDriveMapping} WslDriveMapping */
/** @typedef {import("../lib/windows-path-core.js").WslUncPath} WslUncPath */
/** @typedef {{ label: string, destination: string }} MarkdownFileLink */
/** @typedef {{ label: string, originalPath: string, windowsPath: string }} MappedFileLink */
/** @typedef {{ checkedAt: number | null, mappings: WslDriveMapping[], error?: string }} WindowsPathView */
/** @typedef {{ type?: string, value?: string, url?: string, children?: MarkdownNode[] }} MarkdownNode */
/** @typedef {import("mdast-util-from-markdown").CompileContext} CompileContext */
/** @typedef {import("mdast-util-from-markdown").Extension} MdastExtension */
/** @typedef {import("mdast-util-from-markdown").Token} MdastToken */

/**
 * A raw Markdown destination is a Windows path when it has a backslash, no
 * URL scheme, and no slash or at least a backslash before a letter or digit
 * (CommonMark would otherwise read `\.` as an escape). A drive letter alone
 * is not a scheme. This mirrors the renderer's own destination extension so
 * UNC links such as `[doc](<\\wsl.localhost\Ubuntu\home\doc.md>)` keep their
 * backslashes here instead of collapsing `\\` into one separator.
 * @param {string} raw - raw destination text.
 * @returns {boolean} whether it is a Windows path destination.
 */
function isWindowsPathDestination(raw) {
  return raw.includes("\\") && !/^[a-z][a-z\d+.-]+:/iu.test(raw)
    && (!raw.includes("/") || /\\[\p{L}\p{N}]/u.test(raw));
}

/**
 * Preserve literal backslashes in Windows paths while still decoding character
 * references. Called from mdast's destination exit hook.
 * @this {CompileContext} mdast compiler context.
 * @param {MdastToken} token - the destination token.
 * @returns {void}
 */
function exitDestination(token) {
  const parsed = this.resume();
  const raw = this.sliceSerialize(token);
  const node = /** @type {{ url?: string } | undefined} */ (this.stack.at(-1));
  if (node !== undefined) node.url = isWindowsPathDestination(raw) ? decodeString(raw.replaceAll("\\", "\\\\")) : /** @type {string} */ (parsed);
}

/** @returns {MdastExtension} the mdast extension. */
function windowsPathDestinations() {
  return { exit: { resourceDestinationString: exitDestination, definitionDestinationString: exitDestination } };
}

/**
 * Visible text of a Markdown node, for a link's human label.
 * @param {unknown} node - an mdast node.
 * @returns {string} concatenated textual content.
 */
function plainText(node) {
  if (typeof node !== "object" || node === null) return "";
  const current = /** @type {MarkdownNode} */ (node);
  if (typeof current.value === "string") return current.value;
  if (!Array.isArray(current.children)) return "";
  return current.children.map(plainText).join("");
}

/**
 * Collect inline Markdown links in document order. Images, code blocks, and
 * literal paths in prose are deliberately not links.
 * @param {unknown} node - an mdast parent or leaf.
 * @param {MarkdownFileLink[]} links - accumulator.
 * @returns {void}
 */
function collectLinks(node, links) {
  if (typeof node !== "object" || node === null) return;
  const current = /** @type {MarkdownNode} */ (node);
  if (current.type === "link" && typeof current.url === "string") {
    const destination = current.url;
    const label = plainText(current).trim();
    links.push({ label: label.length > 0 ? label : destination.split(/[\\/]/u).at(-1) || destination, destination });
    return;
  }
  if (current.type === "image" || current.type === "code" || current.type === "inlineCode") return;
  if (Array.isArray(current.children)) {
    for (const child of current.children) collectLinks(child, links);
  }
}

/**
 * Extract ordinary Markdown link labels and destinations from text.
 * Malformed Markdown yields whatever the parser could recover, never throws.
 * @param {string} markdown - final answer Markdown.
 * @returns {MarkdownFileLink[]} inline links in source order.
 */
export function markdownFileLinks(markdown) {
  if (typeof markdown !== "string" || markdown.length === 0) return [];
  try {
    const tree = /** @type {MarkdownNode} */ (/** @type {unknown} */ (
      fromMarkdown(markdown, { mdastExtensions: [windowsPathDestinations()] })
    ));
    /** @type {MarkdownFileLink[]} */
    const links = [];
    collectLinks(tree, links);
    return links;
  } catch {
    return [];
  }
}

/**
 * Decode one Markdown destination into the path the renderer hands to its
 * file opener. Mirrors the Host UI's local-file destination rules: URLs with
 * another scheme, queries, malformed escapes and control characters are not
 * files; `#L…` fragments and numeric colon suffixes are location only.
 * @param {string} destination - mdast link URL.
 * @returns {string | undefined} the decoded local file path.
 */
export function linkedFilePath(destination) {
  const hash = destination.indexOf("#");
  const withoutFragment = hash < 0 ? destination : destination.slice(0, hash);
  if (withoutFragment.includes("?")) return undefined;
  let path;
  try {
    path = decodeURIComponent(withoutFragment);
  } catch {
    return undefined;
  }
  if (path.length === 0 || /[\u0000-\u001f\u007f]/u.test(path)) return undefined;
  if (!path.startsWith("/") && !path.startsWith("\\") && !/^[A-Za-z]:[\\/]/u.test(path) && URL.canParse(path)) return undefined;
  const suffix = hash < 0 ? /:(\d+)(?::\d+|-(\d+))?$/u.exec(withoutFragment) : null;
  if (suffix !== null) path = path.slice(0, -suffix[0].length);
  return path.length > 0 ? path : undefined;
}

/**
 * Normalize a route reply into a trusted, plain view. Unknown fields and
 * malformed mappings are ignored so one odd record cannot hide the rest.
 * @param {unknown} value - parsed JSON, or an error/undefined while loading.
 * @returns {WindowsPathView} normalized view.
 */
export function parseWindowsPathView(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { checkedAt: null, mappings: [] };
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  /** @type {WslDriveMapping[]} */
  const mappings = [];
  for (const candidate of Array.isArray(record.mappings) ? record.mappings : []) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const row = /** @type {Record<string, unknown>} */ (candidate);
    if (typeof row.drive !== "string" || !/^[A-Z]:$/u.test(row.drive)
      || typeof row.distro !== "string" || row.distro.length === 0
      || typeof row.root !== "string" || typeof row.unc !== "string") continue;
    if (mappings.some((mapping) => mapping.drive === row.drive)) continue;
    mappings.push({ drive: row.drive, root: row.root, distro: row.distro, unc: row.unc });
  }
  const checkedAt = typeof record.checkedAt === "number" && Number.isFinite(record.checkedAt) ? record.checkedAt : null;
  const error = typeof record.error === "string" && record.error.length > 0 ? record.error : undefined;
  return { checkedAt, mappings, ...(error === undefined ? {} : { error }) };
}

/**
 * Convert the WSL file links in one final answer to clickable mapped-drive
 * entries. Absolute UNC links choose the mapping for their own distribution;
 * POSIX paths use the Session's distribution (or the only detected mapping
 * when the Session directory is unavailable). Already-Windows links are left
 * to the normal renderer and do not appear in the strip.
 * @param {string} markdown - closing assistant Markdown.
 * @param {readonly WslDriveMapping[]} mappings - detected mappings.
 * @param {string | undefined} cwd - Session working directory.
 * @returns {MappedFileLink[]} unique mapped targets in first-seen order.
 */
export function mappedMarkdownLinks(markdown, mappings, cwd) {
  if (mappings.length === 0) return [];
  const sessionDistro = parseWslUnc(cwd ?? "")?.distro;
  const sessionMapping = mappingForDistro(mappings, sessionDistro)
    ?? (sessionDistro === undefined && mappings.length === 1 ? mappings[0] : undefined);
  /** @type {Map<string, MappedFileLink>} */
  const result = new Map();
  for (const link of markdownFileLinks(markdown)) {
    const originalPath = linkedFilePath(link.destination);
    if (originalPath === undefined) continue;
    let mapping = sessionMapping;
    const target = parseWslUnc(originalPath);
    if (target !== undefined) mapping = mappingForDistro(mappings, target.distro);
    if (mapping === undefined) continue;
    const windowsPath = mappedWindowsPath(originalPath, mapping, cwd);
    if (windowsPath === undefined || result.has(windowsPath)) continue;
    result.set(windowsPath, { label: link.label, originalPath, windowsPath });
  }
  return [...result.values()];
}
