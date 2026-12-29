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
export const DEFAULT_POLICY: WslPolicyState = Object.freeze({
  distro: "",
  sessionSandbox: "auto",
  agentBackend: "auto",
  execHostSandboxMode: "workspace-write",
  writableRoots: [],
  writableRootsByDistro: Object.freeze({}) as Record<string, string[]>,
  denyReads: [],
  allowDevices: [],
  socketIsolation: "off",
  interopVisibility: "visible",
  networkIsolation: "inherit",
});

/** Named security postures offered in the WSL panel. */
export const SECURITY_POSTURES: Readonly<Record<"standard" | "balanced" | "strict", SecurityPosturePreset>> = Object.freeze({
  standard: Object.freeze({
    socketIsolation: "off",
    interopVisibility: "visible",
    networkIsolation: "inherit",
  }),
  balanced: Object.freeze({
    socketIsolation: "session-bus",
    interopVisibility: "visible",
    networkIsolation: "inherit",
  }),
  strict: Object.freeze({
    socketIsolation: "strict",
    interopVisibility: "masked",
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

/** Clone a policy object (or partial snapshot) with fresh arrays. */
export function clonePolicy(policy: Partial<WslPolicyState> | undefined): WslPolicyState {
  return {
    distro: typeof policy?.distro === "string" ? policy.distro : DEFAULT_POLICY.distro,
    sessionSandbox: policy?.sessionSandbox ?? DEFAULT_POLICY.sessionSandbox,
    agentBackend: policy?.agentBackend ?? DEFAULT_POLICY.agentBackend,
    execHostSandboxMode: policy?.execHostSandboxMode ?? DEFAULT_POLICY.execHostSandboxMode,
    writableRoots: Array.isArray(policy?.writableRoots) ? [...policy.writableRoots] : [],
    writableRootsByDistro: Object.fromEntries(
      Object.entries(policy?.writableRootsByDistro ?? {}).map(([name, values]) => [name, Array.isArray(values) ? [...values] : []]),
    ),
    denyReads: Array.isArray(policy?.denyReads) ? [...policy.denyReads] : [],
    allowDevices: Array.isArray(policy?.allowDevices)
      ? [...new Set(policy.allowDevices.filter(
        (entry): entry is AllowedDeviceName => (ALLOWED_DEVICE_NAMES as readonly string[]).includes(entry),
      ))]
      : [],
    socketIsolation: policy?.socketIsolation ?? DEFAULT_POLICY.socketIsolation,
    interopVisibility: policy?.interopVisibility ?? DEFAULT_POLICY.interopVisibility,
    networkIsolation: policy?.networkIsolation ?? DEFAULT_POLICY.networkIsolation,
  };
}

/** Derive the named security posture matching `policy`, or `"custom"`. */
export function derivePosture(
  policy: Pick<WslPolicyState, "socketIsolation" | "interopVisibility" | "networkIsolation">,
): PolicyPosture {
  for (const name of ["standard", "balanced", "strict"] as const) {
    const preset = SECURITY_POSTURES[name];
    if (
      policy.socketIsolation === preset.socketIsolation
      && policy.interopVisibility === preset.interopVisibility
      && policy.networkIsolation === preset.networkIsolation
    ) {
      return name;
    }
  }
  return "custom";
}

/** Whether confined profiles shadow `/mnt` for an `interopVisibility` stance. */
export function effectiveMaskWindowsDrive(config: { interopVisibility?: InteropVisibilityMode }): boolean {
  return config.interopVisibility !== undefined && config.interopVisibility !== "visible";
}

/** Whether two per-distro override maps name the same distros and paths in order. */
export function sameWritableRootsByDistro(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(b, key)) return false;
    const aValues = a[key] ?? [];
    const bValues = b[key] ?? [];
    if (aValues.length !== bValues.length) return false;
    for (let i = 0; i < aValues.length; i += 1) {
      if (aValues[i] !== bValues[i]) return false;
    }
  }
  return true;
}

/** Whether two `allowDevices` lists contain the same names in order. */
export function sameAllowDevices(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}
