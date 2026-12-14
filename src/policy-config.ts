/**
 * Peer-free visual policy configuration reader, validator, non-destructive YAML
 * patch editor, and distro toolchain cache detector.
 *
 * Keeps `writableRoots`, `denyReads`, `socketIsolation`, `interopVisibility`,
 * `maskWindowsDrive`, and `networkIsolation` synchronized across the rows that
 * read them (`preset-wsl`'s nested `wsl-shell` and `wsl-fs`, plus top-level
 * `subprocess-wsl`, `fs-routing`, and `sandbox-wsl`) while preserving every
 * unrelated entry and non-policy override in a profile's `cordis.patch.yml`.
 *
 * This is a TypeScript source built to `lib/policy-config.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/policy-config
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { DEFAULT_WSL_PATH, runCapture } from "./wsl.js";

/** Socket masking mode on `wsl-shell`, `wsl-fs`, and `fs-routing`. */
export type SocketIsolationMode = "off" | "session-bus" | "strict";
/** Interop visibility mode on `wsl-shell`, `wsl-fs`, and `fs-routing`. */
export type InteropVisibilityMode = "visible" | "masked" | "disabled";
/** Network namespace mode on `wsl-shell`. */
export type NetworkIsolationMode = "inherit" | "none";
/** Per-session systemd scope isolation mode on `wsl-shell` and `wsl-fs`. */
export type SessionSandboxMode = "auto" | "true" | "false";
/** Resident execution backend mode on `wsl-shell`. */
export type AgentBackendMode = "auto" | "native" | "shell";
/** Derived security posture summary for UI cards. */
export type PolicyPosture = "standard" | "balanced" | "strict" | "custom";

/** Normalized security and writable-cache policy managed by the WSL panel. */
export interface WslPolicyState {
  /** Target WSL distro override (`""` auto, `"default"`, or distro name). */
  distro: string;
  /** Session-scoped systemd sandbox mode across `wsl-shell` and `wsl-fs`. */
  sessionSandbox: SessionSandboxMode;
  /** Session-runtime agent backend mode on `wsl-shell`. */
  agentBackend: AgentBackendMode;
  /** Distro directories granted read-write access under `workspace-write`. */
  writableRoots: string[];
  /**
   * Per-distro overrides of {@link writableRoots}: a distro named here grants
   * exactly that list instead of the shared one, and an empty list grants
   * nothing extra in it. This is what keeps a cache list written for one
   * distro from refusing every command in another.
   */
  writableRootsByDistro: Record<string, string[]>;
  /** Distro paths hidden inside confined sessions (`wsl-shell`, `wsl-fs`, `subprocess-wsl`). */
  denyReads: string[];
  /** Host/user/container socket masking stance. */
  socketIsolation: SocketIsolationMode;
  /** WSL interop transport visibility inside `bwrap`. */
  interopVisibility: InteropVisibilityMode;
  /** Whether `/mnt` (Windows drives) is shadowed by an empty tmpfs inside `bwrap`. */
  maskWindowsDrive: boolean;
  /** Whether network namespace isolation (`--unshare-net`) is enabled on `wsl-shell`. */
  networkIsolation: NetworkIsolationMode;
}

/** Curated preset definition for a toolchain cache or credential group. */
export interface PolicyPathPreset {
  readonly id: string;
  readonly paths: readonly string[];
}

/** Security preset values excluding per-machine `writableRoots` and `denyReads`. */
export interface SecurityPosturePreset {
  readonly socketIsolation: SocketIsolationMode;
  readonly interopVisibility: InteropVisibilityMode;
  readonly maskWindowsDrive: boolean;
  readonly networkIsolation: NetworkIsolationMode;
}

/** Result of reading the effective policy from a profile's `cordis.patch.yml`. */
export interface PolicyInspection {
  readonly policy: WslPolicyState;
  readonly posture: PolicyPosture;
  readonly hasOverrides: boolean;
  readonly drifts: string[];
  readonly nestedRowIds: string[];
  readonly editable: boolean;
  readonly readonlyReason?: string;
}

/** Distro cache probe outcome returned by `detectDistroToolchainCaches`. */
export interface DetectedToolchainCaches {
  readonly detectedPresets: string[];
  readonly detectedPaths: string[];
}

/** Result of creating missing `writableRoots` directories inside a distro. */
export interface EnsureWritableRootsResult {
  readonly created: string[];
  readonly existing: string[];
  readonly rejected: Array<{ path: string; reason: string }>;
}

/** Shipped defaults when no profile patch overrides policy keys. */
export const DEFAULT_POLICY: WslPolicyState = Object.freeze({
  distro: "",
  sessionSandbox: "auto",
  agentBackend: "auto",
  writableRoots: [],
  writableRootsByDistro: Object.freeze({}) as Record<string, string[]>,
  denyReads: [],
  socketIsolation: "off",
  interopVisibility: "visible",
  maskWindowsDrive: false,
  networkIsolation: "inherit",
});

/** Named security postures offered in the WSL panel. */
export const SECURITY_POSTURES: Readonly<Record<"standard" | "balanced" | "strict", SecurityPosturePreset>> = Object.freeze({
  standard: Object.freeze({
    socketIsolation: "off",
    interopVisibility: "visible",
    maskWindowsDrive: false,
    networkIsolation: "inherit",
  }),
  balanced: Object.freeze({
    socketIsolation: "session-bus",
    interopVisibility: "visible",
    maskWindowsDrive: false,
    networkIsolation: "inherit",
  }),
  strict: Object.freeze({
    socketIsolation: "strict",
    interopVisibility: "masked",
    maskWindowsDrive: true,
    networkIsolation: "inherit",
  }),
});

/** Common Linux toolchain cache presets toggled from the WSL panel. */
export const TOOLCHAIN_CACHE_PRESETS: readonly PolicyPathPreset[] = Object.freeze([
  Object.freeze({ id: "npm", paths: Object.freeze(["~/.npm"]) }),
  Object.freeze({ id: "pnpm", paths: Object.freeze(["~/.local/share/pnpm"]) }),
  Object.freeze({ id: "yarn", paths: Object.freeze(["~/.cache/yarn"]) }),
  Object.freeze({ id: "cargo", paths: Object.freeze(["~/.cargo/registry", "~/.cargo/git"]) }),
  Object.freeze({ id: "cache", paths: Object.freeze(["~/.cache"]) }),
  Object.freeze({ id: "go", paths: Object.freeze(["~/go/pkg/mod"]) }),
]);

/** Common sensitive credential path presets for `denyReads`. */
export const DENY_READS_PRESETS: readonly PolicyPathPreset[] = Object.freeze([
  Object.freeze({ id: "ssh", paths: Object.freeze(["~/.ssh"]) }),
  Object.freeze({ id: "aws", paths: Object.freeze(["~/.aws"]) }),
  Object.freeze({ id: "gnupg", paths: Object.freeze(["~/.gnupg"]) }),
  Object.freeze({ id: "gh", paths: Object.freeze(["~/.config/gh"]) }),
  Object.freeze({ id: "kube", paths: Object.freeze(["~/.kube"]) }),
  Object.freeze({ id: "docker", paths: Object.freeze(["~/.docker"]) }),
  Object.freeze({ id: "tokens", paths: Object.freeze(["~/.npmrc", "~/.netrc"]) }),
]);

const MAX_LIST_ITEMS = 64;
const MAX_PATH_LENGTH = 512;
const MAX_DISTRO_LENGTH = 128;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;
const DOT_DOT_SEGMENT_RE = /(?:^|\/)\.\.(?:$|\/)/u;
const DISTRO_NAME_RE = /^[A-Za-z0-9._-]+$/u;
const ROW_START = /^ {4}- id: preset-wsl\s*$/m;
const SOCKET_MODES = new Set<SocketIsolationMode>(["off", "session-bus", "strict"]);
const INTEROP_MODES = new Set<InteropVisibilityMode>(["visible", "masked", "disabled"]);
const NETWORK_MODES = new Set<NetworkIsolationMode>(["inherit", "none"]);
const SESSION_SANDBOX_MODES = new Set<SessionSandboxMode>(["auto", "true", "false"]);
const AGENT_BACKEND_MODES = new Set<AgentBackendMode>(["auto", "native", "shell"]);

/** Input failed schema, path, or conflict validation (HTTP 400). */
export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyValidationError";
  }
}

/** Existing profile patch file uses an unsupported layout (HTTP 409). */
export class PolicyPatchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyPatchFormatError";
  }
}

/** Clone a policy object with fresh arrays. */
export function clonePolicy(policy: WslPolicyState): WslPolicyState {
  return {
    distro: policy.distro,
    sessionSandbox: policy.sessionSandbox,
    agentBackend: policy.agentBackend,
    writableRoots: [...policy.writableRoots],
    writableRootsByDistro: Object.fromEntries(
      Object.entries(policy.writableRootsByDistro ?? {}).map(([name, values]) => [name, [...values]]),
    ),
    denyReads: [...policy.denyReads],
    socketIsolation: policy.socketIsolation,
    interopVisibility: policy.interopVisibility,
    maskWindowsDrive: policy.maskWindowsDrive,
    networkIsolation: policy.networkIsolation,
  };
}

/**
 * Derive the named security posture matching `policy`, or `"custom"`.
 */
export function derivePosture(policy: Pick<WslPolicyState, "socketIsolation" | "interopVisibility" | "maskWindowsDrive" | "networkIsolation">): PolicyPosture {
  for (const name of ["standard", "balanced", "strict"] as const) {
    const preset = SECURITY_POSTURES[name];
    if (
      policy.socketIsolation === preset.socketIsolation
      && policy.interopVisibility === preset.interopVisibility
      && policy.maskWindowsDrive === preset.maskWindowsDrive
      && policy.networkIsolation === preset.networkIsolation
    ) {
      return name;
    }
  }
  return "custom";
}

function comparablePathKey(value: string): string {
  const collapsed = value.replace(/\/+/gu, "/");
  const base = collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
  if (base === "~") return "/$HOME";
  if (base.startsWith("~/")) return `/$HOME/${base.slice(2)}`;
  return `/$ABS${base}`;
}

function normalizeWritableRoots(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new PolicyValidationError("writableRoots must be an array of distro paths");
  }
  if (raw.length > MAX_LIST_ITEMS) {
    throw new PolicyValidationError(`writableRoots supports at most ${MAX_LIST_ITEMS} entries`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new PolicyValidationError("writableRoots entries must be strings");
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      throw new PolicyValidationError("writableRoots entries must not be empty");
    }
    if (trimmed.length > MAX_PATH_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
      throw new PolicyValidationError(`writableRoots entry "${trimmed}" exceeds limits or contains control characters`);
    }
    if (trimmed !== "~" && !trimmed.startsWith("~/") && !trimmed.startsWith("/")) {
      throw new PolicyValidationError(`writableRoots entry "${trimmed}" must start with "/" or "~/"`);
    }
    if (DOT_DOT_SEGMENT_RE.test(trimmed)) {
      throw new PolicyValidationError(`writableRoots entry "${trimmed}" must not contain ".." segments`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function normalizeDenyReads(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new PolicyValidationError("denyReads must be an array of distro paths");
  }
  if (raw.length > MAX_LIST_ITEMS) {
    throw new PolicyValidationError(`denyReads supports at most ${MAX_LIST_ITEMS} entries`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new PolicyValidationError("denyReads entries must be strings");
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      throw new PolicyValidationError("denyReads entries must not be empty");
    }
    if (trimmed.length > MAX_PATH_LENGTH || CONTROL_CHARS_RE.test(trimmed)) {
      throw new PolicyValidationError(`denyReads entry "${trimmed}" exceeds limits or contains control characters`);
    }
    if (DOT_DOT_SEGMENT_RE.test(trimmed)) {
      throw new PolicyValidationError(`denyReads entry "${trimmed}" must not contain ".." segments`);
    }
    try {
      validateDenyReadsConfig([trimmed]);
    } catch (error) {
      throw new PolicyValidationError(error instanceof Error ? error.message : String(error));
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/** A distro name accepted as a `writableRootsByDistro` key. */
const DISTRO_KEY_RE = /^[A-Za-z0-9._-]+$/u;
const MAX_DISTRO_KEY_LENGTH = 128;

/**
 * Normalize `writableRootsByDistro`: every key names one distro, every value
 * obeys the `writableRoots` rules, and keys are sorted so the written YAML and
 * the inspected state compare deterministically.
 */
function normalizeWritableRootsByDistro(raw: unknown): Record<string, string[]> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PolicyValidationError("writableRootsByDistro must be an object mapping distro names to path lists");
  }
  const source = raw as Record<string, unknown>;
  const names = Object.keys(source).sort();
  if (names.length > MAX_LIST_ITEMS) {
    throw new PolicyValidationError(`writableRootsByDistro supports at most ${MAX_LIST_ITEMS} distros`);
  }
  const result: Record<string, string[]> = {};
  for (const name of names) {
    if (name.length === 0 || name.length > MAX_DISTRO_KEY_LENGTH || !DISTRO_KEY_RE.test(name)) {
      throw new PolicyValidationError(
        `writableRootsByDistro key ${JSON.stringify(name)} must be a distro name (letters, digits, ".", "_", "-")`,
      );
    }
    result[name] = normalizeWritableRoots(source[name]);
  }
  return result;
}

/**
 * Serialize the per-distro overrides as one YAML flow mapping. JSON is a subset
 * of YAML, so one line carries the whole map and the row editor's scalar
 * reader (and every other YAML parser) reads it back unchanged.
 *
 * @param map - the normalized overrides.
 * @returns the one-line mapping, or undefined when there are none.
 */
function formatWritableRootsByDistro(map: Record<string, string[]>): string | undefined {
  const names = Object.keys(map);
  if (names.length === 0) return undefined;
  return JSON.stringify(Object.fromEntries(names.map((name) => [name, map[name] ?? []])));
}

/** Whether two per-distro override maps name the same distros and paths. */
function sameWritableRootsByDistro(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (b[key] === undefined || !sameStringList(a[key] ?? [], b[key] ?? [])) return false;
  }
  return true;
}

function normalizeDistroValue(raw: unknown): string {
  if (raw === undefined) return DEFAULT_POLICY.distro;
  if (typeof raw !== "string") {
    throw new PolicyValidationError("distro must be a string");
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "default") return trimmed;
  if (trimmed.length > MAX_DISTRO_LENGTH || CONTROL_CHARS_RE.test(trimmed) || !DISTRO_NAME_RE.test(trimmed)) {
    throw new PolicyValidationError(`Invalid distro name "${trimmed}"`);
  }
  return trimmed;
}

function formatYamlDistroValue(distro: string): string {
  if (distro === "") return "''";
  if (/^(?:true|false|yes|no|on|off|null|~)$/iu.test(distro) || /^[0-9.]+$/u.test(distro)) {
    return JSON.stringify(distro);
  }
  return distro;
}

/**
 * Validate and normalize incoming policy state, rejecting invalid paths and
 * `writableRoots`/`denyReads` overlap.
 *
 * @throws {PolicyValidationError} when any field is invalid or conflicting.
 */
export function validatePolicyInput(raw: unknown): WslPolicyState {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PolicyValidationError("Policy payload must be a JSON object");
  }
  const record = raw as Record<string, unknown>;
  const distro = normalizeDistroValue(record.distro);

  const sessionSandbox = record.sessionSandbox === undefined ? DEFAULT_POLICY.sessionSandbox : record.sessionSandbox;
  if (typeof sessionSandbox !== "string" || !SESSION_SANDBOX_MODES.has(sessionSandbox as SessionSandboxMode)) {
    throw new PolicyValidationError(`Invalid sessionSandbox "${String(sessionSandbox)}"`);
  }

  const agentBackend = record.agentBackend === undefined ? DEFAULT_POLICY.agentBackend : record.agentBackend;
  if (typeof agentBackend !== "string" || !AGENT_BACKEND_MODES.has(agentBackend as AgentBackendMode)) {
    throw new PolicyValidationError(`Invalid agentBackend "${String(agentBackend)}"`);
  }

  const writableRoots = normalizeWritableRoots(record.writableRoots);
  const writableRootsByDistro = normalizeWritableRootsByDistro(record.writableRootsByDistro);
  const denyReads = normalizeDenyReads(record.denyReads);

  const socketIsolation = record.socketIsolation === undefined ? DEFAULT_POLICY.socketIsolation : record.socketIsolation;
  if (typeof socketIsolation !== "string" || !SOCKET_MODES.has(socketIsolation as SocketIsolationMode)) {
    throw new PolicyValidationError(`Invalid socketIsolation "${String(socketIsolation)}"`);
  }

  const interopVisibility = record.interopVisibility === undefined ? DEFAULT_POLICY.interopVisibility : record.interopVisibility;
  if (typeof interopVisibility !== "string" || !INTEROP_MODES.has(interopVisibility as InteropVisibilityMode)) {
    throw new PolicyValidationError(`Invalid interopVisibility "${String(interopVisibility)}"`);
  }

  const maskWindowsDrive = record.maskWindowsDrive === undefined ? DEFAULT_POLICY.maskWindowsDrive : record.maskWindowsDrive;
  if (typeof maskWindowsDrive !== "boolean") {
    throw new PolicyValidationError("maskWindowsDrive must be a boolean");
  }

  const networkIsolation = record.networkIsolation === undefined ? DEFAULT_POLICY.networkIsolation : record.networkIsolation;
  if (typeof networkIsolation !== "string" || !NETWORK_MODES.has(networkIsolation as NetworkIsolationMode)) {
    throw new PolicyValidationError(`Invalid networkIsolation "${String(networkIsolation)}"`);
  }

  // The conflict rule holds per distro: a path granted in one distro and
  // hidden in all of them is still a conflict, because `denyReads` is global.
  for (const writePath of [...writableRoots, ...Object.values(writableRootsByDistro).flat()]) {
    const wKey = comparablePathKey(writePath);
    for (const denyPath of denyReads) {
      const dKey = comparablePathKey(denyPath);
      if (
        wKey === dKey
        || wKey.startsWith(`${dKey}/`)
        || dKey.startsWith(`${wKey}/`)
        || (dKey === "/$HOME" && wKey.startsWith("/$HOME/"))
        || (wKey === "/$HOME" && dKey.startsWith("/$HOME/"))
      ) {
        throw new PolicyValidationError(`Conflict between writableRoots ("${writePath}") and denyReads ("${denyPath}")`);
      }
    }
  }

  return {
    distro,
    sessionSandbox: sessionSandbox as SessionSandboxMode,
    agentBackend: agentBackend as AgentBackendMode,
    writableRoots,
    writableRootsByDistro,
    denyReads,
    socketIsolation: socketIsolation as SocketIsolationMode,
    interopVisibility: interopVisibility as InteropVisibilityMode,
    maskWindowsDrive,
    networkIsolation: networkIsolation as NetworkIsolationMode,
  };
}

/**
 * Extract the shipped `preset-wsl` row from package `cordis.patch.yml`, dedented
 * to top-level indentation.
 */
export function extractShippedPresetBlock(shippedSource: string): string {
  const normalized = shippedSource.replace(/\r\n/gu, "\n");
  const match = ROW_START.exec(normalized);
  if (match === null) {
    throw new Error("policy-config: shipped cordis.patch.yml carries no `- id: preset-wsl` row");
  }
  return normalized.slice(match.index).replace(/^ {4}/gm, "").replace(/\s+$/u, "");
}

/** Top-level nested-row ids mistakenly written at root scope. */
export function findNestedRowIds(text: string): string[] {
  const found: string[] = [];
  for (const line of text.replace(/\r\n/gu, "\n").split("\n")) {
    const match = /^ {0,4}-\s*id:\s*(['"]?)(wsl-shell|wsl-fs)\1\s*$/u.exec(line);
    const id = match?.[2];
    if (id !== undefined && !found.includes(id)) found.push(id);
  }
  return found;
}

/** One parsed top-level entry from a profile `cordis.patch.yml`. */
export interface TopLevelPatchEntry {
  readonly id?: string;
  readonly raw: string;
}

/** Parsed representation of a profile `cordis.patch.yml` file. */
export interface ParsedPatchDocument {
  readonly preamble: string;
  readonly entries: TopLevelPatchEntry[];
}

function extractEntryId(lines: readonly string[]): string | undefined {
  const first = lines[0] ?? "";
  const inline = /^-\s*id:\s*(['"]?)([A-Za-z0-9_.-]+)\1\s*(?:#.*)?$/u.exec(first);
  if (inline?.[2] !== undefined) return inline[2];
  return undefined;
}

/**
 * Split a profile `cordis.patch.yml` into leading comments and top-level `- ...`
 * entries without re-serializing unrelated rows.
 *
 * @throws {PolicyPatchFormatError} if non-empty content is not a YAML block sequence.
 */
export function splitTopLevelPatchEntries(text: string): ParsedPatchDocument {
  const normalized = text.replace(/\r\n/gu, "\n");
  const lines = normalized.split("\n");
  let index = 0;
  const preambleLines: string[] = [];
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      preambleLines.push(line);
      index += 1;
      continue;
    }
    break;
  }
  const preamble = preambleLines.join("\n").replace(/\n+$/u, "");
  if (index >= lines.length) {
    return { preamble, entries: [] };
  }
  const firstBody = (lines[index] ?? "").trim();
  if (firstBody === "[]") {
    const rest = lines.slice(index + 1).every((line) => line.trim().length === 0 || line.trim().startsWith("#"));
    if (rest) return { preamble, entries: [] };
  }
  if (!/^-\s+/u.test(lines[index] ?? "")) {
    throw new PolicyPatchFormatError("Profile cordis.patch.yml is not a top-level YAML block list; edit it manually");
  }

  const entries: TopLevelPatchEntry[] = [];
  let current: string[] = [];
  for (; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^-\s+/u.test(line)) {
      if (current.length > 0) {
        const trimmedEntry = current.join("\n").replace(/\n+$/u, "");
        entries.push({ id: extractEntryId(trimmedEntry.split("\n")), raw: trimmedEntry });
      }
      current = [line];
      continue;
    }
    if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
      throw new PolicyPatchFormatError("Profile cordis.patch.yml contains non-sequence top-level content; edit it manually");
    }
    current.push(line);
  }
  if (current.length > 0) {
    const trimmedEntry = current.join("\n").replace(/\n+$/u, "");
    entries.push({ id: extractEntryId(trimmedEntry.split("\n")), raw: trimmedEntry });
  }
  return { preamble, entries };
}

function rowBlockInEntry(block: string, rowId: string): string {
  const lines = block.split("\n");
  const pattern = new RegExp(`^\\s*-\\s*id:\\s*(['"]?)${rowId}\\1\\s*(?:#.*)?$`, "u");
  const start = lines.findIndex((line) => pattern.test(line));
  if (start < 0) return "";
  const header = lines[start] ?? "";
  const indent = header.length - header.trimStart().length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (line.trim().length > 0 && line.length - line.trimStart().length <= indent) break;
    end += 1;
  }
  return lines.slice(start, end).join("\n");
}

function rowKey(block: string, key: string): string | undefined {
  if (block.length === 0) return undefined;
  const match = new RegExp(`^\\s*${key}:\\s*(.*)$`, "mu").exec(block);
  if (match === null) return undefined;
  const raw = (match[1] ?? "").replace(/\s+#.*$/u, "").trim();
  if (raw.length === 0) return "";
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

function rowList(block: string, key: string): string[] | undefined {
  if (block.length === 0) return undefined;
  const lines = block.split("\n");
  const pattern = new RegExp(`^(\\s*)${key}:\\s*(.*)$`, "u");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = pattern.exec(line);
    if (match === null) continue;
    const indent = (match[1] ?? "").length;
    let value = (match[2] ?? "").replace(/\s+#.*$/u, "").trim();
    if (value.startsWith("[")) {
      let depth = flowDepthDelta(value);
      let probe = i + 1;
      while (depth > 0 && probe < lines.length) {
        const continuation = (lines[probe] ?? "").replace(/\s+#.*$/u, "").trim();
        depth += flowDepthDelta(continuation);
        value += ` ${continuation}`;
        probe += 1;
      }
      try {
        const parsed = JSON.parse(value) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0);
        }
      } catch {
        // Fall through to single-quoted YAML flow list parsing.
      }
      const inner = value.slice(1, value.endsWith("]") ? -1 : undefined);
      const items: string[] = [];
      for (const item of inner.matchAll(/'([^']*)'|"([^"]*)"|([^,\s][^,]*)/gu)) {
        const raw = (item[1] ?? item[2] ?? item[3] ?? "").trim();
        if (raw.length > 0) items.push(raw.replace(/^['"]|['"]$/gu, ""));
      }
      return items;
    }
    if (value.length > 0) return [value.replace(/^['"]|['"]$/gu, "")];
    const items: string[] = [];
    for (let next = i + 1; next < lines.length; next += 1) {
      const nextLine = lines[next] ?? "";
      if (nextLine.trim().length === 0 || nextLine.trim().startsWith("#")) continue;
      const item = /^(\s*)-\s+(.*)$/u.exec(nextLine);
      if (item === null || (item[1] ?? "").length <= indent) break;
      items.push((item[2] ?? "").trim().replace(/^['"]|['"]$/gu, ""));
    }
    return items;
  }
  return undefined;
}

function findEntryById(entries: readonly TopLevelPatchEntry[], id: string): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.id === id) return entry.raw;
  }
  return "";
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

/**
 * Parse one flow sequence value (JSON first, then single/double-quoted YAML
 * items) the same way {@link rowList} does.
 *
 * @param value - a value starting with `[`.
 * @returns the string items, or undefined when the value is not a flow list.
 */
function parseFlowStringItems(value: string): string[] | undefined {
  if (!value.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0);
    }
  } catch {
    // Fall through to single-quoted YAML flow list parsing.
  }
  const inner = value.slice(1, value.endsWith("]") ? -1 : undefined);
  const items: string[] = [];
  for (const item of inner.matchAll(/'([^']*)'|"([^"]*)"|([^,\s][^,]*)/gu)) {
    const raw = (item[1] ?? item[2] ?? item[3] ?? "").trim();
    if (raw.length > 0) items.push(raw.replace(/^['"]|['"]$/gu, ""));
  }
  return items;
}

/**
 * Read one row's `writableRootsByDistro`. The policy editor writes a one-line
 * JSON flow mapping, but a hand-written profile may use a YAML block mapping
 * whose distro entries carry block or flow sequences; both shapes parse here
 * so a later save does not silently drop them. A row without the key inherits
 * the shared list (`undefined`); a malformed value reads as no overrides
 * rather than failing the whole inspection.
 *
 * @param block - the row's YAML text.
 * @returns the parsed overrides, or undefined when the row does not carry the key.
 */
function rowRootsByDistro(block: string): Record<string, string[]> | undefined {
  if (block.length === 0) return undefined;
  const lines = block.split("\n");
  const pattern = /^(\s*)writableRootsByDistro:\s*(.*)$/u;
  for (let i = 0; i < lines.length; i += 1) {
    const match = pattern.exec(lines[i] ?? "");
    if (match === null) continue;
    const indent = (match[1] ?? "").length;
    const raw = (match[2] ?? "").replace(/\s+#.*$/u, "").trim();
    try {
      if (raw.length > 0) {
        let value = raw;
        let depth = flowDepthDelta(raw);
        let probe = i + 1;
        while (depth > 0 && probe < lines.length) {
          const continuation = (lines[probe] ?? "").replace(/\s+#.*$/u, "").trim();
          depth += flowDepthDelta(continuation);
          value += ` ${continuation}`;
          probe += 1;
        }
        return normalizeWritableRootsByDistro(JSON.parse(value));
      }
      const result: Record<string, string[]> = {};
      let entryIndent: number | undefined;
      let j = i + 1;
      while (j < lines.length) {
        const line = lines[j] ?? "";
        const text = line.trim();
        if (text.length === 0 || text.startsWith("#")) {
          j += 1;
          continue;
        }
        const lineIndent = line.length - line.trimStart().length;
        if (lineIndent <= indent) break;
        if (entryIndent === undefined) entryIndent = lineIndent;
        if (lineIndent !== entryIndent) return undefined;
        const entry = /^\s*(['"]?)([A-Za-z0-9._-]+)\1:\s*(.*)$/u.exec(line);
        if (entry?.[2] === undefined) return undefined;
        const name = entry[2];
        const value = (entry[3] ?? "").replace(/\s+#.*$/u, "").trim();
        j += 1;
        if (value.length > 0) {
          const values = parseFlowStringItems(value);
          if (values === undefined) return undefined;
          result[name] = values;
          continue;
        }
        const values: string[] = [];
        while (j < lines.length) {
          const itemLine = lines[j] ?? "";
          const itemText = itemLine.trim();
          if (itemText.length === 0 || itemText.startsWith("#")) {
            j += 1;
            continue;
          }
          const itemIndent = itemLine.length - itemLine.trimStart().length;
          if (itemIndent <= lineIndent) break;
          const item = /^\s*-\s+(.*)$/u.exec(itemLine);
          if (item === null) return undefined;
          const valueText = (item[1] ?? "").replace(/\s+#.*$/u, "").trim().replace(/^['"]|['"]$/gu, "");
          if (valueText.length > 0) values.push(valueText);
          j += 1;
        }
        result[name] = values;
      }
      return normalizeWritableRootsByDistro(result);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function parseBoolScalar(raw: string | undefined, fallback: boolean): boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return fallback;
}

/**
 * Inspect the policy settings in an existing profile `cordis.patch.yml`.
 */
export function inspectPolicyFromPatch(shippedSource: string, existingPatchText: string): PolicyInspection {
  let doc: ParsedPatchDocument;
  try {
    doc = splitTopLevelPatchEntries(existingPatchText);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      policy: clonePolicy(DEFAULT_POLICY),
      posture: derivePosture(DEFAULT_POLICY),
      hasOverrides: existingPatchText.trim().length > 0,
      drifts: [],
      nestedRowIds: [],
      editable: false,
      readonlyReason: reason,
    };
  }

  const nestedIds = findNestedRowIds(existingPatchText);
  const shippedPreset = extractShippedPresetBlock(shippedSource);
  const presetRaw = findEntryById(doc.entries, "preset-wsl");
  const routingRaw = findEntryById(doc.entries, "fs-routing");
  const subprocessRaw = findEntryById(doc.entries, "subprocess-wsl");
  const sandboxRaw = findEntryById(doc.entries, "sandbox-wsl");

  const effectivePreset = presetRaw.length > 0 ? presetRaw : shippedPreset;
  const shellBlock = rowBlockInEntry(effectivePreset, "wsl-shell");
  const fsBlock = rowBlockInEntry(effectivePreset, "wsl-fs");

  const shellDistro = rowKey(shellBlock, "distro") ?? DEFAULT_POLICY.distro;
  const fsDistro = rowKey(fsBlock, "distro") ?? DEFAULT_POLICY.distro;
  const routingDistro = routingRaw.length > 0 ? rowKey(routingRaw, "distro") : undefined;
  const subprocessDistro = subprocessRaw.length > 0 ? rowKey(subprocessRaw, "distro") : undefined;

  const shellSession = rowKey(shellBlock, "sessionSandbox") ?? DEFAULT_POLICY.sessionSandbox;
  const fsSession = rowKey(fsBlock, "sessionSandbox") ?? DEFAULT_POLICY.sessionSandbox;
  const sessionSandbox: SessionSandboxMode = SESSION_SANDBOX_MODES.has(shellSession as SessionSandboxMode)
    ? (shellSession as SessionSandboxMode)
    : DEFAULT_POLICY.sessionSandbox;

  const shellBackend = rowKey(shellBlock, "agentBackend") ?? DEFAULT_POLICY.agentBackend;
  const agentBackend: AgentBackendMode = AGENT_BACKEND_MODES.has(shellBackend as AgentBackendMode)
    ? (shellBackend as AgentBackendMode)
    : DEFAULT_POLICY.agentBackend;

  const shellRoots = rowList(shellBlock, "writableRoots") ?? [];
  const fsRoots = rowList(fsBlock, "writableRoots") ?? [];
  const sandboxRoots = sandboxRaw.length > 0 ? (rowList(sandboxRaw, "writableRoots") ?? []) : undefined;

  const shellRootsByDistro = rowRootsByDistro(shellBlock);
  const fsRootsByDistro = rowRootsByDistro(fsBlock);
  const sandboxRootsByDistro = sandboxRaw.length > 0 ? rowRootsByDistro(sandboxRaw) : undefined;

  const shellDeny = rowList(shellBlock, "denyReads") ?? [];
  const fsDeny = rowList(fsBlock, "denyReads") ?? [];
  const subprocessDeny = subprocessRaw.length > 0 ? (rowList(subprocessRaw, "denyReads") ?? []) : [];
  const sandboxDeny = sandboxRaw.length > 0 ? (rowList(sandboxRaw, "denyReads") ?? []) : undefined;

  const shellSocket = rowKey(shellBlock, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation;
  const fsSocket = rowKey(fsBlock, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation;
  const routingSocket = routingRaw.length > 0 ? (rowKey(routingRaw, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation) : undefined;
  const sandboxSocket = sandboxRaw.length > 0 ? (rowKey(sandboxRaw, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation) : undefined;

  const shellInterop = rowKey(shellBlock, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility;
  const fsInterop = rowKey(fsBlock, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility;
  const routingInterop = routingRaw.length > 0 ? (rowKey(routingRaw, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility) : undefined;
  const sandboxInterop = sandboxRaw.length > 0 ? (rowKey(sandboxRaw, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility) : undefined;

  const shellMask = parseBoolScalar(rowKey(shellBlock, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive);
  const fsMask = parseBoolScalar(rowKey(fsBlock, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive);
  const routingMask = routingRaw.length > 0
    ? parseBoolScalar(rowKey(routingRaw, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive)
    : undefined;
  const sandboxMask = sandboxRaw.length > 0
    ? parseBoolScalar(rowKey(sandboxRaw, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive)
    : undefined;

  const networkRaw = rowKey(shellBlock, "networkIsolation");
  const networkIsolation: NetworkIsolationMode = networkRaw === "none" ? "none" : "inherit";

  const socketIsolation: SocketIsolationMode = SOCKET_MODES.has(shellSocket as SocketIsolationMode)
    ? (shellSocket as SocketIsolationMode)
    : DEFAULT_POLICY.socketIsolation;
  const interopVisibility: InteropVisibilityMode = INTEROP_MODES.has(shellInterop as InteropVisibilityMode)
    ? (shellInterop as InteropVisibilityMode)
    : DEFAULT_POLICY.interopVisibility;

  const drifts: string[] = [];
  if (shellDistro !== fsDistro) drifts.push("distro: wsl-shell vs wsl-fs");
  const effSubprocessDistro = subprocessDistro ?? "";
  if ((shellDistro !== "" || effSubprocessDistro !== "") && effSubprocessDistro !== shellDistro) {
    drifts.push("distro: preset-wsl vs subprocess-wsl");
  }
  const effRoutingDistro = routingDistro ?? "";
  if ((shellDistro !== "" || effRoutingDistro !== "") && effRoutingDistro !== shellDistro) {
    drifts.push("distro: preset-wsl vs fs-routing");
  }
  if (shellSession !== fsSession) drifts.push("sessionSandbox: wsl-shell vs wsl-fs");

  if (!sameStringList(shellRoots, fsRoots)) drifts.push("writableRoots: wsl-shell vs wsl-fs");
  if (shellRoots.length > 0 && (sandboxRoots === undefined || !sameStringList(shellRoots, sandboxRoots))) {
    drifts.push("writableRoots: preset-wsl vs sandbox-wsl");
  } else if (sandboxRoots !== undefined && sandboxRoots.length > 0 && !sameStringList(shellRoots, sandboxRoots)) {
    drifts.push("writableRoots: preset-wsl vs sandbox-wsl");
  }

  const shellByDistro = shellRootsByDistro ?? {};
  const fsByDistro = fsRootsByDistro ?? {};
  if (!sameWritableRootsByDistro(shellByDistro, fsByDistro)) drifts.push("writableRootsByDistro: wsl-shell vs wsl-fs");
  if (sandboxRootsByDistro !== undefined && !sameWritableRootsByDistro(shellByDistro, sandboxRootsByDistro)) {
    drifts.push("writableRootsByDistro: preset-wsl vs sandbox-wsl");
  }

  if (!sameStringList(shellDeny, fsDeny)) drifts.push("denyReads: wsl-shell vs wsl-fs");
  if ((shellDeny.length > 0 || subprocessDeny.length > 0) && !sameStringList(shellDeny, subprocessDeny)) {
    drifts.push("denyReads: preset-wsl vs subprocess-wsl");
  }
  if ((shellDeny.length > 0 || (sandboxDeny !== undefined && sandboxDeny.length > 0)) && (sandboxDeny === undefined || !sameStringList(shellDeny, sandboxDeny))) {
    drifts.push("denyReads: preset-wsl vs sandbox-wsl");
  }

  if (shellSocket !== fsSocket || (routingSocket !== undefined && routingSocket !== shellSocket)) {
    drifts.push("socketIsolation: preset-wsl vs fs-routing");
  } else if (socketIsolation !== DEFAULT_POLICY.socketIsolation && routingRaw.length === 0) {
    drifts.push("socketIsolation: fs-routing missing");
  }
  if ((socketIsolation !== DEFAULT_POLICY.socketIsolation || (sandboxSocket !== undefined && sandboxSocket !== DEFAULT_POLICY.socketIsolation)) && (sandboxSocket ?? DEFAULT_POLICY.socketIsolation) !== shellSocket) {
    drifts.push("socketIsolation: preset-wsl vs sandbox-wsl");
  }

  if (shellInterop !== fsInterop || (routingInterop !== undefined && routingInterop !== shellInterop)) {
    drifts.push("interopVisibility: preset-wsl vs fs-routing");
  } else if (interopVisibility !== DEFAULT_POLICY.interopVisibility && routingRaw.length === 0) {
    drifts.push("interopVisibility: fs-routing missing");
  }
  if ((interopVisibility !== DEFAULT_POLICY.interopVisibility || (sandboxInterop !== undefined && sandboxInterop !== DEFAULT_POLICY.interopVisibility)) && (sandboxInterop ?? DEFAULT_POLICY.interopVisibility) !== shellInterop) {
    drifts.push("interopVisibility: preset-wsl vs sandbox-wsl");
  }

  if (shellMask !== fsMask || (routingMask !== undefined && routingMask !== shellMask)) {
    drifts.push("maskWindowsDrive: preset-wsl vs fs-routing");
  } else if (shellMask !== DEFAULT_POLICY.maskWindowsDrive && routingRaw.length === 0) {
    drifts.push("maskWindowsDrive: fs-routing missing");
  }
  if ((shellMask !== DEFAULT_POLICY.maskWindowsDrive || (sandboxMask !== undefined && sandboxMask !== DEFAULT_POLICY.maskWindowsDrive)) && (sandboxMask ?? DEFAULT_POLICY.maskWindowsDrive) !== shellMask) {
    drifts.push("maskWindowsDrive: preset-wsl vs sandbox-wsl");
  }

  const policy: WslPolicyState = {
    distro: shellDistro,
    sessionSandbox,
    agentBackend,
    writableRoots: shellRoots,
    writableRootsByDistro: shellByDistro,
    denyReads: shellDeny,
    socketIsolation,
    interopVisibility,
    maskWindowsDrive: shellMask,
    networkIsolation,
  };
  const hasOverrides = presetRaw.length > 0 || routingRaw.length > 0 || subprocessRaw.length > 0 || sandboxRaw.length > 0;

  return {
    policy,
    posture: derivePosture(policy),
    hasOverrides,
    drifts,
    nestedRowIds: nestedIds,
    editable: true,
  };
}

function rowRangeInLines(lines: readonly string[], rowId: string): { start: number; end: number } | undefined {
  const pattern = new RegExp(`^\\s*-\\s*id:\\s*(['"]?)${rowId}\\1\\s*(?:#.*)?$`, "u");
  const start = lines.findIndex((line) => pattern.test(line));
  if (start < 0) return undefined;
  const header = lines[start] ?? "";
  const indent = header.length - header.trimStart().length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end] ?? "";
    if (line.trim().length > 0 && line.length - line.trimStart().length <= indent) break;
    end += 1;
  }
  return { start, end };
}

/**
 * Net flow-collection depth of one YAML line, ignoring brackets inside quotes.
 * A multiline flow sequence/mapping continues while this is positive.
 *
 * @param text - one line of YAML.
 * @returns `[`/`{` count minus `]`/`}` count outside quoted scalars.
 */
function flowDepthDelta(text: string): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[" || ch === "{") depth += 1;
    else if (ch === "]" || ch === "}") depth -= 1;
  }
  return depth;
}

/**
 * Index just past the value that begins on `lines[index]` for one managed key.
 * Handles scalar/one-line flow values, multiline flow collections, block
 * sequences and block mappings (any deeper-indented children), and literal or
 * folded block scalars. Comments and blank lines between the key and a
 * sibling are left alone.
 *
 * @param lines - the full line array being edited.
 * @param index - the key's line index.
 * @param value - the key's stripped inline value (empty for a block value).
 * @param indent - the key's indentation width.
 * @param end - exclusive range end.
 * @returns exclusive index after the key's complete value.
 */
function yamlValueEnd(lines: readonly string[], index: number, value: string, indent: number, end: number): number {
  let valueEnd = index + 1;
  if (value.length === 0 || /^[|>][+-]?\d*$/u.test(value)) {
    let probe = valueEnd;
    while (probe < end) {
      const line = lines[probe] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) {
        probe += 1;
        continue;
      }
      const lineIndent = line.length - line.trimStart().length;
      if (lineIndent <= indent) break;
      valueEnd = probe + 1;
      probe += 1;
    }
    return valueEnd;
  }
  let depth = flowDepthDelta(value);
  let probe = valueEnd;
  while (depth > 0 && probe < end) {
    depth += flowDepthDelta(lines[probe] ?? "");
    probe += 1;
    valueEnd = probe;
  }
  return valueEnd;
}

function deleteKeyInRange(lines: string[], start: number, end: number, key: string): void {
  const keyPattern = new RegExp(`^(\\s*)${key}:\\s*(.*)$`, "u");
  for (let i = start; i < end; i += 1) {
    const line = lines[i] ?? "";
    const match = keyPattern.exec(line);
    if (match === null) continue;
    const indent = (match[1] ?? "").length;
    const value = (match[2] ?? "").replace(/\s+#.*$/u, "").trim();
    const deleteEnd = yamlValueEnd(lines, i, value, indent, end);
    lines.splice(i, deleteEnd - i);
    return;
  }
}

function setKeyInRange(lines: string[], start: number, end: number, key: string, value: string, anchorKeys: readonly string[]): void {
  const keyPattern = new RegExp(`^(\\s*)${key}:\\s*(.*)$`, "u");
  for (let i = start; i < end; i += 1) {
    const match = keyPattern.exec(lines[i] ?? "");
    if (match === null) continue;
    const indent = match[1] ?? "";
    const oldVal = (match[2] ?? "").replace(/\s+#.*$/u, "").trim();
    const removeUntil = yamlValueEnd(lines, i, oldVal, indent.length, end);
    lines.splice(i, removeUntil - i, `${indent}${key}: ${value}`);
    return;
  }

  let anchorOffset = -1;
  for (const anchorKey of anchorKeys) {
    const anchorRe = new RegExp(`^\\s*${anchorKey}:`, "u");
    const found = lines.slice(start, end).findIndex((line) => anchorRe.test(line));
    if (found >= 0) {
      anchorOffset = start + found;
      break;
    }
  }
  if (anchorOffset >= 0) {
    const baseIndent = /^\s*/u.exec(lines[anchorOffset] ?? "")?.[0] ?? "";
    lines.splice(anchorOffset + 1, 0, `${baseIndent}${key}: ${value}`);
    return;
  }
  const configOffset = lines.slice(start, end).findIndex((line) => /^\s*config:\s*$/u.test(line));
  if (configOffset >= 0) {
    const offset = start + configOffset;
    const baseIndent = /^\s*/u.exec(lines[offset] ?? "")?.[0] ?? "";
    lines.splice(offset + 1, 0, `${baseIndent}  ${key}: ${value}`);
    return;
  }
  const headerIndent = /^\s*/u.exec(lines[start] ?? "")?.[0] ?? "";
  lines.splice(start + 1, 0, `${headerIndent}  config:`, `${headerIndent}    ${key}: ${value}`);
}

function topLevelEntryHasConfigKeys(entryRaw: string): boolean {
  const lines = entryRaw.split("\n");
  const configIndex = lines.findIndex((line) => /^\s*config:\s*$/u.test(line));
  if (configIndex < 0) return false;
  const configIndent = (lines[configIndex] ?? "").length - (lines[configIndex] ?? "").trimStart().length;
  for (let i = configIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent > configIndent) return true;
  }
  return false;
}

function updateTopLevelPolicyRow(
  existingRaw: string,
  rowId: string,
  updates: ReadonlyArray<{ key: string; value?: string }>,
  anchorKeys: readonly string[],
): string | undefined {
  const hasAnySet = updates.some((u) => u.value !== undefined);
  if (existingRaw.length === 0 && !hasAnySet) return undefined;
  const seed = existingRaw.length > 0 ? existingRaw : `- id: ${rowId}\n  config:`;
  const lines = seed.split("\n");
  for (const { key, value } of updates) {
    if (value === undefined) {
      deleteKeyInRange(lines, 0, lines.length, key);
    } else {
      setKeyInRange(lines, 0, lines.length, key, value, anchorKeys);
    }
  }
  const nextRaw = lines.join("\n").replace(/\n+$/u, "");
  return topLevelEntryHasConfigKeys(nextRaw) ? nextRaw : undefined;
}

function updatePresetPolicyRow(shippedPreset: string, existingPresetRaw: string, policy: WslPolicyState): string | undefined {
  const base = existingPresetRaw.length > 0 ? existingPresetRaw : shippedPreset;
  const lines = base.split("\n");
  const applySubRow = (subId: "wsl-shell" | "wsl-fs") => {
    const range = rowRangeInLines(lines, subId);
    if (range === undefined) {
      throw new Error(`policy-config: preset-wsl row carries no "${subId}" entry`);
    }
    const entries: Array<{ key: string; value?: string }> = [
      { key: "distro", value: formatYamlDistroValue(policy.distro) },
      { key: "sessionSandbox", value: policy.sessionSandbox },
      ...(subId === "wsl-shell" ? [{ key: "agentBackend", value: policy.agentBackend }] : []),
      { key: "writableRoots", value: policy.writableRoots.length > 0 ? JSON.stringify(policy.writableRoots) : undefined },
      { key: "writableRootsByDistro", value: formatWritableRootsByDistro(policy.writableRootsByDistro) },
      { key: "denyReads", value: policy.denyReads.length > 0 ? JSON.stringify(policy.denyReads) : undefined },
      { key: "socketIsolation", value: policy.socketIsolation !== DEFAULT_POLICY.socketIsolation ? policy.socketIsolation : undefined },
      { key: "interopVisibility", value: policy.interopVisibility !== DEFAULT_POLICY.interopVisibility ? policy.interopVisibility : undefined },
      { key: "maskWindowsDrive", value: policy.maskWindowsDrive !== DEFAULT_POLICY.maskWindowsDrive ? String(policy.maskWindowsDrive) : undefined },
      ...(subId === "wsl-shell"
        ? [{ key: "networkIsolation", value: policy.networkIsolation !== DEFAULT_POLICY.networkIsolation ? policy.networkIsolation : undefined }]
        : []),
    ];
    for (const { key, value } of entries) {
      const currentRange = rowRangeInLines(lines, subId);
      if (currentRange === undefined) break;
      if (value === undefined) {
        deleteKeyInRange(lines, currentRange.start, currentRange.end, key);
      } else {
        setKeyInRange(lines, currentRange.start, currentRange.end, key, value, ["agentBackend", "sessionSandbox", "restrictToDistro", "distro"]);
      }
    }
  };
  applySubRow("wsl-shell");
  applySubRow("wsl-fs");
  const nextRaw = lines.join("\n").replace(/\n+$/u, "");
  if (
    policy.distro === DEFAULT_POLICY.distro
    && policy.sessionSandbox === DEFAULT_POLICY.sessionSandbox
    && policy.agentBackend === DEFAULT_POLICY.agentBackend
    && policy.writableRoots.length === 0
    && Object.keys(policy.writableRootsByDistro).length === 0
    && policy.denyReads.length === 0
    && policy.socketIsolation === DEFAULT_POLICY.socketIsolation
    && policy.interopVisibility === DEFAULT_POLICY.interopVisibility
    && policy.maskWindowsDrive === DEFAULT_POLICY.maskWindowsDrive
    && policy.networkIsolation === DEFAULT_POLICY.networkIsolation
    && nextRaw === shippedPreset
  ) {
    return undefined;
  }
  return nextRaw;
}

const MANAGED_WSL_IDS = new Set(["preset-wsl", "subprocess-wsl", "fs-routing", "sandbox-wsl", "wsl-shell", "wsl-fs"]);

/**
 * Surgically merge validated WSL policy settings into `existingPatchText`,
 * keeping every unrelated entry, comment preamble, and non-policy WSL key.
 */
export function mergePolicyIntoPatch(shippedSource: string, existingPatchText: string, rawInput: unknown): string {
  const policy = validatePolicyInput(rawInput);
  const doc = splitTopLevelPatchEntries(existingPatchText);
  const shippedPreset = extractShippedPresetBlock(shippedSource);

  const existingPreset = findEntryById(doc.entries, "preset-wsl");
  const existingSubprocess = findEntryById(doc.entries, "subprocess-wsl");
  const existingRouting = findEntryById(doc.entries, "fs-routing");
  const existingSandbox = findEntryById(doc.entries, "sandbox-wsl");

  const nextPreset = updatePresetPolicyRow(shippedPreset, existingPreset, policy);
  const distroOverride = policy.distro !== DEFAULT_POLICY.distro ? formatYamlDistroValue(policy.distro) : undefined;
  const nextSubprocess = updateTopLevelPolicyRow(
    existingSubprocess,
    "subprocess-wsl",
    [
      { key: "distro", value: distroOverride },
      { key: "denyReads", value: policy.denyReads.length > 0 ? JSON.stringify(policy.denyReads) : undefined },
    ],
    ["distro"],
  );
  const nextRouting = updateTopLevelPolicyRow(
    existingRouting,
    "fs-routing",
    [
      { key: "distro", value: distroOverride },
      { key: "socketIsolation", value: policy.socketIsolation !== DEFAULT_POLICY.socketIsolation ? policy.socketIsolation : undefined },
      { key: "interopVisibility", value: policy.interopVisibility !== DEFAULT_POLICY.interopVisibility ? policy.interopVisibility : undefined },
      { key: "maskWindowsDrive", value: policy.maskWindowsDrive !== DEFAULT_POLICY.maskWindowsDrive ? String(policy.maskWindowsDrive) : undefined },
    ],
    ["sandbox", "distro"],
  );
  const nextSandbox = updateTopLevelPolicyRow(
    existingSandbox,
    "sandbox-wsl",
    [
      { key: "writableRoots", value: policy.writableRoots.length > 0 ? JSON.stringify(policy.writableRoots) : undefined },
      { key: "writableRootsByDistro", value: formatWritableRootsByDistro(policy.writableRootsByDistro) },
      { key: "denyReads", value: policy.denyReads.length > 0 ? JSON.stringify(policy.denyReads) : undefined },
      { key: "socketIsolation", value: policy.socketIsolation !== DEFAULT_POLICY.socketIsolation ? policy.socketIsolation : undefined },
      { key: "interopVisibility", value: policy.interopVisibility !== DEFAULT_POLICY.interopVisibility ? policy.interopVisibility : undefined },
      { key: "maskWindowsDrive", value: policy.maskWindowsDrive !== DEFAULT_POLICY.maskWindowsDrive ? String(policy.maskWindowsDrive) : undefined },
    ],
    ["wslPath"],
  );

  const preservedEntries = doc.entries
    .filter((entry) => entry.id === undefined || !MANAGED_WSL_IDS.has(entry.id))
    .map((entry) => entry.raw);

  const managedEntries = [nextPreset, nextSubprocess, nextRouting, nextSandbox].filter(
    (entry): entry is string => entry !== undefined && entry.length > 0,
  );

  const allEntries = [...preservedEntries, ...managedEntries];
  const sections: string[] = [];
  if (doc.preamble.length > 0) sections.push(doc.preamble);
  if (allEntries.length > 0) {
    sections.push(...allEntries);
  } else if (doc.preamble.length > 0) {
    sections.push("[]");
  }
  return sections.length === 0 ? "" : `${sections.join("\n\n")}\n`;
}

/**
 * Reset managed policy keys to defaults while preserving unrelated rows and
 * non-policy WSL settings.
 */
export function removePolicyFromPatch(shippedSource: string, existingPatchText: string): string {
  return mergePolicyIntoPatch(shippedSource, existingPatchText, DEFAULT_POLICY);
}

/**
 * Atomically write updated patch YAML in the same directory so `renameSync`
 * cannot fail with `EXDEV`. Removes temporary files if writing fails.
 */
export function writePatchFileAtomic(patchPath: string, content: string): void {
  mkdirSync(dirname(patchPath), { recursive: true });
  const tempPath = `${patchPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tempPath, content, "utf8");
    renameSync(tempPath, patchPath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

/**
 * Probe which curated toolchain cache directories exist inside `distro`'s `$HOME`.
 * Uses one static POSIX shell script with zero interpolated user arguments.
 *
 * The probe answers per *path*, not per preset: a preset whose registry exists
 * but whose sibling (`~/.cargo/git`) does not must not be reported as a whole,
 * or a grant list built from the answer names a directory that is not there.
 */
export async function detectDistroToolchainCaches(
  distro: string,
  options: {
    wslPath?: string;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
  } = {},
): Promise<DetectedToolchainCaches> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const script = [
    'if [ -n "$HOME" ]; then',
    '  for spec in npm:.npm pnpm:.local/share/pnpm yarn:.cache/yarn cargo:.cargo/registry cargo:.cargo/git cache:.cache go:go/pkg/mod; do',
    '    id=${spec%%:*}',
    '    rel=${spec#*:}',
    '    if [ -d "$HOME/$rel" ] && [ ! -L "$HOME/$rel" ]; then printf "%s|%s\\n" "$id" "$rel"; fi',
    "  done",
    "fi",
  ].join("\n");
  const wslCmd = wslPath.endsWith(".mjs") ? [process.execPath, wslPath] : [wslPath];
  const argv = [
    ...wslCmd,
    ...(distro.length > 0 ? ["-d", distro] : []),
    "--exec",
    "sh",
    "-c",
    script,
  ];
  const runner = options.run ?? ((cmdArgv: string[], signal?: AbortSignal) => runCapture(cmdArgv, signal));
  const raw = await runner(argv, options.signal);
  /** `$HOME`-relative form of a preset path, used to match the probe's output. */
  const relOf = (path: string): string => (path.startsWith("~/") ? path.slice(2) : path);
  const foundRels = new Map<string, Set<string>>();
  const remember = (id: string, rel: string): void => {
    const set = foundRels.get(id) ?? new Set<string>();
    set.add(rel);
    foundRels.set(id, set);
  };
  for (const line of raw.split(/\r?\n/u)) {
    const text = line.trim();
    if (text.length === 0) continue;
    const sep = text.indexOf("|");
    if (sep < 0) {
      // A probe that predates per-path reporting prints the preset id alone;
      // believe it for that preset's own path list (never wider) so an older
      // fake still answers.
      const legacy = TOOLCHAIN_CACHE_PRESETS.find((preset) => preset.id === text);
      for (const path of legacy?.paths ?? []) remember(text, relOf(path));
      continue;
    }
    const id = text.slice(0, sep);
    const rel = text.slice(sep + 1);
    if (rel.length === 0) continue;
    remember(id, rel);
  }
  const detectedPresets: string[] = [];
  const detectedPaths: string[] = [];
  for (const preset of TOOLCHAIN_CACHE_PRESETS) {
    const rels = foundRels.get(preset.id);
    if (rels === undefined) continue;
    // Only the paths the probe actually saw: a preset counts as detected when
    // every path of it exists, and each path is listed on its own.
    const hits = preset.paths.filter((path) => rels.has(relOf(path)));
    if (hits.length === 0) continue;
    for (const path of hits) detectedPaths.push(path);
    if (hits.length === preset.paths.length) detectedPresets.push(preset.id);
  }
  return { detectedPresets, detectedPaths };
}

/**
 * Create missing `writableRoots` directories inside `distro`'s filesystem without
 * crossing symlinks or replacing non-directory files. Uses one static POSIX sh
 * script with validated paths passed solely as positional arguments.
 *
 * @throws {PolicyValidationError} when `distro` or any `paths` entry is invalid or empty.
 */
export async function ensureDistroWritableRoots(
  distro: string,
  paths: readonly string[],
  options: {
    wslPath?: string;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
  } = {},
): Promise<EnsureWritableRootsResult> {
  const safeDistro = normalizeDistroValue(distro);
  const normalized = normalizeWritableRoots(paths);
  if (normalized.length === 0) {
    throw new PolicyValidationError("writableRoots requires at least one path to create");
  }
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const script = [
    'for orig in "$@"; do',
    '  case "$orig" in',
    '    "~")',
    '      if [ -z "$HOME" ] || [ "${HOME#/}" = "$HOME" ]; then printf "REJECT|home-unresolved|%s\\n" "$orig"; continue; fi',
    '      target="$HOME" ;;',
    '    "~/"*)',
    '      if [ -z "$HOME" ] || [ "${HOME#/}" = "$HOME" ]; then printf "REJECT|home-unresolved|%s\\n" "$orig"; continue; fi',
    '      target="$HOME/${orig#~/}" ;;',
    '    /*)',
    '      target="$orig" ;;',
    '    *)',
    '      printf "REJECT|invalid-path|%s\\n" "$orig"; continue ;;',
    '  esac',
    '  if [ -L "$target" ]; then printf "REJECT|symlink|%s\\n" "$orig";',
    '  elif [ -d "$target" ]; then printf "EXIST|%s\\n" "$orig";',
    '  elif [ -e "$target" ]; then printf "REJECT|not-a-directory|%s\\n" "$orig";',
    '  elif mkdir -p -- "$target" 2>/dev/null && [ -d "$target" ] && [ ! -L "$target" ]; then printf "CREATED|%s\\n" "$orig";',
    '  else printf "REJECT|mkdir-failed|%s\\n" "$orig"; fi',
    'done',
  ].join("\n");
  const wslCmd = wslPath.endsWith(".mjs") ? [process.execPath, wslPath] : [wslPath];
  const argv = [
    ...wslCmd,
    ...(safeDistro.length > 0 ? ["-d", safeDistro] : []),
    "--exec",
    "sh",
    "-c",
    script,
    "dsh-mkdir",
    ...normalized,
  ];
  const runner = options.run ?? ((cmdArgv: string[], signal?: AbortSignal) => runCapture(cmdArgv, signal));
  const raw = await runner(argv, options.signal);
  const created: string[] = [];
  const existing: string[] = [];
  const rejected: Array<{ path: string; reason: string }> = [];
  for (const line of raw.split(/\r?\n/u)) {
    if (line.startsWith("CREATED|")) {
      created.push(line.slice("CREATED|".length));
    } else if (line.startsWith("EXIST|")) {
      existing.push(line.slice("EXIST|".length));
    } else if (line.startsWith("REJECT|")) {
      const rest = line.slice("REJECT|".length);
      const sep = rest.indexOf("|");
      const reason = sep >= 0 ? rest.slice(0, sep) : "unknown";
      const path = sep >= 0 ? rest.slice(sep + 1) : rest;
      rejected.push({ path, reason });
    }
  }
  return { created, existing, rejected };
}

/** Read a patch file safely, returning empty string when absent. */
export function readPatchFileSafe(patchPath: string): string {
  if (!existsSync(patchPath)) return "";
  return readFileSync(patchPath, "utf8");
}
