/**
 * Pure classification policy for session and workspace modes.
 *
 * A session is classified from the directory it runs in and the preset it
 * currently carries. A workspace is classified from all of its directories.
 * The result names the mode an operator sees and, when the session can be
 * repaired, the mode it should be moved to. Nothing here reads settings,
 * writes a session, or changes a preset: later Host rows and routes consume
 * these decisions.
 *
 * This is a TypeScript source built to `lib/session-mode-policy.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 */

import type { WorkspaceMigrationEntryState } from "./workspace-migration-state.js";
import { isWslUnc } from "./paths.js";
import { isNonWorkspacePreset, isWindowsAccessWorkspace } from "./preset-choice.js";

export const WSL_EXEC_HOST_PRESET = "wsl-exec-host";

export type WorkspaceMode = "wsl-b" | "wsl-a" | "windows" | "mixed" | "unknown";
export type SessionMode =
  | "wsl-b" | "wsl-a" | "legacy-wsl-a" | "legacy-wsl-b" | "invalid"
  | "windows-access" | "wsl-on-windows" | "windows" | "other" | "unknown";
export type RepairTarget = "wsl-a" | "wsl-b" | "host";
export type WorkspaceTag = "multi-directory" | "windows-access" | "wsl-on-windows" | "bundle-unavailable";
export type MigrationState = WorkspaceMigrationEntryState | "not-needed" | "no-record" | "not-applicable";

export interface ModeAccessPolicy {
  readonly windowsWorkspaces: readonly string[];
  readonly wslWindowsWorkspaces: readonly string[];
  readonly wslPresetId: string;
  readonly wslExecHostPresetId: string;
  readonly hostPresetId?: string;
  readonly hostPresetIds?: readonly string[];
}

export interface SessionModeDecision {
  readonly type: SessionMode;
  readonly repairNeeded: boolean;
  readonly repairTarget?: RepairTarget;
}

export interface WorkspaceModeDecision {
  readonly mode: WorkspaceMode;
  readonly tags: readonly WorkspaceTag[];
}

type CwdKind = "wsl-unc" | "wsl-unc-windows-access" | "wsl-b" | "windows" | "windows-wsl-approved" | "unknown";
type CurrentMode = "wsl-a" | "wsl-b" | "host" | "other" | "unknown";

const B_PLACEHOLDER_RE = /(?:^|\\)data\\client-ui-exec-host\\workspaces\\[0-9a-f]{16}\\[^\\]+/iu;

function comparablePath(value: string): string {
  return value.trim().replace(/\//g, "\\").replace(/\\+$/u, "").toLowerCase();
}

export function isBPlaceholderPath(cwd: unknown): boolean {
  return typeof cwd === "string" && B_PLACEHOLDER_RE.test(comparablePath(cwd));
}

function isWindowsNativePath(cwd: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(cwd) || /^\\\\[^\\]+\\[^\\]+/u.test(cwd);
}

function cwdKind(cwd: string | undefined, access: ModeAccessPolicy): CwdKind {
  if (typeof cwd !== "string" || cwd.trim() === "") return "unknown";
  if (isBPlaceholderPath(cwd)) return "wsl-b";
  if (isWslUnc(cwd)) {
    return isWindowsAccessWorkspace(cwd, access.windowsWorkspaces) ? "wsl-unc-windows-access" : "wsl-unc";
  }
  if (isWindowsNativePath(cwd)) {
    return isWindowsAccessWorkspace(cwd, access.wslWindowsWorkspaces) ? "windows-wsl-approved" : "windows";
  }
  return "unknown";
}

function modeOfPreset(preset: string | undefined, access: ModeAccessPolicy): CurrentMode {
  if (preset === undefined || preset === "") return "unknown";
  if (preset === access.wslPresetId) return "wsl-a";
  if (preset === access.wslExecHostPresetId) return "wsl-b";
  if (isNonWorkspacePreset(preset)) return "other";
  if (access.hostPresetId !== undefined && preset === access.hostPresetId) return "host";
  if (access.hostPresetIds?.includes(preset)) return "host";
  if (access.hostPresetIds === undefined && access.hostPresetId === "ptc" && (preset === "standard" || preset === "cordis")) {
    return "host";
  }
  return "other";
}

function repair(type: SessionMode, target: RepairTarget): SessionModeDecision {
  return { type, repairNeeded: true, repairTarget: target };
}

function ok(type: SessionMode): SessionModeDecision {
  return { type, repairNeeded: false };
}

export function classifySessionMode(input: {
  cwd: string | undefined;
  currentPreset: string | undefined;
  access: ModeAccessPolicy;
}): SessionModeDecision {
  const kind = cwdKind(input.cwd, input.access);
  const current = modeOfPreset(input.currentPreset, input.access);
  if (current === "other") return ok("other");
  if (current === "unknown" || kind === "unknown") return ok("unknown");
  if (kind === "wsl-b") {
    if (current === "wsl-b") return ok("wsl-b");
    if (current === "host") return repair("legacy-wsl-b", "wsl-b");
    return repair("invalid", "wsl-b");
  }
  if (kind === "wsl-unc") {
    if (current === "wsl-a") return ok("wsl-a");
    if (current === "host") return repair("legacy-wsl-a", "wsl-a");
    return repair("invalid", "wsl-a");
  }
  if (kind === "wsl-unc-windows-access") {
    if (current === "host") return ok("windows-access");
    if (current === "wsl-a") return ok("wsl-a");
    return repair("invalid", "host");
  }
  if (kind === "windows") {
    if (current === "host") return ok("windows");
    return repair("invalid", "host");
  }
  if (current === "host") return ok("windows");
  if (current === "wsl-a") return ok("wsl-on-windows");
  return repair("invalid", "wsl-a");
}

export function classifyWorkspaceMode(
  paths: readonly string[],
  access: ModeAccessPolicy,
  officialBundleAvailable: boolean,
): WorkspaceModeDecision {
  const [main] = paths;
  if (main === undefined) return { mode: "unknown", tags: [] };
  const kinds = paths.map((path): "wsl-b" | "wsl-a" | "windows" | "unknown" => {
    if (isBPlaceholderPath(path)) return "wsl-b";
    if (isWslUnc(path)) return "wsl-a";
    if (isWindowsNativePath(path)) return "windows";
    return "unknown";
  });
  const unique = new Set(kinds);
  const [firstKind] = kinds;
  const mode: WorkspaceMode = unique.size === 1 && firstKind !== undefined ? firstKind : "mixed";
  const tags: WorkspaceTag[] = [];
  if (paths.length > 1) tags.push("multi-directory");
  if (isWindowsAccessWorkspace(main, access.windowsWorkspaces)) tags.push("windows-access");
  if (isWindowsAccessWorkspace(main, access.wslWindowsWorkspaces)) tags.push("wsl-on-windows");
  if (mode === "wsl-b" && !officialBundleAvailable) tags.push("bundle-unavailable");
  return { mode, tags };
}

export function workspaceMigrationState(mode: WorkspaceMode, entryState: WorkspaceMigrationEntryState | undefined): MigrationState {
  if (entryState !== undefined) return entryState;
  if (mode === "windows") return "not-applicable";
  if (mode === "wsl-b") return "not-needed";
  return "no-record";
}

export function isModeMismatch(sessionType: SessionMode, workspaceMode: WorkspaceMode): boolean {
  return (sessionType === "wsl-a" && workspaceMode === "wsl-b")
    || (sessionType === "wsl-b" && workspaceMode === "wsl-a");
}

export function targetPresetId(target: RepairTarget, access: ModeAccessPolicy): string | undefined {
  if (target === "wsl-a") return access.wslPresetId;
  if (target === "wsl-b") return access.wslExecHostPresetId;
  return access.hostPresetId;
}
