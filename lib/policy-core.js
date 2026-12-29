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
import { ALLOWED_DEVICE_NAMES } from "./bwrap.js";
export { ALLOWED_DEVICE_NAMES };
/** Shipped defaults when no profile patch overrides policy keys. */
export const DEFAULT_POLICY = Object.freeze({
    distro: "",
    sessionSandbox: "auto",
    agentBackend: "auto",
    execHostSandboxMode: "workspace-write",
    writableRoots: [],
    writableRootsByDistro: Object.freeze({}),
    denyReads: [],
    allowDevices: [],
    socketIsolation: "off",
    interopVisibility: "visible",
    networkIsolation: "inherit",
});
/** Named security postures offered in the WSL panel. */
export const SECURITY_POSTURES = Object.freeze({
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
export const TOOLCHAIN_CACHE_PRESETS = Object.freeze([
    Object.freeze({ id: "npm", paths: Object.freeze(["~/.npm"]) }),
    Object.freeze({ id: "pnpm", paths: Object.freeze(["~/.local/share/pnpm"]) }),
    Object.freeze({ id: "yarn", paths: Object.freeze(["~/.cache/yarn"]) }),
    Object.freeze({ id: "cargo", paths: Object.freeze(["~/.cargo/registry", "~/.cargo/git"]) }),
    Object.freeze({ id: "cache", paths: Object.freeze(["~/.cache"]) }),
    Object.freeze({ id: "go", paths: Object.freeze(["~/go/pkg/mod"]) }),
]);
/** Common sensitive credential path presets for `denyReads`. */
export const DENY_READS_PRESETS = Object.freeze([
    Object.freeze({ id: "ssh", paths: Object.freeze(["~/.ssh"]) }),
    Object.freeze({ id: "aws", paths: Object.freeze(["~/.aws"]) }),
    Object.freeze({ id: "gnupg", paths: Object.freeze(["~/.gnupg"]) }),
    Object.freeze({ id: "gh", paths: Object.freeze(["~/.config/gh"]) }),
    Object.freeze({ id: "kube", paths: Object.freeze(["~/.kube"]) }),
    Object.freeze({ id: "docker", paths: Object.freeze(["~/.docker"]) }),
    Object.freeze({ id: "tokens", paths: Object.freeze(["~/.npmrc", "~/.netrc"]) }),
]);
/** Clone a policy object (or partial snapshot) with fresh arrays. */
export function clonePolicy(policy) {
    return {
        distro: typeof policy?.distro === "string" ? policy.distro : DEFAULT_POLICY.distro,
        sessionSandbox: policy?.sessionSandbox ?? DEFAULT_POLICY.sessionSandbox,
        agentBackend: policy?.agentBackend ?? DEFAULT_POLICY.agentBackend,
        execHostSandboxMode: policy?.execHostSandboxMode ?? DEFAULT_POLICY.execHostSandboxMode,
        writableRoots: Array.isArray(policy?.writableRoots) ? [...policy.writableRoots] : [],
        writableRootsByDistro: Object.fromEntries(Object.entries(policy?.writableRootsByDistro ?? {}).map(([name, values]) => [name, Array.isArray(values) ? [...values] : []])),
        denyReads: Array.isArray(policy?.denyReads) ? [...policy.denyReads] : [],
        allowDevices: Array.isArray(policy?.allowDevices)
            ? [...new Set(policy.allowDevices.filter((entry) => ALLOWED_DEVICE_NAMES.includes(entry)))]
            : [],
        socketIsolation: policy?.socketIsolation ?? DEFAULT_POLICY.socketIsolation,
        interopVisibility: policy?.interopVisibility ?? DEFAULT_POLICY.interopVisibility,
        networkIsolation: policy?.networkIsolation ?? DEFAULT_POLICY.networkIsolation,
    };
}
/** Derive the named security posture matching `policy`, or `"custom"`. */
export function derivePosture(policy) {
    for (const name of ["standard", "balanced", "strict"]) {
        const preset = SECURITY_POSTURES[name];
        if (policy.socketIsolation === preset.socketIsolation
            && policy.interopVisibility === preset.interopVisibility
            && policy.networkIsolation === preset.networkIsolation) {
            return name;
        }
    }
    return "custom";
}
/** Whether confined profiles shadow `/mnt` for an `interopVisibility` stance. */
export function effectiveMaskWindowsDrive(config) {
    return config.interopVisibility !== undefined && config.interopVisibility !== "visible";
}
/** Whether two per-distro override maps name the same distros and paths in order. */
export function sameWritableRootsByDistro(a, b) {
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length)
        return false;
    for (const key of aKeys) {
        if (!Object.hasOwn(b, key))
            return false;
        const aValues = a[key] ?? [];
        const bValues = b[key] ?? [];
        if (aValues.length !== bValues.length)
            return false;
        for (let i = 0; i < aValues.length; i += 1) {
            if (aValues[i] !== bValues[i])
                return false;
        }
    }
    return true;
}
/** Whether two `allowDevices` lists contain the same names in order. */
export function sameAllowDevices(a, b) {
    return a.length === b.length && a.every((entry, index) => entry === b[index]);
}
