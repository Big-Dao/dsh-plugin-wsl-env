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
    readonly rejected: Array<{
        path: string;
        reason: string;
    }>;
}
/** Shipped defaults when no profile patch overrides policy keys. */
export declare const DEFAULT_POLICY: WslPolicyState;
/** Named security postures offered in the WSL panel. */
export declare const SECURITY_POSTURES: Readonly<Record<"standard" | "balanced" | "strict", SecurityPosturePreset>>;
/** Common Linux toolchain cache presets toggled from the WSL panel. */
export declare const TOOLCHAIN_CACHE_PRESETS: readonly PolicyPathPreset[];
/** Common sensitive credential path presets for `denyReads`. */
export declare const DENY_READS_PRESETS: readonly PolicyPathPreset[];
/** Input failed schema, path, or conflict validation (HTTP 400). */
export declare class PolicyValidationError extends Error {
    constructor(message: string);
}
/** Existing profile patch file uses an unsupported layout (HTTP 409). */
export declare class PolicyPatchFormatError extends Error {
    constructor(message: string);
}
/** Existing profile patch carries a `!!js` managed key the panel must not rewrite (HTTP 409). */
export declare class PolicyTaggedKeyError extends Error {
    constructor(message: string);
}
/** Clone a policy object with fresh arrays. */
export declare function clonePolicy(policy: WslPolicyState): WslPolicyState;
/**
 * Derive the named security posture matching `policy`, or `"custom"`.
 */
export declare function derivePosture(policy: Pick<WslPolicyState, "socketIsolation" | "interopVisibility" | "maskWindowsDrive" | "networkIsolation">): PolicyPosture;
/**
 * Validate and normalize incoming policy state, rejecting invalid paths and
 * `writableRoots`/`denyReads` overlap.
 *
 * @throws {PolicyValidationError} when any field is invalid or conflicting.
 */
export declare function validatePolicyInput(raw: unknown): WslPolicyState;
/**
 * Extract the shipped `preset-wsl` row from package `cordis.patch.yml`, dedented
 * to top-level indentation.
 */
export declare function extractShippedPresetBlock(shippedSource: string): string;
/** Top-level nested-row ids mistakenly written at root scope. */
export declare function findNestedRowIds(text: string): string[];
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
/**
 * Split a profile `cordis.patch.yml` into leading comments and top-level `- ...`
 * entries without re-serializing unrelated rows.
 *
 * @throws {PolicyPatchFormatError} if non-empty content is not a YAML block sequence.
 */
export declare function splitTopLevelPatchEntries(text: string): ParsedPatchDocument;
/**
 * Inspect the policy settings in an existing profile `cordis.patch.yml`.
 */
export declare function inspectPolicyFromPatch(shippedSource: string, existingPatchText: string): PolicyInspection;
/**
 * Merge validated WSL policy settings into `existingPatchText`, keeping every
 * unrelated entry, comment, and non-policy WSL key. Reads and edits go through
 * the `yaml` Document API; malformed or non-block-list profiles are refused
 * instead of being partially rewritten.
 */
export declare function mergePolicyIntoPatch(shippedSource: string, existingPatchText: string, rawInput: unknown): string;
/**
 * Reset managed policy keys to defaults while preserving unrelated rows and
 * non-policy WSL settings.
 */
export declare function removePolicyFromPatch(shippedSource: string, existingPatchText: string): string;
/**
 * Atomically write updated patch YAML in the same directory so `renameSync`
 * cannot fail with `EXDEV`. Removes temporary files if writing fails.
 */
export declare function writePatchFileAtomic(patchPath: string, content: string): void;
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
export declare function writePatchFileAtomicAsync(patchPath: string, content: string, options?: {
    attempts?: number;
    retryBaseMs?: number;
}): Promise<void>;
/**
 * Probe which curated toolchain cache directories exist inside `distro`'s `$HOME`.
 * Uses one static POSIX shell script with zero interpolated user arguments.
 *
 * The probe answers per *path*, not per preset: a preset whose registry exists
 * but whose sibling (`~/.cargo/git`) does not must not be reported as a whole,
 * or a grant list built from the answer names a directory that is not there.
 */
export declare function detectDistroToolchainCaches(distro: string, options?: {
    wslPath?: string;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<DetectedToolchainCaches>;
/**
 * Create missing `writableRoots` directories inside `distro`'s filesystem without
 * crossing symlinks or replacing non-directory files. Uses one static POSIX sh
 * script with validated paths passed solely as positional arguments.
 *
 * @throws {PolicyValidationError} when `distro` or any `paths` entry is invalid or empty.
 */
export declare function ensureDistroWritableRoots(distro: string, paths: readonly string[], options?: {
    wslPath?: string;
    signal?: AbortSignal;
    run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<EnsureWritableRootsResult>;
/** Read a patch file safely, returning empty string when absent. */
export declare function readPatchFileSafe(patchPath: string): string;
/** Read a patch file asynchronously, treating a missing file as empty. */
export declare function readPatchFileSafeAsync(patchPath: string): Promise<string>;
