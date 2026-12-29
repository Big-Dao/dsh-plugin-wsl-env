/**
 * Peer-free visual policy configuration reader, validator, non-destructive YAML
 * patch editor, and distro toolchain cache detector.
 *
 * Keeps `writableRoots`, `denyReads`, `allowDevices`, `socketIsolation`, `interopVisibility`,
 * and `networkIsolation` synchronized across the rows that
 * read them (`preset-wsl`'s nested `wsl-shell` and `wsl-fs`, plus top-level
 * `subprocess-wsl`, `fs-routing`, `sandbox-wsl`, and `environment-wsl-config`) while preserving every
 * unrelated entry and non-policy override in a profile's `cordis.patch.yml`.
 *
 * This is a TypeScript source built to `lib/policy-config.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/policy-config
 */
import { ALLOWED_DEVICE_NAMES, DEFAULT_POLICY, DENY_READS_PRESETS, SECURITY_POSTURES, TOOLCHAIN_CACHE_PRESETS, clonePolicy, derivePosture, sameAllowDevices, type AgentBackendMode, type AllowedDeviceName, type ExecHostSandboxMode, type InteropVisibilityMode, type NetworkIsolationMode, type PolicyPathPreset, type PolicyPosture, type SecurityPosturePreset, type SessionSandboxMode, type SocketIsolationMode, type WslPolicyState } from "./policy-core.js";
export { ALLOWED_DEVICE_NAMES, DEFAULT_POLICY, DENY_READS_PRESETS, SECURITY_POSTURES, TOOLCHAIN_CACHE_PRESETS, clonePolicy, derivePosture, sameAllowDevices, };
export type { AgentBackendMode, AllowedDeviceName, ExecHostSandboxMode, InteropVisibilityMode, NetworkIsolationMode, PolicyPathPreset, PolicyPosture, SecurityPosturePreset, SessionSandboxMode, SocketIsolationMode, WslPolicyState, };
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
