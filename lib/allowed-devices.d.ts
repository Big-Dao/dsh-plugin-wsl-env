/**
 * Optional device-node passthrough for confined WSL profiles.
 *
 * `allowDevices: ["kvm"]` is a deliberately narrow, default-off opt-in: the
 * configured name is validated against the fixed allowlist in `lib/bwrap.js`,
 * then verified inside the distro before any `--dev-bind` reaches `bwrap`.
 * Only a path that exists, is not a symlink and is a character device is
 * granted. A machine without `/dev/kvm` (or whose node is a symlink or some
 * other file type) is never allowed to fail the daemon or a command: the
 * device is skipped, a diagnostic names the reason, and the profile keeps its
 * normal boundary. That makes the feature safe to enable on heterogeneous
 * distros and preserves the fail-closed device policy.
 *
 * Layer B has two `bwrap` layers: the plugin's outer daemon profile (this
 * feature's `environment-wsl-config` row) and the upstream per-session inner
 * profile, whose `--dev /dev` is hard-coded. Therefore in Layer B an opt-in
 * device is visible only to `danger-full-access` sessions (which skip the
 * inner profile); `workspace-write` / `read-only` sessions stay masked. In
 * Layer A the plugin's own `wsl-shell` / `sandbox-provider` profiles can
 * expose the device to `workspace-write` commands as well. Never patch the
 * upstream inner `bwrap` invocation through the scope shim to bypass that.
 *
 * This is a TypeScript source built to `lib/allowed-devices.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/allowed-devices
 */
import { type AllowedDeviceName } from "./bwrap.js";
/** Why one requested device node was not granted. */
export type AllowedDeviceSkipReason = "missing" | "symlink" | "not-character-device" | "probe-failed";
/** One skipped device path, kept for the diagnostic message. */
export interface SkippedAllowedDevice {
    /** The allowlisted name the operator asked for. */
    readonly device: AllowedDeviceName;
    /** The mapped path that failed verification. */
    readonly path: string;
    /** Why it was skipped. */
    readonly reason: AllowedDeviceSkipReason;
    /** Raw probe detail when the probe itself failed. */
    readonly detail?: string;
}
/** Result of resolving the configured allowlist against one distro. */
export interface AllowedDevicesResolution {
    /** Devices safe to pass to `--dev-bind` (every configured device verified). */
    readonly granted: readonly AllowedDeviceName[];
    /** Devices/paths that could not be verified; never mounted. */
    readonly skipped: readonly SkippedAllowedDevice[];
}
/**
 * Validate raw `allowDevices` configuration. Unknown names, non-strings or a
 * non-array are refused loudly; duplicates are folded in first-seen order.
 *
 * @param entries - raw configured names.
 * @returns validated, deduplicated allowlist names.
 */
export declare function validateAllowDevicesConfig(entries: unknown): AllowedDeviceName[];
/**
 * The argv of the in-distro device check, exported for tests and diagnostics.
 *
 * @param wslPath - the `wsl.exe` path (or a test fake).
 * @param distro - the distro to probe.
 * @param devices - validated allowlist names.
 * @returns host argv running the check script with the mapped paths.
 */
export declare function allowDevicesCheckArgv(wslPath: string, distro: string, devices: readonly AllowedDeviceName[]): string[];
/**
 * How long verified device-node facts stay fresh. Keeps Layer A bursts from
 * spawning a `wsl.exe` probe on every command while still noticing a node that
 * appears or disappears later; a failed probe is never cached.
 */
export declare const ALLOWED_DEVICES_TTL_MS = 60000;
/** Test hook: forget the remembered device-node facts. */
export declare function resetAllowedDevicesCache(): void;
/**
 * Parse the probe's `<path>|<state>` lines into per-path states.
 *
 * @param output - stdout from the check script.
 * @returns map from probed path to state.
 */
export declare function parseAllowedDeviceStates(output: string): Map<string, string>;
/**
 * Verify configured allowlisted devices inside one distro. Never throws for a
 * missing/invalid device or a failed probe: it returns the devices that passed
 * and calls `onDiagnostic` for every path it skipped, so the caller can keep
 * starting the daemon/command with the device simply absent.
 *
 * @param options - configured names, distro, runner seam, cancellation and diagnostic sink.
 * @returns granted names (safe to pass to bwrap) and skipped paths.
 */
export declare function resolveAllowedDevices(options: {
    /** Raw or validated configured names; validated here. */
    devices?: readonly string[] | undefined;
    wslPath: string;
    distro: string;
    /** Runner seam; defaults to `runCapture`. */
    run?: (argv: string[]) => Promise<string>;
    signal?: AbortSignal | undefined;
    /** Receives one human-readable line per skipped device/path. */
    onDiagnostic?: (message: string) => void;
}): Promise<AllowedDevicesResolution>;
