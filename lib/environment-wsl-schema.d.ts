/**
 * Shared configuration interface, Schemastery field definitions, default daemon
 * runtime helper, and transport option builder for `environment-wsl` and
 * `environment-wsl-config`.
 *
 * This is a TypeScript source built to `lib/environment-wsl-schema.js`; edit
 * THIS file and run `pnpm run build` — the artifact under `lib/` is generated,
 * and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl-schema
 */
import z from "@deepseek-ai/schemastery";
import type Schema from "@deepseek-ai/schemastery";
import { type AllowedDeviceName } from "./bwrap.js";
import type { WslEnvironmentTransportOptions } from "./environment-wsl-core.js";
import { type SocketIsolation } from "./socket-isolation.js";
/** Configuration fields shared by single-distro and auto-discovery WSL execution hosts. */
export interface WslEnvironmentSharedConfig {
    /** Path to `wsl.exe` (or `.mjs` test fake). */
    wslPath: string;
    /** Wrap daemon spawns inside distro `bwrap`; fail closed when true. */
    sandbox: boolean;
    /** Sandbox mode for `bwrap`. */
    sandboxMode: "workspace-write" | "read-only" | "danger-full-access";
    /** Transient systemd user scope stance (`"auto"`, `true`, or `false`). */
    sessionSandbox: boolean | "auto";
    /** WSL interop visibility stance; `visible` or unset leaves `/mnt` untouched. */
    interopVisibility?: "visible" | "masked" | "disabled";
    /** Socket masking stance inside `bwrap`. */
    socketIsolation: SocketIsolation;
    /** Distro paths hidden inside confined sessions. */
    denyReads: string[];
    /** Network namespace stance (`"inherit"` or `"none"`). */
    networkIsolation: "inherit" | "none";
    /** Extra physical Linux directories granted read-write under `workspace-write`. */
    writableRoots: string[];
    /** Per-distro overrides of {@link writableRoots}; see the schema comment. */
    writableRootsByDistro?: Record<string, string[]>;
    /** Physical Linux subpaths re-bound read-only under `workspace-write`. */
    readonlySubpaths: string[];
    /** Official remote-workspace placeholder store used to auto-bind registered non-`$HOME` workspaces (#189). */
    remoteWorkspaceStore: string;
    /**
     * Physical device nodes passed through to the confined daemon profile, from
     * the fixed allowlist (`"kvm"` only for now). Default empty: no device is
     * visible. Verified inside the distro before binding; a missing or invalid
     * node is skipped with a diagnostic instead of failing the daemon.
     */
    allowDevices: AllowedDeviceName[];
    /** Allow root package-manager installation of missing Electron system libraries; off by default. */
    autoInstallSystemLibs?: boolean;
    /** Daemon runtime: official Node or Electron's matching Node mode. */
    daemonRuntime: "node" | "electron";
    /** Preinstalled Electron binary path inside distro; empty downloads pinned release. */
    electronPath: string;
    /** Electron release to use; empty follows the Host Electron version. */
    electronVersion: string;
    /** Explicit archive SHA-256 for a non-pinned release. */
    electronSha256: string;
    /** Release download base; default GitHub Electron releases. */
    electronSource: string;
    /** Node binary name/path inside distro. */
    nodePath: string;
    /** Install the pinned managed Node when the distro Node is missing/unsupported. */
    bootstrapNode: boolean;
    /** HTTPS distribution base for the managed Node. */
    nodeSource: string;
    /** Optional host path override for `daemon.js`; it must carry a protocol banner with a positive major. */
    daemonPath: string;
    /** Optional in-distro ripgrep binary path or command name; empty auto-probes `rg`. */
    ripgrepPath: string;
    /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
    bootstrapRipgrep: boolean;
    /** npm registry base for the pinned ripgrep package; default `https://registry.npmjs.org`. */
    ripgrepSource: string;
    /** Additional termination grace (ms) added to caller `killGraceMs` before SIGKILL. */
    killGraceMs: number;
}
/** Default daemon runtime: Electron on Electron Desktop hosts (matching `node:v8` frames), Node otherwise. */
export declare function defaultDaemonRuntime(versions?: Readonly<Record<string, string | undefined>>): "node" | "electron";
/** Schemastery field definitions shared by `environment-wsl` and `environment-wsl-config`. */
export declare const WSL_ENVIRONMENT_SHARED_SCHEMA: {
    wslPath: z<string, string, "defined">;
    sandbox: z<boolean, boolean, "defined">;
    sandboxMode: z<"workspace-write" | "read-only" | "danger-full-access", "workspace-write" | "read-only" | "danger-full-access", "defined">;
    sessionSandbox: z<boolean | "auto", boolean | "auto", "defined">;
    interopVisibility: z<"masked" | "visible" | "disabled", "masked" | "visible" | "disabled", "plain">;
    socketIsolation: z<"off" | "session-bus" | "strict", "off" | "session-bus" | "strict", "defined">;
    denyReads: z<string[], string[], "defined">;
    networkIsolation: z<"inherit" | "none", "inherit" | "none", "defined">;
    writableRoots: z<string[], string[], "defined">;
    /**
     * Per-distro overrides of `writableRoots`: a distro named here binds exactly
     * that list instead, and an empty list binds nothing extra there. These rows
     * bind physical Linux paths, so entries are used verbatim.
     */
    writableRootsByDistro: Schema<Record<string, string[]>>;
    readonlySubpaths: z<string[], string[], "defined">;
    /** Official remote-workspace placeholder store; empty uses the default store (#189). */
    remoteWorkspaceStore: z<string, string, "defined">;
    /**
     * Device passthrough allowlist: `"kvm"` passes the distro's physical
     * `/dev/kvm` character device into the confined daemon profile (`--dev-bind`
     * after `--dev /dev`). Default empty. The node is verified in the distro
     * first; a missing, symlinked or non-character path is skipped with a
     * diagnostic rather than failing the daemon. In Layer B the upstream inner
     * `bwrap` still hides the device from `workspace-write` / `read-only`
     * sessions, so this only reaches `danger-full-access` sessions; opening a
     * device node increases the kernel attack surface of a confined process.
     */
    allowDevices: z<"kvm"[], "kvm"[], "defined">;
    autoInstallSystemLibs: z<boolean, boolean, "defined">;
    daemonRuntime: z<"node" | "electron", "node" | "electron", "defined">;
    electronPath: z<string, string, "defined">;
    electronVersion: z<string, string, "defined">;
    electronSha256: z<string, string, "defined">;
    electronSource: z<string, string, "defined">;
    nodePath: z<string, string, "defined">;
    bootstrapNode: z<boolean, boolean, "defined">;
    nodeSource: z<string, string, "defined">;
    daemonPath: z<string, string, "defined">;
    ripgrepPath: z<string, string, "defined">;
    bootstrapRipgrep: z<boolean, boolean, "defined">;
    ripgrepSource: z<string, string, "defined">;
    killGraceMs: z<number, number, "defined">;
};
/** Normalize shared configuration into transport options excluding `distro`, `cwd`, and `workspaceRoot`. */
export declare function buildWslEnvironmentTransportOptions(config: WslEnvironmentSharedConfig): Omit<WslEnvironmentTransportOptions, "distro">;
