/**
 * Client-side coverage from Chromium's V8 script coverage.
 *
 * The browser tests bundle `client/index.js` with an inline source map. V8
 * reports character offsets in the generated bundle; this module decodes the
 * source map, samples the generated positions that came from `client/*.js`,
 * and folds the nested V8 count ranges into per-file line and function counts.
 *
 * This intentionally measures the browser-only client. The Node coverage gate
 * still owns `lib/` and `src/`; `pnpm run test:coverage` excludes `client/**`.
 *
 * @module dsh-plugin-wsl/test/browser/coverage
 */
import { readFileSync } from "node:fs";

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * @typedef {{ startOffset: number, endOffset: number, count: number }} V8Range
 * @typedef {{ functionName?: string, ranges: V8Range[], isBlockCoverage?: boolean }} V8Function
 * @typedef {{ url: string, source?: string, functions: V8Function[] }} V8ScriptCoverage
 * @typedef {{ genLine: number, genCol: number, source: string, originalLine: number }} MappingSegment
 * @typedef {{ file: string, linesTotal: number, linesCovered: number, functionsTotal: number, functionsCovered: number }} ClientCoverageFile
 */

/**
 * Decode one base64 VLQ segment from a source-map `mappings` line.
 * @param {string} text - the segment text.
 * @returns {number[]} decoded values.
 */
function decodeVlq(text) {
  /** @type {number[]} */
  const values = [];
  let shift = 0;
  let value = 0;
  for (let index = 0; index < text.length; index += 1) {
    const digit = BASE64.indexOf(text[index] ?? "");
    if (digit < 0) throw new Error(`invalid base64 VLQ digit in source map: ${JSON.stringify(text[index])}`);
    const continuation = (digit & 32) !== 0;
    value += (digit & 31) << shift;
    if (continuation) {
      shift += 5;
      continue;
    }
    values.push((value & 1) === 1 ? -(value >> 1) : value >> 1);
    value = 0;
    shift = 0;
  }
  if (shift !== 0) throw new Error("truncated base64 VLQ segment in source map");
  return values;
}

/**
 * Decode a source map's mappings into per-generated-line segments.
 * @param {string} mappings - the `mappings` field.
 * @param {string[]} sources - the source-map `sources` field.
 * @returns {MappingSegment[][]} segments indexed by zero-based generated line.
 */
export function decodeMappings(mappings, sources) {
  /** @type {number} */
  let previousSource = 0;
  let previousOriginalLine = 0;
  let previousOriginalColumn = 0;
  /** @type {number} */
  let previousName = 0;
  return mappings.split(";").map((line, genLine) => {
    let generatedColumn = 0;
    /** @type {MappingSegment[]} */
    const segments = [];
    for (const text of line.split(",")) {
      if (text.length === 0) continue;
      const values = decodeVlq(text);
      if (values.length === 0) continue;
      generatedColumn += values[0] ?? 0;
      if (values.length >= 4) {
        previousSource += values[1] ?? 0;
        previousOriginalLine += values[2] ?? 0;
        previousOriginalColumn += values[3] ?? 0;
        if (values.length >= 5) previousName += values[4] ?? 0;
        segments.push({
          genLine,
          genCol: generatedColumn,
          source: sources[previousSource] ?? "",
          originalLine: previousOriginalLine,
        });
      }
    }
    segments.sort((a, b) => a.genCol - b.genCol);
    return segments;
  });
}

/**
 * Extract and decode the inline source map emitted by esbuild.
 * @param {string} bundleText - the served bundle source.
 * @returns {{ sources: string[], sourcesContent: string[], mappings: string }} the source map.
 */
export function readInlineSourceMap(bundleText) {
  const match = /sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)/u.exec(bundleText);
  if (match?.[1] === undefined) throw new Error("bundle has no inline source map for client coverage");
  /** @type {{ sources?: unknown, sourcesContent?: unknown, mappings?: unknown }} */
  const map = JSON.parse(Buffer.from(match[1], "base64").toString("utf8"));
  if (!Array.isArray(map.sources) || !map.sources.every((item) => typeof item === "string")) {
    throw new Error("source map sources are not strings");
  }
  if (!Array.isArray(map.sourcesContent) || typeof map.mappings !== "string") {
    throw new Error("source map has no sourcesContent or mappings");
  }
  return {
    sources: map.sources.map((source) => source.replaceAll("\\", "/")),
    sourcesContent: map.sourcesContent.map((content) => (typeof content === "string" ? content : "")),
    mappings: map.mappings,
  };
}

/**
 * Compute zero-based line start offsets in a JS string.
 * @param {string} text - source text.
 * @returns {number[]} offsets of each line's first character.
 */
function lineStartsOf(text) {
  /** @type {number[]} */
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

/**
 * Find the line containing a generated offset.
 * @param {number[]} lineStarts - generated line starts.
 * @param {number} offset - generated character offset.
 * @returns {number} zero-based generated line.
 */
function lineOfOffset(lineStarts, offset) {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((lineStarts[middle] ?? 0) <= offset) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * Create a collector that folds Playwright's JS coverage entries (from
 * `page.coverage.stopJSCoverage()`) into client line/function coverage.
 * @param {string} bundleText - the bundle served at `/bundle.js`.
 * @param {{ clientDir?: string }} [options] - optional source prefix override.
 * @returns {{ add: (entries: V8ScriptCoverage[]) => void, report: () => ClientCoverageFile[] }} collector.
 */
export function createClientCoverage(bundleText, options = {}) {
  const prefix = options.clientDir ?? "client/";
  const map = readInlineSourceMap(bundleText);
  const lineStarts = lineStartsOf(bundleText);
  const decoded = decodeMappings(map.mappings, map.sources);
  /** @type {MappingSegment[][]} */
  const segments = decoded.map((line) => line.map((segment) => ({ ...segment })));
  for (let genLine = 0; genLine < segments.length; genLine += 1) {
    for (const segment of segments[genLine] ?? []) segment.genLine = genLine;
  }
  /** @type {Map<string, Set<number>>} */
  const originalLines = new Map();
  /** @type {Map<number, { source: string, originalLine: number }>} */
  const sampleByOffset = new Map();
  const clientFiles = new Set(map.sources.filter((source) => source.startsWith(prefix) && /\.(?:js|mjs)$/u.test(source)));
  for (const file of clientFiles) originalLines.set(file, new Set());
  /** @type {Array<{ offset: number, source: string, originalLine: number }>} */
  const samples = [];
  for (const line of segments) {
    for (const segment of line) {
      if (!clientFiles.has(segment.source)) continue;
      originalLines.get(segment.source)?.add(segment.originalLine);
      const offset = (lineStarts[segment.genLine] ?? 0) + segment.genCol;
      if (!sampleByOffset.has(offset)) {
        const sample = { offset, source: segment.source, originalLine: segment.originalLine };
        sampleByOffset.set(offset, sample);
        samples.push(sample);
      }
    }
  }
  samples.sort((a, b) => a.offset - b.offset);
  /** @type {Map<string, { file: string, line: number, covered: boolean }>} */
  const lineHits = new Map();
  for (const file of [...clientFiles].sort()) {
    for (const line of originalLines.get(file) ?? []) lineHits.set(`${file}:${line}`, { file, line, covered: false });
  }
  /** @type {Map<string, { file: string, covered: boolean }>} */
  const functionHits = new Map();
  /** @type {Map<string, Set<number>>} */
  const coveredLines = new Map();
  for (const file of clientFiles) coveredLines.set(file, new Set());

  /**
   * Map a generated offset to the closest mapping segment on its line.
   * @param {number} offset - generated character offset.
   * @returns {MappingSegment | undefined} the original mapping.
   */
  const originalAt = (offset) => {
    const line = lineOfOffset(lineStarts, offset);
    const col = offset - (lineStarts[line] ?? 0);
    const list = segments[line] ?? [];
    let low = 0;
    let high = list.length - 1;
    let found;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const candidate = list[middle];
      if (candidate === undefined) break;
      if (candidate.genCol <= col) {
        found = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found;
  };

  /**
   * Flatten V8's nested block ranges into non-overlapping intervals. An inner
   * range overrides its parent so code in a never-taken branch is not counted
   * as covered just because the enclosing function ran.
   * @param {V8Function[]} functions - one script's functions.
   * @returns {Array<{ start: number, end: number, count: number }>} flat intervals.
   */
  const flatten = (functions) => {
    /** @type {Array<{ pos: number, edge: 0 | 1, range: V8Range }>} */
    const events = [];
    for (const fn of functions) {
      for (const range of fn.ranges) {
        if (range.endOffset <= range.startOffset) continue;
        events.push({ pos: range.startOffset, edge: 0, range });
        events.push({ pos: range.endOffset, edge: 1, range });
      }
    }
    events.sort((a, b) => a.pos - b.pos || a.edge - b.edge);
    /** @type {V8Range[]} */
    const active = [];
    /** @type {Array<{ start: number, end: number, count: number }>} */
    const intervals = [];
    let index = 0;
    while (index < events.length) {
      const pos = events[index]?.pos ?? 0;
      while (index < events.length && (events[index]?.pos ?? 0) === pos && events[index]?.edge === 1) {
        const event = events[index];
        if (event !== undefined) {
          const at = active.lastIndexOf(event.range);
          if (at >= 0) active.splice(at, 1);
        }
        index += 1;
      }
      /** @type {V8Range[]} */
      const starting = [];
      while (index < events.length && (events[index]?.pos ?? 0) === pos) {
        const event = events[index];
        if (event !== undefined) starting.push(event.range);
        index += 1;
      }
      starting.sort((a, b) => b.endOffset - a.endOffset);
      active.push(...starting);
      const next = events[index]?.pos;
      const top = active[active.length - 1];
      if (next !== undefined && next > pos && top !== undefined) {
        intervals.push({ start: pos, end: next, count: top.count });
      }
    }
    return intervals;
  };

  /**
   * @param {V8ScriptCoverage[]} entries - coverage rows from one page.
   * @returns {void}
   */
  const add = (entries) => {
    for (const entry of entries) {
      if (!entry.url.endsWith("/bundle.js")) continue;
      const intervals = flatten(entry.functions);
      let sampleIndex = 0;
      for (const interval of intervals) {
        while (sampleIndex < samples.length && (samples[sampleIndex]?.offset ?? 0) < interval.start) sampleIndex += 1;
        for (let index = sampleIndex; index < samples.length; index += 1) {
          const sample = samples[index];
          if (sample === undefined || sample.offset >= interval.end) break;
          if (interval.count <= 0) continue;
          const line = lineHits.get(`${sample.source}:${sample.originalLine}`);
          if (line !== undefined) line.covered = true;
          coveredLines.get(sample.source)?.add(sample.originalLine);
        }
      }
      for (const fn of entry.functions) {
        const range = fn.ranges[0];
        if (range === undefined) continue;
        const mapping = originalAt(range.startOffset);
        if (mapping === undefined || !clientFiles.has(mapping.source)) continue;
        const key = `${mapping.source}:${range.startOffset}`;
        const previous = functionHits.get(key);
        if (previous === undefined) functionHits.set(key, { file: mapping.source, covered: range.count > 0 });
        else if (range.count > 0) previous.covered = true;
      }
    }
  };

  /** @returns {ClientCoverageFile[]} sorted per-file coverage rows. */
  const report = () => {
    /** @type {Map<string, { total: number, covered: number }>} */
    const functionTotals = new Map();
    for (const file of clientFiles) functionTotals.set(file, { total: 0, covered: 0 });
    for (const hit of functionHits.values()) {
      const row = functionTotals.get(hit.file);
      if (row === undefined) continue;
      row.total += 1;
      if (hit.covered) row.covered += 1;
    }
    return [...clientFiles].sort().map((file) => {
      const lines = originalLines.get(file) ?? new Set();
      const functions = functionTotals.get(file) ?? { total: 0, covered: 0 };
      return {
        file,
        linesTotal: lines.size,
        linesCovered: coveredLines.get(file)?.size ?? 0,
        functionsTotal: functions.total,
        functionsCovered: functions.covered,
      };
    });
  };

  return { add, report };
}

/**
 * Load the minimum client-coverage floors that the browser gate enforces.
 * Kept in a small JSON file so a floor change is a reviewable data change.
 * @param {string | URL} [path] - defaults to `client-coverage.json` beside this module.
 * @returns {{ line: number, function: number, files: Record<string, { line: number, function: number }> }} the floors.
 */
export function readClientCoverageFloors(path = new URL("./client-coverage.json", import.meta.url)) {
  /** @type {{ line?: unknown, function?: unknown, files?: unknown }} */
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (typeof raw.line !== "number" || typeof raw.function !== "number" || typeof raw.files !== "object" || raw.files === null) {
    throw new Error("client-coverage.json needs numeric line/function floors and a files object");
  }
  /** @type {Record<string, { line: number, function: number }>} */
  const files = {};
  for (const [name, value] of Object.entries(raw.files)) {
    if (typeof value !== "object" || value === null) throw new Error(`client-coverage.json floor for ${name} is not an object`);
    const row = /** @type {{ line?: unknown, function?: unknown }} */ (value);
    if (typeof row.line !== "number" || typeof row.function !== "number") throw new Error(`client-coverage.json floor for ${name} needs numeric line/function`);
    files[name] = { line: row.line, function: row.function };
  }
  return { line: raw.line, function: raw.function, files };
}

/**
 * Format the client coverage report as one summary plus below-floor rows.
 * @param {ClientCoverageFile[]} rows - per-file rows.
 * @param {{ line: number, function: number, files: Record<string, { line: number, function: number }> }} [floors] - floor overrides for tests.
 * @returns {{ text: string, violations: string[] }} formatted text and floor violations.
 */
export function summarizeClientCoverage(rows, floors = readClientCoverageFloors()) {
  let linesTotal = 0;
  let linesCovered = 0;
  let functionsTotal = 0;
  let functionsCovered = 0;
  const violations = [];
  for (const row of rows) {
    linesTotal += row.linesTotal;
    linesCovered += row.linesCovered;
    functionsTotal += row.functionsTotal;
    functionsCovered += row.functionsCovered;
    const floor = floors.files[row.file] ?? { line: floors.line, function: floors.function };
    const linePct = row.linesTotal === 0 ? 100 : row.linesCovered * 100 / row.linesTotal;
    const functionPct = row.functionsTotal === 0 ? 100 : row.functionsCovered * 100 / row.functionsTotal;
    if (linePct < floor.line) violations.push(`${row.file}: lines ${linePct.toFixed(1)}% < ${floor.line}%`);
    if (functionPct < floor.function) violations.push(`${row.file}: functions ${functionPct.toFixed(1)}% < ${floor.function}%`);
  }
  const linePct = linesTotal === 0 ? 0 : linesCovered * 100 / linesTotal;
  const functionPct = functionsTotal === 0 ? 0 : functionsCovered * 100 / functionsTotal;
  if (linePct < floors.line) violations.push(`client total: lines ${linePct.toFixed(1)}% < ${floors.line}%`);
  if (functionPct < floors.function) violations.push(`client total: functions ${functionPct.toFixed(1)}% < ${floors.function}%`);
  const text = `client-coverage: ${rows.length} file(s), lines ${linePct.toFixed(1)}% (${linesCovered}/${linesTotal}), functions ${functionPct.toFixed(1)}% (${functionsCovered}/${functionsTotal})`;
  return { text, violations };
}
