/**
 * Host row for the read-only session/workspace mode snapshot.
 *
 * The snapshot classifies every visible workspace and session from the
 * existing Host services and the pure policy module; it never converts a
 * session, writes a header, or repairs anything. The repair seam and route are
 * added by the next task.
 *
 * This is a TypeScript source built to `lib/session-modes.js`; edit THIS file
 * and run `pnpm run build`.
 *
 * @module dsh-plugin-wsl-env/session-modes
 */
import { createHash } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import {
  WSL_EXEC_HOST_PRESET,
  classifySessionMode,
  classifyWorkspaceMode,
  isBPlaceholderPath,
  isModeMismatch,
  targetPresetId,
  workspaceMigrationState,
  type ModeAccessPolicy,
  type RepairTarget,
  type SessionMode,
  type WorkspaceMode,
  type WorkspaceTag,
} from "./session-mode-policy.js";
import {
  readSessionModeConversions,
  sessionModeConversionPath,
  type SessionModeConversionEntry,
} from "./session-modes-state.js";
import { mountTakeover } from "./service-takeover.js";
import type { WorkspaceMigrationEntryState } from "./workspace-migration-state.js";

export const name = "session-modes";
export const inject = [
  "workspaceRegistry",
  "workspaceMigration",
  "sessionController",
  "agentPresets",
  "sessionQuery",
  "agents",
];
export const Config = z.object({ repairLegacySessions: z.boolean().default(true) });

export interface SessionModesConfig {
  readonly repairLegacySessions: boolean;
}

export interface SessionModesSnapshot {
  readonly version: number;
  readonly revision: string;
  readonly generatedAt: string;
  readonly officialBundleAvailable: boolean;
  readonly autoRepair: boolean;
  readonly policyAvailable: boolean;
  readonly workspaces: readonly SessionModesWorkspace[];
  readonly sessions: readonly SessionModesSession[];
}

export interface SessionModesWorkspace {
  readonly workspaceId: string;
  readonly title: string;
  readonly mode: WorkspaceMode;
  readonly tags: readonly WorkspaceTag[];
  readonly migration: { readonly state: string; readonly reason?: string };
  readonly sessionCount: number;
}

export interface SessionModesSession {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly workspaceMode?: WorkspaceMode;
  readonly workspaceMigration?: { readonly state: string; readonly reason?: string };
  readonly type: SessionMode;
  readonly preset?: string;
  readonly mismatch: boolean;
  readonly repair: {
    readonly needed: boolean;
    readonly target?: RepairTarget;
    readonly targetAvailable: boolean;
    readonly state: "none" | "pending" | "running" | "converted" | "failed";
    readonly from?: string;
    readonly at?: string;
    readonly reason?: string;
  };
}

export interface SessionModesServiceOptions {
  readonly auditPath?: string;
  readonly now?: () => Date;
  readonly availabilityTtlMs?: number;
}

interface SessionSummaryView {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly projections?: { readonly values?: { readonly agentPreset?: unknown } };
}

interface SessionHeaderView {
  readonly id: string;
  readonly cwd?: string;
  readonly agentPreset?: string;
}

interface SessionRecordView {
  readonly header: SessionHeaderView;
}

interface WorkspaceView {
  readonly id: string;
  readonly title: string;
  readonly defaultEnvironmentId: string;
  readonly sessionIds: readonly string[];
}

interface WorkspaceRegistryView {
  list(): readonly WorkspaceView[];
  environments: { get(id: string): { readonly resources: readonly { readonly path: string }[] } | undefined };
}

interface SessionControllerView {
  list(request: Record<string, never>, signal: AbortSignal): Promise<{ readonly items: readonly SessionSummaryView[] }>;
}

interface SessionQueryView {
  listSessions(signal?: AbortSignal): Promise<readonly SessionRecordView[]>;
}

interface AgentPresetServiceView {
  readonly defaultId?: string;
  resolve?(id?: string): Promise<{ readonly id: string; readonly broken?: unknown }>;
}

interface AccessPolicyView {
  windowsWorkspaces(): readonly string[];
  wslWindowsWorkspaces(): readonly string[];
  wslPresetId(): string;
  hostPresetId(): string | undefined;
}

interface WorkspaceMigrationView {
  status(): {
    readonly officialBundleAvailable?: boolean;
    readonly journal?: { readonly entries?: Readonly<Record<string, { readonly state?: string; readonly reason?: string }>> } | null;
  };
}

interface RemoteAccessView {
  allows?(resource: { readonly kind: "workspace"; readonly id: string }): boolean;
}

export class SessionModesService {
  private readonly auditPath: string;
  private readonly now: () => Date;
  private readonly availabilityTtlMs: number;
  private availableTargets = new Set<RepairTarget>();
  private availabilityAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly ctx: Context,
    private readonly config: SessionModesConfig,
    options: SessionModesServiceOptions = {},
  ) {
    this.auditPath = options.auditPath ?? sessionModeConversionPath();
    this.now = options.now ?? (() => new Date());
    this.availabilityTtlMs = options.availabilityTtlMs ?? 1_000;
  }

  private service<T>(name: string): T | undefined {
    try {
      return this.ctx.get(name) as T | undefined;
    } catch {
      return undefined;
    }
  }

  private access(): { access: ModeAccessPolicy; policyAvailable: boolean } {
    const policy = this.service<AccessPolicyView>("wslAccessPolicy");
    const defaultId = this.service<AgentPresetServiceView>("agentPresets")?.defaultId;
    const wslPresetId = policy?.wslPresetId() ?? "wsl";
    const fallbackHost = typeof defaultId === "string"
      && defaultId !== wslPresetId
      && defaultId !== WSL_EXEC_HOST_PRESET
      ? defaultId
      : "standard";
    return {
      policyAvailable: policy !== undefined,
      access: {
        windowsWorkspaces: policy?.windowsWorkspaces() ?? [],
        wslWindowsWorkspaces: policy?.wslWindowsWorkspaces() ?? [],
        wslPresetId,
        wslExecHostPresetId: WSL_EXEC_HOST_PRESET,
        hostPresetId: policy?.hostPresetId() ?? fallbackHost,
      },
    };
  }

  private bundleAvailable(): boolean {
    try {
      return this.service<WorkspaceMigrationView>("workspaceMigration")?.status().officialBundleAvailable === true;
    } catch {
      return false;
    }
  }

  private async refreshAvailability(): Promise<void> {
    const nowMs = this.now().getTime();
    if (nowMs - this.availabilityAt < this.availabilityTtlMs) return;
    const { access } = this.access();
    const presets = this.service<AgentPresetServiceView>("agentPresets");
    const next = new Set<RepairTarget>();
    if (presets?.resolve !== undefined) {
      const targets: Array<[RepairTarget, string | undefined]> = [
        ["wsl-a", access.wslPresetId],
        ["wsl-b", access.wslExecHostPresetId],
        ["host", access.hostPresetId],
      ];
      for (const [target, id] of targets) {
        if (id === undefined) continue;
        try {
          const resolved = await presets.resolve(id);
          if (resolved?.broken === undefined) next.add(target);
        } catch {
          // an absent preset is not a target
        }
      }
    }
    this.availableTargets = next;
    this.availabilityAt = nowMs;
  }

  private targetAvailable(target: RepairTarget, officialBundleAvailable: boolean): boolean {
    if (target === "wsl-b" && !officialBundleAvailable) return false;
    return this.availableTargets.has(target);
  }

  async snapshot(): Promise<SessionModesSnapshot> {
    const { access, policyAvailable } = this.access();
    const officialBundleAvailable = this.bundleAvailable();
    await this.refreshAvailability();

    const registry = this.service<WorkspaceRegistryView>("workspaceRegistry");
    const migrationStatus = this.service<WorkspaceMigrationView>("workspaceMigration")?.status() ?? {};
    const remoteAccess = this.service<RemoteAccessView>("remoteAccess");
    const journalEntries = migrationStatus.journal?.entries ?? {};
    const accessible = (id: string): boolean => {
      try {
        return remoteAccess?.allows?.({ kind: "workspace", id }) ?? true;
      } catch {
        return true;
      }
    };
    const workspaces: SessionModesWorkspace[] = [];
    const workspaceModes = new Map<string, WorkspaceMode>();
    const workspaceMigrations = new Map<string, { state: string; reason?: string }>();
    const workspaceBySession = new Map<string, string>();
    for (const workspace of registry?.list() ?? []) {
      if (!accessible(workspace.id)) continue;
      const environment = registry?.environments.get(workspace.defaultEnvironmentId);
      const paths = (environment?.resources ?? []).map((resource) => resource.path);
      const decision = classifyWorkspaceMode(paths, access, officialBundleAvailable);
      const entry = journalEntries[workspace.id];
      const state = workspaceMigrationState(
        decision.mode,
        entry?.state as WorkspaceMigrationEntryState | undefined,
      );
      const migration = { state, ...(entry?.reason === undefined ? {} : { reason: entry.reason }) };
      workspaces.push({
        workspaceId: workspace.id,
        title: workspace.title,
        mode: decision.mode,
        tags: decision.tags,
        migration,
        sessionCount: workspace.sessionIds.length,
      });
      workspaceModes.set(workspace.id, decision.mode);
      workspaceMigrations.set(workspace.id, migration);
      for (const sessionId of workspace.sessionIds) workspaceBySession.set(sessionId, workspace.id);
    }

    const signal = new AbortController().signal;
    const controller = this.service<SessionControllerView>("sessionController");
    const query = this.service<SessionQueryView>("sessionQuery");
    const [list, records] = await Promise.all([
      controller?.list({}, signal) ?? Promise.resolve({ items: [] }),
      query?.listSessions(signal) ?? Promise.resolve([]),
    ]);
    const headers = new Map(records.map((record) => [record.header.id, record.header]));
    const conversions = readSessionModeConversions(this.auditPath)?.entries ?? {};
    const defaultId = this.service<AgentPresetServiceView>("agentPresets")?.defaultId;

    const sessions: SessionModesSession[] = list.items.map((item) => {
      const header = headers.get(item.sessionId);
      const cwd = item.cwd ?? header?.cwd;
      const projected = item.projections?.values?.agentPreset;
      const preset = typeof projected === "string"
        ? projected
        : projected === null ? defaultId : header?.agentPreset ?? defaultId;
      let decision = classifySessionMode({ cwd, currentPreset: preset, access });
      // Without the shared access policy neither the host preset id nor the
      // access exceptions are known, so a repair cannot be promised. B
      // placeholder detection is pure, so its type survives; every A/host
      // target is the volatile policy's to decide, so those become unknown.
      if (!policyAvailable && decision.repairNeeded) {
        const accessDependent = decision.type === "legacy-wsl-a"
          || (decision.type === "invalid" && !isBPlaceholderPath(cwd));
        decision = {
          type: accessDependent ? "unknown" : decision.type,
          repairNeeded: false,
        };
      }
      const workspaceId = workspaceBySession.get(item.sessionId);
      const workspaceMode = workspaceId === undefined ? undefined : workspaceModes.get(workspaceId);
      const workspaceMigration = workspaceId === undefined ? undefined : workspaceMigrations.get(workspaceId);
      const audit = conversions[item.sessionId] as SessionModeConversionEntry | undefined;
      const target = decision.repairTarget;
      const targetId = target === undefined ? undefined : targetPresetId(target, access);
      const targetAvailable = target !== undefined && targetId !== undefined
        && this.targetAvailable(target, officialBundleAvailable);
      let repair: SessionModesSession["repair"];
      if (decision.repairNeeded && target !== undefined) {
        if (!targetAvailable) {
          repair = {
            needed: true, target, targetAvailable: false, state: "failed",
            ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
            reason: target === "wsl-b" && !officialBundleAvailable
              ? "B unavailable: official Execution Host bundle is not enabled"
              : `target preset ${String(targetId)} is unavailable`,
          };
        } else if (!this.config.repairLegacySessions) {
          repair = {
            needed: true, target, targetAvailable, state: "pending",
            ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
          };
        } else if (audit?.state === "failed") {
          repair = {
            needed: true, target, targetAvailable, state: "failed",
            from: audit.fromPreset,
            at: audit.updatedAt,
            ...(audit.reason === undefined ? {} : { reason: audit.reason }),
          };
        } else {
          repair = {
            needed: true, target, targetAvailable, state: "pending",
            ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
          };
        }
      } else if (audit?.state === "converted" && audit.toPreset === preset) {
        repair = {
          needed: false, target: audit.mode, targetAvailable: true, state: "converted",
          from: audit.fromPreset, at: audit.updatedAt,
        };
      } else {
        repair = { needed: false, targetAvailable: false, state: "none" };
      }
      return {
        sessionId: item.sessionId,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(workspaceMode === undefined ? {} : { workspaceMode }),
        ...(workspaceMigration === undefined ? {} : { workspaceMigration }),
        type: decision.type,
        ...(preset === undefined ? {} : { preset }),
        mismatch: workspaceMode !== undefined && isModeMismatch(decision.type, workspaceMode),
        repair,
      };
    });

    const revision = createHash("sha256").update(JSON.stringify({
      officialBundleAvailable, autoRepair: this.config.repairLegacySessions, policyAvailable, workspaces, sessions,
    })).digest("hex");
    return {
      version: 1,
      revision,
      generatedAt: this.now().toISOString(),
      officialBundleAvailable,
      autoRepair: this.config.repairLegacySessions,
      policyAvailable,
      workspaces,
      sessions,
    };
  }
}

export function apply(ctx: Context, config: SessionModesConfig): void {
  // A shared service under out-of-order HMR can mount while the outgoing row
  // still holds the name; the takeover helper defers the provision instead of
  // failing the row on Cordis's duplicate-provide refusal.
  mountTakeover(ctx, "sessionModes", () => {
    ctx.provide("sessionModes", new SessionModesService(ctx, config));
  });
}

export interface SessionModesRouteService {
  snapshot(): Promise<SessionModesSnapshot>;
  repairSession?(sessionId: string): Promise<unknown>;
}
