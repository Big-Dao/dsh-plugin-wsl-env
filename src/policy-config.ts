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
import {
  mkdir as mkdirAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  rm as rmAsync,
  writeFile as writeFileAsync,
} from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isNode, isScalar, isSeq, parseDocument, type Node, type YAMLMap, type YAMLSeq } from "yaml";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { DEFAULT_WSL_PATH, runCapture } from "./wsl.js";
import { findRowDeep } from "./yaml-scan.js";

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

/** Existing profile patch carries a `!!js` managed key the panel must not rewrite (HTTP 409). */
export class PolicyTaggedKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyTaggedKeyError";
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

/**
 * A path spelled so that two paths name the same directory exactly when their
 * keys are equal, and containment is `key.startsWith(other + "/")`: empty
 * segments, `.` segments and trailing slashes are folded (`/home/./x/`,
 * `/home//x` and `/home/x` are one path), and the world prefix (`~` or
 * absolute) is the first segment, so `~` is `/$HOME` — a directory whose
 * children are `/$HOME/...`. `..` segments are refused before a key is
 * built. The root of a world is the bare prefix, which is why a `/` entry
 * would contain every absolute path — and is refused outright instead.
 */
function comparablePathKey(value: string): string {
  const home = value === "~" || value.startsWith("~/");
  const segments = (home ? value.slice(1) : value).split("/").filter((segment) => segment !== "" && segment !== ".");
  return `/${home ? "$HOME" : "$ABS"}${segments.length > 0 ? `/${segments.join("/")}` : ""}`;
}

/**
 * Whether an absolute entry names the distro root once `.` and empty
 * segments are folded: `/`, `/.`, `//`, `/./`. Such an entry is refused: a
 * writable `/` is `--bind / /` after `--ro-bind / /`, the whole distro
 * read-write; a denied `/` masks everything.
 */
function isRootPath(value: string): boolean {
  return value.startsWith("/") && value.split("/").every((segment) => segment === "" || segment === ".");
}

/** The refusal message for a root entry. */
const ROOT_REFUSAL = "must not be the distro root; name a directory below /";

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
    if (isRootPath(trimmed)) {
      throw new PolicyValidationError(`writableRoots entry "${trimmed}" ${ROOT_REFUSAL}`);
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
    if (isRootPath(trimmed)) {
      throw new PolicyValidationError(`denyReads entry "${trimmed}" ${ROOT_REFUSAL}`);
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
  // The keys are normalized, so `/home/./x/` and `/home/x` compare equal
  // and neither a stray `.` nor a trailing slash can slip a conflict past.
  for (const writePath of [...writableRoots, ...Object.values(writableRootsByDistro).flat()]) {
    const wKey = comparablePathKey(writePath);
    for (const denyPath of denyReads) {
      const dKey = comparablePathKey(denyPath);
      if (wKey === dKey || wKey.startsWith(`${dKey}/`) || dKey.startsWith(`${wKey}/`)) {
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
  let doc: YamlDoc;
  try {
    doc = parsePatchDocument(text, "Profile cordis.patch.yml");
  } catch {
    return [];
  }
  const seq = topLevelSeq(doc);
  if (seq === undefined) return [];
  const found: string[] = [];
  for (const item of seq.items) {
    if (!isMap(item)) continue;
    const id = item.get("id");
    if ((id === "wsl-shell" || id === "wsl-fs") && !found.includes(id)) found.push(id);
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

type YamlDoc = ReturnType<typeof parseDocument>;
type RowMap = YAMLMap<unknown, unknown>;

/**
 * Parse one profile/shipped patch layer into a YAML Document. The document
 * keeps comments and formatting so edits only touch the nodes they name.
 * Non-empty content must be a block sequence (`- id: ...` at top level).
 *
 * @param text - the YAML source.
 * @param label - the file name used in refusal messages.
 * @returns the parsed document.
 * @throws {PolicyPatchFormatError} when the source is invalid YAML or not a block list.
 */
function parsePatchDocument(text: string, label: string): YamlDoc {
  let doc: YamlDoc;
  try {
    doc = parseDocument(text.replace(/\r\n/gu, "\n"), { prettyErrors: true });
  } catch (error) {
    throw new PolicyPatchFormatError(`${label} could not be parsed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    throw new PolicyPatchFormatError(`${label} is not valid YAML: ${first?.message ?? "parse error"}`);
  }
  const contents = doc.contents;
  if (contents == null) return doc;
  if (!isSeq(contents) || (contents.flow === true && contents.items.length > 0)) {
    throw new PolicyPatchFormatError(`${label} is not a top-level YAML block list; edit it manually`);
  }
  return doc;
}

/** The top-level sequence of a parsed patch, when it has one. */
function topLevelSeq(doc: YamlDoc): YAMLSeq | undefined {
  const contents = doc.contents;
  return isSeq(contents) ? contents : undefined;
}

/** The last top-level entry with the given `id` (duplicate resolution matches pasted layers). */
function findTopLevelRow(doc: YamlDoc, id: string): RowMap | undefined {
  const seq = topLevelSeq(doc);
  if (seq === undefined) return undefined;
  for (let index = seq.items.length - 1; index >= 0; index -= 1) {
    const item = seq.items[index];
    if (isMap(item) && item.get("id") === id) return item;
  }
  return undefined;
}

/** The shipped preset row from the bundle patch document. */
function shippedPresetRow(doc: YamlDoc): RowMap {
  const row = findRowDeep(doc.contents, "preset-wsl");
  if (row === undefined) {
    throw new Error("policy-config: shipped cordis.patch.yml carries no `- id: preset-wsl` row");
  }
  return row;
}

interface PresetPluginEntry {
  readonly id: string;
  readonly name: string;
  readonly parentId: string;
}

// Historical shipped Chinese preset copy from cordis.patch.yml, used only for
// identity matching during rebase (escaped so style checks keep raw CJK inside
// messages.ts, which holds user-visible localized text).
const KNOWN_SHIPPED_PRESET_NAMES = new Set([
  "\u6807\u51c6\u6a21\u5f0f\uff08WSL\uff09",
  "\u6807\u51c6\u6a21\u5f0f\uff08WSL \u517c\u5bb9\uff09",
  "\u6807\u51c6\u6a21\u5f0f\uff08WSL \u65e7\u7248\uff09",
]);

function isShippedPresetDescription(value: string, shippedDescription?: string): boolean {
  if (shippedDescription !== undefined && value === shippedDescription) return true;
  return value.startsWith("\u5728 WSL \u7684 Linux \u5b9e\u4f8b\u4e2d\u6253\u5f00\u9879\u76ee\u5de5\u4f5c\u533a")
    || value.startsWith("\u65e9\u671f WSL \u517c\u5bb9\u65b9\u5f0f")
    || value.startsWith("\u901a\u8fc7\u65e9\u671f WSL \u517c\u5bb9\u65b9\u5f0f");
}

/** The `wsl-env` group's `config` sequence inside a `preset-wsl` row, if present. */
function presetEnvPlugins(presetRow: RowMap): YAMLSeq | undefined {
  const envRow = findRowDeep(presetRow, "wsl-env");
  if (envRow === undefined) return undefined;
  const config = envRow.get("config");
  return isSeq(config) ? config : undefined;
}

function collectPresetRows(seq: YAMLSeq, parentId = "wsl-env"): PresetPluginEntry[] {
  const rows: PresetPluginEntry[] = [];
  for (const item of seq.items) {
    if (!isMap(item)) continue;
    const id = item.get("id");
    const name = item.get("name");
    if (typeof id === "string" && typeof name === "string") {
      rows.push({ id, name, parentId });
      const nested = item.get("config");
      if (isSeq(nested)) rows.push(...collectPresetRows(nested, id));
    }
  }
  return rows;
}

function presetRowKey(entry: PresetPluginEntry): string {
  return `${entry.parentId}:${entry.id}:${entry.name}`;
}

function isObsoleteUpstreamRow(entry: PresetPluginEntry, shippedKeys: ReadonlySet<string>): boolean {
  return !shippedKeys.has(presetRowKey(entry))
    && (entry.name.startsWith("@deepseek-ai/") || (entry.id === "delegation" && entry.name === "cordis:group"));
}

/**
 * Whether a profile's `preset-wsl` override carries outdated built-in rows
 * relative to the shipped bundle copy. Minimal fixtures without `wsl-env`
 * return `false`.
 */
function isPresetOutdated(existingPreset: RowMap, shippedPreset: RowMap): boolean {
  const existingSeq = presetEnvPlugins(existingPreset);
  const shippedSeq = presetEnvPlugins(shippedPreset);
  if (existingSeq === undefined || shippedSeq === undefined) return false;
  const shippedRows = collectPresetRows(shippedSeq);
  const existingRows = collectPresetRows(existingSeq);
  const shippedKeys = new Set(shippedRows.map(presetRowKey));
  const existingKeys = new Set(existingRows.map(presetRowKey));
  if (shippedRows.some((entry) => !existingKeys.has(presetRowKey(entry)))) return true;
  return existingRows.some((entry) => isObsoleteUpstreamRow(entry, shippedKeys));
}

/**
 * Rebuild an outdated `preset-wsl` row from the shipped bundle copy while
 * preserving `wsl-shell`/`wsl-fs` config keys (including `!!js` tags), custom
 * user-added rows inside `wsl-env`, and custom operator-authored metadata.
 */
function rebasePresetRow(doc: YamlDoc, existingPreset: RowMap, shippedPreset: RowMap): RowMap {
  const rebased = shippedPreset.clone() as RowMap;
  for (const id of ["wsl-shell", "wsl-fs"] as const) {
    const existingSub = findRowDeep(existingPreset, id);
    const rebasedSub = findRowDeep(rebased, id);
    if (existingSub === undefined || rebasedSub === undefined) continue;
    const existingCfg = rowConfig(existingSub);
    if (existingCfg === undefined) continue;
    let rebasedCfg = rowConfig(rebasedSub);
    if (rebasedCfg === undefined) {
      const created = doc.createNode({});
      if (!isMap(created)) continue;
      rebasedSub.set("config", created);
      rebasedCfg = created;
    }
    for (const pair of existingCfg.items) {
      const key = isScalar(pair.key) ? pair.key.value : pair.key;
      const value = isNode(pair.value) ? pair.value.clone() : pair.value;
      rebasedCfg.set(key, value);
    }
  }

  const existingEnv = presetEnvPlugins(existingPreset);
  const rebasedEnv = presetEnvPlugins(rebased);
  const shippedEnv = presetEnvPlugins(shippedPreset);
  if (existingEnv !== undefined && rebasedEnv !== undefined && shippedEnv !== undefined) {
    const shippedKeys = new Set(collectPresetRows(shippedEnv).map(presetRowKey));
    const shippedTopIds = new Set<string>();
    for (const item of shippedEnv.items) {
      if (!isMap(item)) continue;
      const id = item.get("id");
      if (typeof id === "string") shippedTopIds.add(id);
    }
    for (const item of existingEnv.items) {
      if (!isMap(item)) continue;
      const id = item.get("id");
      const name = item.get("name");
      if (typeof id !== "string" || typeof name !== "string") continue;
      if (shippedTopIds.has(id)) continue;
      if (isObsoleteUpstreamRow({ id, name, parentId: "wsl-env" }, shippedKeys)) continue;
      rebasedEnv.items.push(item.clone());
    }
  }

  const existingMeta = rowConfig(existingPreset);
  const rebasedMeta = rowConfig(rebased);
  if (existingMeta !== undefined && rebasedMeta !== undefined) {
    const shippedName = rowString(shippedPreset, "name");
    const existingName = rowString(existingPreset, "name");
    if (typeof existingName === "string" && existingName.trim().length > 0
      && existingName !== shippedName && !KNOWN_SHIPPED_PRESET_NAMES.has(existingName)) {
      const nameNode = existingMeta.get("name", true);
      rebasedMeta.set("name", isNode(nameNode) ? nameNode.clone() : existingName);
    }
    const shippedDesc = rowString(shippedPreset, "description");
    const existingDesc = rowString(existingPreset, "description");
    if (typeof existingDesc === "string" && existingDesc.trim().length > 0
      && existingDesc !== shippedDesc && !isShippedPresetDescription(existingDesc, shippedDesc)) {
      const descNode = existingMeta.get("description", true);
      rebasedMeta.set("description", isNode(descNode) ? descNode.clone() : existingDesc);
    }
  }

  return rebased;
}

/** A row's `config` mapping, when it has one. */
function rowConfig(row: RowMap | undefined): RowMap | undefined {
  if (row === undefined) return undefined;
  const config = row.get("config");
  return isMap(config) ? config : undefined;
}

/** Convert a YAML node to its plain JavaScript value. */
function yamlToJs(value: unknown): unknown {
  if (isScalar(value)) return value.value;
  if (isMap(value) || isSeq(value)) return value.toJSON();
  return value;
}

/** One value under a row's config mapping. */
function rowValue(row: RowMap | undefined, key: string): unknown {
  const config = rowConfig(row);
  return config === undefined ? undefined : yamlToJs(config.get(key));
}

/** One scalar row key rendered as text, matching the old text reader's vocabulary. */
function rowString(row: RowMap | undefined, key: string): string | undefined {
  const value = rowValue(row, key);
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** Coerce a parsed list value to the string list the policy vocabulary uses. */
function asStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter((entry) => entry.length > 0);
  }
  if (typeof value === "string") return value.length > 0 ? [value] : [];
  if (typeof value === "number" || typeof value === "boolean") return [String(value)];
  return undefined;
}

/** Read one list-valued row key, or undefined when the key is absent. */
function rowList(row: RowMap | undefined, key: string): string[] | undefined {
  const value = rowValue(row, key);
  if (value === undefined) return undefined;
  return asStringList(value) ?? [];
}

/** Read `writableRootsByDistro`, validating and normalizing its parsed YAML value. */
function rowRootsByDistro(row: RowMap | undefined): Record<string, string[]> | undefined {
  const value = rowValue(row, "writableRootsByDistro");
  if (value === undefined) return undefined;
  if (value === null) return {};
  try {
    return normalizeWritableRootsByDistro(value);
  } catch {
    return undefined;
  }
}

function parseBoolScalar(raw: string | undefined, fallback: boolean): boolean {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return fallback;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx]);
}

/** Read the shipped `environment-wsl-config.daemonRuntime` default when present. */
function shippedEnvDaemonRuntime(shippedDoc: YamlDoc): string | undefined {
  return rowString(findRowDeep(shippedDoc.contents, "environment-wsl-config"), "daemonRuntime");
}

/** Whether a row's config map holds only exact copies of its shipped baseline keys. */
function isOnlyShippedBaseline(config: RowMap, baseline: readonly PolicyKeyUpdate[]): boolean {
  if (baseline.length === 0 || config.items.length === 0 || config.items.length > baseline.length) return false;
  const expected = new Map<string, unknown>();
  for (const entry of baseline) {
    if (entry.value !== undefined) expected.set(entry.key, entry.value);
  }
  if (expected.size === 0) return false;
  for (const pair of config.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") return false;
    if (!expected.has(pair.key.value) || hasJsTag(pair.value)) return false;
    if (!isDeepStrictEqual(yamlToJs(pair.value), expected.get(pair.key.value))) return false;
  }
  return true;
}

/**
 * Inspect the policy settings in an existing profile `cordis.patch.yml`.
 */
export function inspectPolicyFromPatch(shippedSource: string, existingPatchText: string): PolicyInspection {
  let doc: YamlDoc;
  let shippedDoc: YamlDoc;
  let shippedPreset: RowMap;
  try {
    doc = parsePatchDocument(existingPatchText, "Profile cordis.patch.yml");
    shippedDoc = parsePatchDocument(shippedSource, "Shipped cordis.patch.yml");
    shippedPreset = shippedPresetRow(shippedDoc);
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
  const presetRow = findTopLevelRow(doc, "preset-wsl");
  const routingRow = findTopLevelRow(doc, "fs-routing");
  const subprocessRow = findTopLevelRow(doc, "subprocess-wsl");
  const sandboxRow = findTopLevelRow(doc, "sandbox-wsl");
  const envRow = findTopLevelRow(doc, "environment-wsl-config");

  const effectivePreset = presetRow ?? shippedPreset;
  const shellBlock = findRowDeep(effectivePreset, "wsl-shell");
  const fsBlock = findRowDeep(effectivePreset, "wsl-fs");

  const shellDistro = rowString(shellBlock, "distro") ?? DEFAULT_POLICY.distro;
  const fsDistro = rowString(fsBlock, "distro") ?? DEFAULT_POLICY.distro;
  const routingDistro = rowString(routingRow, "distro");
  const subprocessDistro = rowString(subprocessRow, "distro");

  const shellSession = rowString(shellBlock, "sessionSandbox") ?? DEFAULT_POLICY.sessionSandbox;
  const fsSession = rowString(fsBlock, "sessionSandbox") ?? DEFAULT_POLICY.sessionSandbox;
  const sessionSandbox: SessionSandboxMode = SESSION_SANDBOX_MODES.has(shellSession as SessionSandboxMode)
    ? (shellSession as SessionSandboxMode)
    : DEFAULT_POLICY.sessionSandbox;

  const shellBackend = rowString(shellBlock, "agentBackend") ?? DEFAULT_POLICY.agentBackend;
  const agentBackend: AgentBackendMode = AGENT_BACKEND_MODES.has(shellBackend as AgentBackendMode)
    ? (shellBackend as AgentBackendMode)
    : DEFAULT_POLICY.agentBackend;

  const shellRoots = rowList(shellBlock, "writableRoots") ?? [];
  const fsRoots = rowList(fsBlock, "writableRoots") ?? [];
  const sandboxRoots = sandboxRow !== undefined ? (rowList(sandboxRow, "writableRoots") ?? []) : undefined;

  const shellRootsByDistro = rowRootsByDistro(shellBlock);
  const fsRootsByDistro = rowRootsByDistro(fsBlock);
  const sandboxRootsByDistro = sandboxRow !== undefined ? rowRootsByDistro(sandboxRow) : undefined;

  const shellDeny = rowList(shellBlock, "denyReads") ?? [];
  const fsDeny = rowList(fsBlock, "denyReads") ?? [];
  const subprocessDeny = subprocessRow !== undefined ? (rowList(subprocessRow, "denyReads") ?? []) : [];
  const sandboxDeny = sandboxRow !== undefined ? (rowList(sandboxRow, "denyReads") ?? []) : undefined;

  const shellSocket = rowString(shellBlock, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation;
  const fsSocket = rowString(fsBlock, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation;
  const routingSocket = routingRow !== undefined ? (rowString(routingRow, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation) : undefined;
  const sandboxSocket = sandboxRow !== undefined ? (rowString(sandboxRow, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation) : undefined;

  const shellInterop = rowString(shellBlock, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility;
  const fsInterop = rowString(fsBlock, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility;
  const routingInterop = routingRow !== undefined ? (rowString(routingRow, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility) : undefined;
  const sandboxInterop = sandboxRow !== undefined ? (rowString(sandboxRow, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility) : undefined;

  const shellMask = parseBoolScalar(rowString(shellBlock, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive);
  const fsMask = parseBoolScalar(rowString(fsBlock, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive);
  const routingMask = routingRow !== undefined
    ? parseBoolScalar(rowString(routingRow, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive)
    : undefined;
  const sandboxMask = sandboxRow !== undefined
    ? parseBoolScalar(rowString(sandboxRow, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive)
    : undefined;

  const envSession = envRow !== undefined ? rowString(envRow, "sessionSandbox") : undefined;
  const envRoots = envRow !== undefined ? (rowList(envRow, "writableRoots") ?? []) : undefined;
  const envRootsByDistro = envRow !== undefined ? rowRootsByDistro(envRow) : undefined;
  const envDeny = envRow !== undefined ? (rowList(envRow, "denyReads") ?? []) : undefined;
  const envSocket = envRow !== undefined ? (rowString(envRow, "socketIsolation") ?? DEFAULT_POLICY.socketIsolation) : undefined;
  const envInterop = envRow !== undefined ? (rowString(envRow, "interopVisibility") ?? DEFAULT_POLICY.interopVisibility) : undefined;
  const envMask = envRow !== undefined
    ? parseBoolScalar(rowString(envRow, "maskWindowsDrive"), DEFAULT_POLICY.maskWindowsDrive)
    : undefined;
  const envNetwork = envRow !== undefined ? rowString(envRow, "networkIsolation") : undefined;

  const networkRaw = rowString(shellBlock, "networkIsolation");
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
  if (sandboxRow !== undefined) {
    if (sandboxRootsByDistro === undefined) {
      if (Object.keys(shellByDistro).length > 0) drifts.push("writableRootsByDistro: preset-wsl vs sandbox-wsl");
    } else if (!sameWritableRootsByDistro(shellByDistro, sandboxRootsByDistro)) {
      drifts.push("writableRootsByDistro: preset-wsl vs sandbox-wsl");
    }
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
  } else if (socketIsolation !== DEFAULT_POLICY.socketIsolation && routingRow === undefined) {
    drifts.push("socketIsolation: fs-routing missing");
  }
  if ((socketIsolation !== DEFAULT_POLICY.socketIsolation || (sandboxSocket !== undefined && sandboxSocket !== DEFAULT_POLICY.socketIsolation)) && (sandboxSocket ?? DEFAULT_POLICY.socketIsolation) !== shellSocket) {
    drifts.push("socketIsolation: preset-wsl vs sandbox-wsl");
  }

  if (shellInterop !== fsInterop || (routingInterop !== undefined && routingInterop !== shellInterop)) {
    drifts.push("interopVisibility: preset-wsl vs fs-routing");
  } else if (interopVisibility !== DEFAULT_POLICY.interopVisibility && routingRow === undefined) {
    drifts.push("interopVisibility: fs-routing missing");
  }
  if ((interopVisibility !== DEFAULT_POLICY.interopVisibility || (sandboxInterop !== undefined && sandboxInterop !== DEFAULT_POLICY.interopVisibility)) && (sandboxInterop ?? DEFAULT_POLICY.interopVisibility) !== shellInterop) {
    drifts.push("interopVisibility: preset-wsl vs sandbox-wsl");
  }

  if (shellMask !== fsMask || (routingMask !== undefined && routingMask !== shellMask)) {
    drifts.push("maskWindowsDrive: preset-wsl vs fs-routing");
  } else if (shellMask !== DEFAULT_POLICY.maskWindowsDrive && routingRow === undefined) {
    drifts.push("maskWindowsDrive: fs-routing missing");
  }
  if ((shellMask !== DEFAULT_POLICY.maskWindowsDrive || (sandboxMask !== undefined && sandboxMask !== DEFAULT_POLICY.maskWindowsDrive)) && (sandboxMask ?? DEFAULT_POLICY.maskWindowsDrive) !== shellMask) {
    drifts.push("maskWindowsDrive: preset-wsl vs sandbox-wsl");
  }
  if ((shellSession !== DEFAULT_POLICY.sessionSandbox || envSession !== undefined) && (envSession ?? DEFAULT_POLICY.sessionSandbox) !== shellSession) {
    drifts.push("sessionSandbox: preset-wsl vs environment-wsl-config");
  }
  if (shellRoots.length > 0 && (envRoots === undefined || !sameStringList(shellRoots, envRoots))) {
    drifts.push("writableRoots: preset-wsl vs environment-wsl-config");
  } else if (envRoots !== undefined && envRoots.length > 0 && !sameStringList(shellRoots, envRoots)) {
    drifts.push("writableRoots: preset-wsl vs environment-wsl-config");
  }
  if (envRow === undefined) {
    if (Object.keys(shellByDistro).length > 0) drifts.push("writableRootsByDistro: preset-wsl vs environment-wsl-config");
  } else if (envRootsByDistro === undefined) {
    if (Object.keys(shellByDistro).length > 0) drifts.push("writableRootsByDistro: preset-wsl vs environment-wsl-config");
  } else if (!sameWritableRootsByDistro(shellByDistro, envRootsByDistro)) {
    drifts.push("writableRootsByDistro: preset-wsl vs environment-wsl-config");
  }
  if ((shellDeny.length > 0 || (envDeny !== undefined && envDeny.length > 0)) && (envDeny === undefined || !sameStringList(shellDeny, envDeny))) {
    drifts.push("denyReads: preset-wsl vs environment-wsl-config");
  }
  if ((socketIsolation !== DEFAULT_POLICY.socketIsolation || (envSocket !== undefined && envSocket !== DEFAULT_POLICY.socketIsolation)) && (envSocket ?? DEFAULT_POLICY.socketIsolation) !== shellSocket) {
    drifts.push("socketIsolation: preset-wsl vs environment-wsl-config");
  }
  if ((interopVisibility !== DEFAULT_POLICY.interopVisibility || (envInterop !== undefined && envInterop !== DEFAULT_POLICY.interopVisibility)) && (envInterop ?? DEFAULT_POLICY.interopVisibility) !== shellInterop) {
    drifts.push("interopVisibility: preset-wsl vs environment-wsl-config");
  }
  if ((shellMask !== DEFAULT_POLICY.maskWindowsDrive || (envMask !== undefined && envMask !== DEFAULT_POLICY.maskWindowsDrive)) && (envMask ?? DEFAULT_POLICY.maskWindowsDrive) !== shellMask) {
    drifts.push("maskWindowsDrive: preset-wsl vs environment-wsl-config");
  }
  if ((networkIsolation !== DEFAULT_POLICY.networkIsolation || envNetwork !== undefined) && (envNetwork ?? DEFAULT_POLICY.networkIsolation) !== networkIsolation) {
    drifts.push("networkIsolation: preset-wsl vs environment-wsl-config");
  }
  const shippedDaemonRuntime = shippedEnvDaemonRuntime(shippedDoc);
  if (envRow !== undefined && shippedDaemonRuntime !== undefined && rowConfig(envRow)?.has("daemonRuntime") !== true) {
    drifts.push("daemonRuntime: environment-wsl-config missing shipped default");
  }
  if (presetRow !== undefined && isPresetOutdated(presetRow, shippedPreset)) {
    drifts.push("preset-wsl: outdated built-in rows");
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
  const hasOverrides = presetRow !== undefined || routingRow !== undefined || subprocessRow !== undefined
    || sandboxRow !== undefined || envRow !== undefined || findTopLevelRow(doc, "wsl-preflight") !== undefined
    || findTopLevelRow(doc, "wsl-shell-env") !== undefined;

  return {
    policy,
    posture: derivePosture(policy),
    hasOverrides,
    drifts,
    nestedRowIds: nestedIds,
    editable: true,
  };
}

interface PolicyKeyUpdate {
  readonly key: string;
  readonly value: unknown;
}

const TOP_LEVEL_MANAGED_IDS = new Set([
  "preset-wsl",
  "subprocess-wsl",
  "fs-routing",
  "sandbox-wsl",
  "environment-wsl-config",
  "wsl-preflight",
  "wsl-shell-env",
]);

/** Whether one YAML node (or any nested node) carries the application's `!!js` tag. */
function hasJsTag(node: unknown): boolean {
  if (!isNode(node)) return false;
  const tag = (node as { tag?: unknown }).tag;
  if (typeof tag === "string" && tag === "tag:yaml.org,2002:js") return true;
  if (isMap(node)) return node.items.some((pair) => hasJsTag(pair.key) || hasJsTag(pair.value));
  if (isSeq(node)) return node.items.some((item) => hasJsTag(item));
  return false;
}

/** Build a YAML node for one policy value; collections use compact flow style. */
function policyNode(doc: YamlDoc, value: unknown): Node {
  const node = doc.createNode(value);
  if (isSeq(node) || isMap(node)) {
    node.flow = true;
    if (isMap(node)) {
      for (const pair of node.items) {
        const child = pair.value;
        if (isSeq(child) || isMap(child)) child.flow = true;
      }
    }
  }
  return node;
}

/** The policy keys one nested preset row carries, with `undefined` meaning "delete". */
function presetPolicyUpdates(rowId: "wsl-shell" | "wsl-fs", policy: WslPolicyState): PolicyKeyUpdate[] {
  return [
    { key: "distro", value: policy.distro },
    // Old text edits wrote `true`/`false` as plain YAML booleans; keep that
    // schema (sessionSandbox is boolean | "auto") rather than a quoted string.
    { key: "sessionSandbox", value: policy.sessionSandbox === "auto" ? "auto" : policy.sessionSandbox === "true" },
    ...(rowId === "wsl-shell" ? [{ key: "agentBackend", value: policy.agentBackend }] : []),
    { key: "writableRoots", value: policy.writableRoots.length > 0 ? [...policy.writableRoots] : undefined },
    { key: "writableRootsByDistro", value: Object.keys(policy.writableRootsByDistro).length > 0 ? policy.writableRootsByDistro : undefined },
    { key: "denyReads", value: policy.denyReads.length > 0 ? [...policy.denyReads] : undefined },
    { key: "socketIsolation", value: policy.socketIsolation !== DEFAULT_POLICY.socketIsolation ? policy.socketIsolation : undefined },
    { key: "interopVisibility", value: policy.interopVisibility !== DEFAULT_POLICY.interopVisibility ? policy.interopVisibility : undefined },
    { key: "maskWindowsDrive", value: policy.maskWindowsDrive !== DEFAULT_POLICY.maskWindowsDrive ? policy.maskWindowsDrive : undefined },
    ...(rowId === "wsl-shell"
      ? [{ key: "networkIsolation", value: policy.networkIsolation !== DEFAULT_POLICY.networkIsolation ? policy.networkIsolation : undefined }]
      : []),
  ];
}

/** Apply one row's key updates, skipping writes whose value is already equal. */
function applyConfigUpdates(doc: YamlDoc, row: RowMap, updates: readonly PolicyKeyUpdate[], label: string): void {
  let config = rowConfig(row);
  const hasSet = updates.some((update) => update.value !== undefined);
  if (config === undefined) {
    if (!hasSet) return;
    const created = doc.createNode({});
    if (!isMap(created)) return;
    row.set("config", created);
    config = created;
  }
  for (const { key, value } of updates) {
    const existingNode = config.get(key, true);
    if (isDeepStrictEqual(yamlToJs(existingNode), value)) continue;
    if (hasJsTag(existingNode)) {
      throw new PolicyTaggedKeyError(
        `policy-config: managed key "${label}.${key}" carries a !!js expression; refusing to overwrite or remove it — edit cordis.patch.yml manually`,
      );
    }
    if (value === undefined) {
      config.delete(key);
      continue;
    }
    config.set(key, policyNode(doc, value));
  }
}

/** The preset row's `wsl-shell` and `wsl-fs` entries must both exist. */
function applyPresetPolicy(doc: YamlDoc, preset: RowMap, policy: WslPolicyState): void {
  for (const id of ["wsl-shell", "wsl-fs"] as const) {
    const sub = findRowDeep(preset, id);
    if (sub === undefined) throw new Error(`policy-config: preset-wsl row carries no "${id}" entry`);
    applyConfigUpdates(doc, sub, presetPolicyUpdates(id, policy), `preset-wsl.${id}`);
  }
}

/** Update, create, or drop one managed top-level row. */
function applyTopLevelPolicy(
  doc: YamlDoc,
  seq: YAMLSeq,
  rowId: string,
  updates: readonly PolicyKeyUpdate[],
  shippedBaseline: readonly PolicyKeyUpdate[] = [],
): void {
  let row = findTopLevelRow(doc, rowId);
  if (row === undefined) {
    if (!updates.some((update) => update.value !== undefined)) return;
    const created = doc.createNode({ id: rowId, config: {} });
    if (!isMap(created)) return;
    seq.items.push(created);
    row = created;
  }
  const configBefore = rowConfig(row);
  const seedUpdates = shippedBaseline.filter((entry) => entry.value !== undefined && configBefore?.has(entry.key) !== true);
  applyConfigUpdates(doc, row, [...seedUpdates, ...updates], rowId);
  const config = rowConfig(row);
  if (config === undefined || config.items.length === 0 || isOnlyShippedBaseline(config, shippedBaseline)) {
    const index = seq.items.indexOf(row);
    if (index >= 0) seq.items.splice(index, 1);
  }
}

/** Return the document's top-level sequence, creating one for an empty file. */
function ensureTopLevelSeq(doc: YamlDoc): YAMLSeq {
  const existing = topLevelSeq(doc);
  if (existing !== undefined) {
    // An empty `[]` is accepted; growing it turns the list back into block style.
    existing.flow = false;
    return existing;
  }
  if (doc.contents == null) {
    const created = doc.createNode([]);
    if (isSeq(created)) {
      doc.contents = created;
      return created;
    }
  }
  throw new PolicyPatchFormatError("Profile cordis.patch.yml is not a top-level YAML block list; edit it manually");
}

/**
 * Drop misplaced top-level `wsl-shell`/`wsl-fs` rows (they belong inside
 * preset-wsl) and earlier duplicates of managed top-level rows, keeping the
 * last occurrence the edit updates.
 */
function dropDuplicateManagedRows(seq: YAMLSeq): void {
  const seen = new Set<string>();
  for (let index = seq.items.length - 1; index >= 0; index -= 1) {
    const item = seq.items[index];
    if (!isMap(item)) continue;
    const id = item.get("id");
    if (typeof id !== "string") continue;
    if (id === "wsl-shell" || id === "wsl-fs") {
      seq.items.splice(index, 1);
      continue;
    }
    if (!TOP_LEVEL_MANAGED_IDS.has(id)) continue;
    if (seen.has(id)) seq.items.splice(index, 1);
    else seen.add(id);
  }
}

/** Render the edited document, keeping old behavior for an emptied patch. */
function renderPatchDocument(doc: YamlDoc): string {
  const seq = topLevelSeq(doc);
  const rendered = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
  if (seq !== undefined && seq.items.length === 0 && rendered.trim() === "[]") return "";
  return rendered;
}

/**
 * Merge validated WSL policy settings into `existingPatchText`, keeping every
 * unrelated entry, comment, and non-policy WSL key. Reads and edits go through
 * the `yaml` Document API; malformed or non-block-list profiles are refused
 * instead of being partially rewritten.
 */
export function mergePolicyIntoPatch(shippedSource: string, existingPatchText: string, rawInput: unknown): string {
  const policy = validatePolicyInput(rawInput);
  const doc = parsePatchDocument(existingPatchText, "Profile cordis.patch.yml");
  const shippedDoc = parsePatchDocument(shippedSource, "Shipped cordis.patch.yml");
  const shippedPreset = shippedPresetRow(shippedDoc);
  const shippedDaemonRuntime = shippedEnvDaemonRuntime(shippedDoc);
  const envBaseline: PolicyKeyUpdate[] = shippedDaemonRuntime !== undefined
    ? [{ key: "daemonRuntime", value: shippedDaemonRuntime }]
    : [];
  const seq = ensureTopLevelSeq(doc);
  dropDuplicateManagedRows(seq);

  const existingPreset = findTopLevelRow(doc, "preset-wsl");
  const needsRebase = existingPreset !== undefined && isPresetOutdated(existingPreset, shippedPreset);
  if (needsRebase) {
    const rebased = rebasePresetRow(doc, existingPreset, shippedPreset);
    applyPresetPolicy(doc, rebased, policy);
    const presetIsShipped = isDeepStrictEqual(rebased.toJSON() as unknown, shippedPreset.toJSON() as unknown);
    const index = seq.items.indexOf(existingPreset);
    if (index >= 0) {
      if (presetIsShipped) seq.items.splice(index, 1);
      else seq.items[index] = rebased;
    }
  } else {
    const presetSource = existingPreset ?? shippedPreset;
    const cloned = existingPreset === undefined ? presetSource.clone() : presetSource;
    if (!isMap(cloned)) throw new Error("policy-config: shipped preset-wsl row is not a mapping");
    applyPresetPolicy(doc, cloned, policy);
    const presetIsShipped = isDeepStrictEqual(cloned.toJSON() as unknown, shippedPreset.toJSON() as unknown);
    if (existingPreset === undefined) {
      if (!presetIsShipped) seq.items.push(cloned);
    } else if (presetIsShipped) {
      const index = seq.items.indexOf(existingPreset);
      if (index >= 0) seq.items.splice(index, 1);
    }
  }

  const distroOverride = policy.distro !== DEFAULT_POLICY.distro ? policy.distro : undefined;
  const denyReads = policy.denyReads.length > 0 ? [...policy.denyReads] : undefined;
  const socketIsolation = policy.socketIsolation !== DEFAULT_POLICY.socketIsolation ? policy.socketIsolation : undefined;
  const interopVisibility = policy.interopVisibility !== DEFAULT_POLICY.interopVisibility ? policy.interopVisibility : undefined;
  const maskWindowsDrive = policy.maskWindowsDrive !== DEFAULT_POLICY.maskWindowsDrive ? policy.maskWindowsDrive : undefined;
  const writableRoots = policy.writableRoots.length > 0 ? [...policy.writableRoots] : undefined;
  const writableRootsByDistro = Object.keys(policy.writableRootsByDistro).length > 0 ? policy.writableRootsByDistro : undefined;

  applyTopLevelPolicy(doc, seq, "subprocess-wsl", [
    { key: "distro", value: distroOverride },
    { key: "denyReads", value: denyReads },
  ]);
  applyTopLevelPolicy(doc, seq, "fs-routing", [
    { key: "distro", value: distroOverride },
    { key: "socketIsolation", value: socketIsolation },
    { key: "interopVisibility", value: interopVisibility },
    { key: "maskWindowsDrive", value: maskWindowsDrive },
  ]);
  applyTopLevelPolicy(doc, seq, "sandbox-wsl", [
    { key: "writableRoots", value: writableRoots },
    { key: "writableRootsByDistro", value: writableRootsByDistro },
    { key: "denyReads", value: denyReads },
    { key: "socketIsolation", value: socketIsolation },
    { key: "interopVisibility", value: interopVisibility },
    { key: "maskWindowsDrive", value: maskWindowsDrive },
  ]);
  const sessionSandboxOverride = policy.sessionSandbox === "auto"
    ? undefined
    : policy.sessionSandbox === "true";
  const networkIsolationOverride = policy.networkIsolation !== DEFAULT_POLICY.networkIsolation
    ? policy.networkIsolation
    : undefined;
  applyTopLevelPolicy(doc, seq, "environment-wsl-config", [
    { key: "sessionSandbox", value: sessionSandboxOverride },
    { key: "writableRoots", value: writableRoots },
    { key: "writableRootsByDistro", value: writableRootsByDistro },
    { key: "denyReads", value: denyReads },
    { key: "socketIsolation", value: socketIsolation },
    { key: "interopVisibility", value: interopVisibility },
    { key: "maskWindowsDrive", value: maskWindowsDrive },
    { key: "networkIsolation", value: networkIsolationOverride },
  ], envBaseline);
  applyTopLevelPolicy(doc, seq, "wsl-preflight", [
    { key: "distro", value: distroOverride },
    { key: "sessionSandbox", value: sessionSandboxOverride },
  ]);
  applyTopLevelPolicy(doc, seq, "wsl-shell-env", [
    { key: "distro", value: distroOverride },
  ]);

  return renderPatchDocument(doc);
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
 * Write the patch file asynchronously through a same-directory temp file and
 * `rename`, retrying transient Windows rename errors (`EPERM`, `EBUSY`,
 * `EACCES`, `ENOENT`) with bounded exponential backoff. The temporary file is
 * always removed when an attempt fails.
 *
 * @param patchPath - the target `cordis.patch.yml` path.
 * @param content - the complete UTF-8 file content.
 * @param options - retry tuning seams (tests shrink the delay).
 * @returns completion once the rename landed.
 */
export async function writePatchFileAtomicAsync(
  patchPath: string,
  content: string,
  options: { attempts?: number; retryBaseMs?: number } = {},
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? 5);
  const retryBaseMs = Math.max(0, options.retryBaseMs ?? 25);
  await mkdirAsync(dirname(patchPath), { recursive: true });
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const tempPath = `${patchPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      await writeFileAsync(tempPath, content, "utf8");
      await renameAsync(tempPath, patchPath);
      return;
    } catch (error) {
      lastError = error;
      try {
        await rmAsync(tempPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      const transient = code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOENT";
      if (!transient || attempt === attempts - 1) break;
      await new Promise((resolve) => setTimeout(resolve, retryBaseMs * 2 ** attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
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
    '      target="$HOME"; probe="$HOME"; rest="" ;;',
    '    "~/"*)',
    '      if [ -z "$HOME" ] || [ "${HOME#/}" = "$HOME" ]; then printf "REJECT|home-unresolved|%s\\n" "$orig"; continue; fi',
    '      target="$HOME/${orig#\\~/}"; probe="$HOME"; rest="${orig#\\~/}" ;;',
    '    /*)',
    '      target="$orig"; probe=""; rest="${orig#/}" ;;',
    '    *)',
    '      printf "REJECT|invalid-path|%s\\n" "$orig"; continue ;;',
    '  esac',
    '  bad=""',
    '  while [ -n "$rest" ]; do',
    '    case "$rest" in',
    '      */*) part="${rest%%/*}"; rest="${rest#*/}" ;;',
    '      *) part="$rest"; rest="" ;;',
    '    esac',
    '    [ -n "$part" ] || continue',
    '    if [ -z "$probe" ]; then probe="/$part"; else probe="${probe%/}/$part"; fi',
    '    if [ -L "$probe" ]; then bad="$probe"; break; fi',
    '  done',
    '  if [ -n "$bad" ]; then printf "REJECT|symlink|%s\\n" "$orig";',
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

/** Read a patch file asynchronously, treating a missing file as empty. */
export async function readPatchFileSafeAsync(patchPath: string): Promise<string> {
  try {
    return await readFileAsync(patchPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "";
    throw error;
  }
}
