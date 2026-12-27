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
import type { WslEnvironmentTransportOptions } from "./environment-wsl-core.js";
import { SOCKET_ISOLATION_VALUES, type SocketIsolation } from "./socket-isolation.js";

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
  /** Shadow `/mnt` inside `bwrap`. */
  maskWindowsDrive: boolean;
  /** WSL interop visibility stance; overrides `maskWindowsDrive` when set. */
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
  /** Optional host path override for `daemon.js`. */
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
export function defaultDaemonRuntime(versions: Readonly<Record<string, string | undefined>> = process.versions): "node" | "electron" {
  return typeof versions.electron === "string" && versions.electron.length > 0 ? "electron" : "node";
}

/** Schemastery field definitions shared by `environment-wsl` and `environment-wsl-config`. */
export const WSL_ENVIRONMENT_SHARED_SCHEMA = {
  wslPath: z.string().default("wsl.exe"),
  sandbox: z.boolean().default(true),
  sandboxMode: z.union(["workspace-write", "read-only", "danger-full-access"]).default("workspace-write"),
  sessionSandbox: z.union([z.boolean(), z.const("auto")]).default("auto"),
  maskWindowsDrive: z.boolean().default(false),
  interopVisibility: z.union(["visible", "masked", "disabled"]),
  socketIsolation: z.union([...SOCKET_ISOLATION_VALUES]).default("off"),
  denyReads: z.array(z.string()).default([]),
  networkIsolation: z.union(["inherit", "none"]).default("inherit"),
  writableRoots: z.array(z.string()).default([]),
  /**
   * Per-distro overrides of `writableRoots`: a distro named here binds exactly
   * that list instead, and an empty list binds nothing extra there. These rows
   * bind physical Linux paths, so entries are used verbatim.
   */
  writableRootsByDistro: z.dict(z.array(z.string())).default({}) as unknown as Schema<Record<string, string[]>>,
  readonlySubpaths: z.array(z.string()).default([]),
  autoInstallSystemLibs: z.boolean().default(false),
  daemonRuntime: z.union(["node", "electron"]).default(defaultDaemonRuntime()),
  electronPath: z.string().default(""),
  electronVersion: z.string().default(""),
  electronSha256: z.string().default(""),
  electronSource: z.string().default("https://github.com/electron/electron/releases/download"),
  nodePath: z.string().default("node"),
  bootstrapNode: z.boolean().default(true),
  nodeSource: z.string().default("https://nodejs.org/dist"),
  daemonPath: z.string().default(""),
  ripgrepPath: z.string().default(""),
  bootstrapRipgrep: z.boolean().default(true),
  ripgrepSource: z.string().default("https://registry.npmjs.org"),
  killGraceMs: z.natural().min(1).default(2000),
};

/** Normalize shared configuration into transport options excluding `distro`, `cwd`, and `workspaceRoot`. */
export function buildWslEnvironmentTransportOptions(
  config: WslEnvironmentSharedConfig,
): Omit<WslEnvironmentTransportOptions, "distro"> {
  return {
    wslPath: config.wslPath,
    sandbox: config.sandbox,
    sandboxMode: config.sandboxMode,
    sessionSandbox: config.sessionSandbox,
    maskWindowsDrive: config.maskWindowsDrive,
    interopVisibility: config.interopVisibility,
    socketIsolation: config.socketIsolation,
    denyReads: config.denyReads,
    networkIsolation: config.networkIsolation,
    writableRoots: config.writableRoots,
    writableRootsByDistro: config.writableRootsByDistro,
    readonlySubpaths: config.readonlySubpaths,
    autoInstallSystemLibs: config.autoInstallSystemLibs === true,
    daemonRuntime: config.daemonRuntime,
    electronPath: config.electronPath.trim() || undefined,
    electronVersion: config.electronVersion.trim() || undefined,
    electronSha256: config.electronSha256.trim() || undefined,
    electronSource: config.electronSource,
    nodePath: config.nodePath,
    bootstrapNode: config.bootstrapNode,
    nodeSource: config.nodeSource,
    daemonPath: config.daemonPath.trim() || undefined,
    ripgrepPath: config.ripgrepPath.trim() || undefined,
    bootstrapRipgrep: config.bootstrapRipgrep,
    ripgrepSource: config.ripgrepSource,
    killGraceMs: config.killGraceMs,
  };
}
