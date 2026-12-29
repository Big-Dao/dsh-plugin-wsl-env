/**
 * Pure, runtime-agnostic policy types, shipped defaults, presets, and helpers
 * shared across server code (`src/policy-config.ts`, `src/provider-common.ts`),
 * the browser bundle (`client/policy-card.js`), and the standalone doctor CLI
 * (`scripts/doctor/parsers.mjs`). Zero `node:*` or peer imports.
 *
 * This is a TypeScript source built to `lib/policy-core.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/policy-core
 */
import { ALLOWED_DEVICE_NAMES, type AllowedDeviceName } from "./bwrap.js";
export { ALLOWED_DEVICE_NAMES };
export type { AllowedDeviceName };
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
/** Outer `bwrap` sandbox mode on `environment-wsl-config` (Layer B daemon). */
export type ExecHostSandboxMode = "workspace-write" | "read-only" | "danger-full-access";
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
    /** Outer `bwrap` sandbox mode on `environment-wsl-config` (Layer B daemon). */
    execHostSandboxMode: ExecHostSandboxMode;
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
    /** Optional device passthrough allowlist across `wsl-shell`, `sandbox-wsl`, and `environment-wsl-config`. */
    allowDevices: AllowedDeviceName[];
    /** Host/user/container socket masking stance. */
    socketIsolation: SocketIsolationMode;
    /** WSL interop transport visibility inside `bwrap`. */
    interopVisibility: InteropVisibilityMode;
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
    readonly networkIsolation: NetworkIsolationMode;
}
/** Shipped defaults when no profile patch overrides policy keys. */
export declare const DEFAULT_POLICY: WslPolicyState;
/** Named security postures offered in the WSL panel. */
export declare const SECURITY_POSTURES: Readonly<Record<"standard" | "balanced" | "strict", SecurityPosturePreset>>;
/** Common Linux toolchain cache presets toggled from the WSL panel. */
export declare const TOOLCHAIN_CACHE_PRESETS: readonly PolicyPathPreset[];
/** Common sensitive credential path presets for `denyReads`. */
export declare const DENY_READS_PRESETS: readonly PolicyPathPreset[];
/** Clone a policy object (or partial snapshot) with fresh arrays. */
export declare function clonePolicy(policy: Partial<WslPolicyState> | undefined): WslPolicyState;
/** Derive the named security posture matching `policy`, or `"custom"`. */
export declare function derivePosture(policy: Pick<WslPolicyState, "socketIsolation" | "interopVisibility" | "networkIsolation">): PolicyPosture;
/** Whether confined profiles shadow `/mnt` for an `interopVisibility` stance. */
export declare function effectiveMaskWindowsDrive(config: {
    interopVisibility?: InteropVisibilityMode;
}): boolean;
/** Whether two per-distro override maps name the same distros and paths in order. */
export declare function sameWritableRootsByDistro(a: Record<string, string[]>, b: Record<string, string[]>): boolean;
/** Whether two `allowDevices` lists contain the same names in order. */
export declare function sameAllowDevices(a: readonly string[], b: readonly string[]): boolean;
