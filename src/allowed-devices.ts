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

import { ALLOWED_DEVICE_NAMES, ALLOWED_DEVICE_PATHS, allowDevicePaths, type AllowedDeviceName } from "./bwrap.js";
import { raceProbeAbort, runCapture } from "./wsl.js";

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
export function validateAllowDevicesConfig(entries: unknown): AllowedDeviceName[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) {
    throw new Error(`Invalid allowDevices: expected an array of allowlisted device names (${ALLOWED_DEVICE_NAMES.join(", ")}); got ${JSON.stringify(entries)}`);
  }
  const result: AllowedDeviceName[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || !(ALLOWED_DEVICE_NAMES as readonly string[]).includes(entry)) {
      throw new Error(`Invalid allowDevices entry ${JSON.stringify(entry)}: expected one of ${ALLOWED_DEVICE_NAMES.join(", ")}`);
    }
    if (!result.includes(entry as AllowedDeviceName)) result.push(entry as AllowedDeviceName);
  }
  return result;
}

/**
 * Shell script run inside the distro: print `<path>|<state>` for every mapped
 * device path, without following a symlink. Kept as a single script and the
 * paths as positional arguments so nothing is interpolated into shell text.
 */
const ALLOW_DEVICES_CHECK_SCRIPT = [
  'for p in "$@"; do',
  '  if [ -L "$p" ]; then printf \'%s|symlink\\n\' "$p"',
  '  elif [ -c "$p" ]; then printf \'%s|character-device\\n\' "$p"',
  '  elif [ -e "$p" ]; then printf \'%s|not-character-device\\n\' "$p"',
  '  else printf \'%s|missing\\n\' "$p"; fi',
  'done',
].join("\n");

/**
 * The argv of the in-distro device check, exported for tests and diagnostics.
 *
 * @param wslPath - the `wsl.exe` path (or a test fake).
 * @param distro - the distro to probe.
 * @param devices - validated allowlist names.
 * @returns host argv running the check script with the mapped paths.
 */
export function allowDevicesCheckArgv(wslPath: string, distro: string, devices: readonly AllowedDeviceName[]): string[] {
  return [wslPath, ...(distro.length > 0 ? ["-d", distro] : []), "--exec", "sh", "-c", ALLOW_DEVICES_CHECK_SCRIPT, "wsl-allow-devices", ...allowDevicePaths(devices)];
}

/**
 * How long verified device-node facts stay fresh. Keeps Layer A bursts from
 * spawning a `wsl.exe` probe on every command while still noticing a node that
 * appears or disappears later; a failed probe is never cached.
 */
export const ALLOWED_DEVICES_TTL_MS = 60_000;

/** Successful probe results, keyed by `(wslPath, distro, devices)`. */
const statesCache = new Map<string, { at: number; pending: Promise<Map<string, string>> }>();

/** Test hook: forget the remembered device-node facts. */
export function resetAllowedDevicesCache(): void {
  statesCache.clear();
}

/**
 * Parse the probe's `<path>|<state>` lines into per-path states.
 *
 * @param output - stdout from the check script.
 * @returns map from probed path to state.
 */
export function parseAllowedDeviceStates(output: string): Map<string, string> {
  const states = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const separator = line.lastIndexOf("|");
    if (separator <= 0) continue;
    states.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return states;
}

/**
 * Verify configured allowlisted devices inside one distro. Never throws for a
 * missing/invalid device or a failed probe: it returns the devices that passed
 * and calls `onDiagnostic` for every path it skipped, so the caller can keep
 * starting the daemon/command with the device simply absent.
 *
 * @param options - configured names, distro, runner seam, cancellation and diagnostic sink.
 * @returns granted names (safe to pass to bwrap) and skipped paths.
 */
export async function resolveAllowedDevices(options: {
  /** Raw or validated configured names; validated here. */
  devices?: readonly string[] | undefined;
  wslPath: string;
  distro: string;
  /** Runner seam; defaults to `runCapture`. */
  run?: (argv: string[]) => Promise<string>;
  signal?: AbortSignal | undefined;
  /** Receives one human-readable line per skipped device/path. */
  onDiagnostic?: (message: string) => void;
}): Promise<AllowedDevicesResolution> {
  options.signal?.throwIfAborted();
  const devices = validateAllowDevicesConfig(options.devices);
  if (devices.length === 0) return { granted: [], skipped: [] };
  const report = (message: string): void => {
    if (options.onDiagnostic === undefined) return;
    try {
      options.onDiagnostic(message);
    } catch {
      // A diagnostic sink (logger, UI callback) must never take down the
      // daemon or a command: a failed log line is dropped, not fatal.
    }
  };
  const run = options.run ?? ((argv: string[]) => runCapture(argv));
  const argv = allowDevicesCheckArgv(options.wslPath, options.distro, devices);
  const key = `${options.wslPath}\u0000${options.distro}\u0000${devices.join("\u0000")}`;
  const now = Date.now();
  const cached = statesCache.get(key);
  let fromCache = false;
  let entry: { at: number; pending: Promise<Map<string, string>> };
  if (cached === undefined || now - cached.at >= ALLOWED_DEVICES_TTL_MS) {
    const pending = run(argv).then((output) => parseAllowedDeviceStates(output));
    entry = { at: now, pending };
    statesCache.set(key, entry);
    pending.catch(() => {
      if (statesCache.get(key) === entry) statesCache.delete(key);
    });
  } else {
    fromCache = true;
    entry = cached;
  }
  let states: Map<string, string>;
  try {
    states = await raceProbeAbort(entry.pending, options.signal);
    options.signal?.throwIfAborted();
  } catch (error) {
    // Cancellation is not a probe verdict: propagate it instead of turning
    // it into a skipped-device diagnostic and letting the caller continue.
    if (options.signal?.aborted === true) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    const skipped: SkippedAllowedDevice[] = [];
    for (const device of devices) {
      for (const path of ALLOWED_DEVICE_PATHS[device]) {
        skipped.push({ device, path, reason: "probe-failed", detail });
        report(
          `dsh-plugin-wsl-env: allowDevices entry "${device}" skipped: could not verify ${path} in distro "${options.distro}" (${detail.slice(0, 200)}); the profile continues without it`,
        );
      }
    }
    return { granted: [], skipped };
  }
  const granted: AllowedDeviceName[] = [];
  const skipped: SkippedAllowedDevice[] = [];
  for (const device of devices) {
    const paths = ALLOWED_DEVICE_PATHS[device];
    const bad = paths
      .map((path) => ({ path, state: states.get(path) ?? "missing" }))
      .filter((entry) => entry.state !== "character-device");
    if (bad.length === 0) {
      granted.push(device);
      continue;
    }
    for (const { path, state } of bad) {
      const reason: AllowedDeviceSkipReason = state === "missing" || state === "symlink" || state === "not-character-device" ? state : "not-character-device";
      skipped.push({ device, path, reason });
      if (!fromCache) {
        const why = reason === "missing"
          ? "is missing"
          : reason === "symlink"
            ? "is a symlink (only a physical character device is allowed)"
            : "is not a character device";
        report(
          `dsh-plugin-wsl-env: allowDevices entry "${device}" skipped: ${path} ${why} in distro "${options.distro}"; the profile continues without it`,
        );
      }
    }
  }
  return { granted, skipped };
}
