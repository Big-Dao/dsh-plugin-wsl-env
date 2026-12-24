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
import z from "@deepseek-ai/schemastery";
import { WSL_EXEC_HOST_PRESET, classifySessionMode, classifyWorkspaceMode, isBPlaceholderPath, isModeMismatch, targetPresetId, workspaceMigrationState, } from "./session-mode-policy.js";
import { readSessionModeConversions, sessionModeConversionPath, } from "./session-modes-state.js";
import { mountTakeover } from "./service-takeover.js";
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
export class SessionModesService {
    ctx;
    config;
    auditPath;
    now;
    availabilityTtlMs;
    availableTargets = new Set();
    availabilityAt = Number.NEGATIVE_INFINITY;
    constructor(ctx, config, options = {}) {
        this.ctx = ctx;
        this.config = config;
        this.auditPath = options.auditPath ?? sessionModeConversionPath();
        this.now = options.now ?? (() => new Date());
        this.availabilityTtlMs = options.availabilityTtlMs ?? 1_000;
    }
    service(name) {
        try {
            return this.ctx.get(name);
        }
        catch {
            return undefined;
        }
    }
    access() {
        const policy = this.service("wslAccessPolicy");
        const defaultId = this.service("agentPresets")?.defaultId;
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
    bundleAvailable() {
        try {
            return this.service("workspaceMigration")?.status().officialBundleAvailable === true;
        }
        catch {
            return false;
        }
    }
    async refreshAvailability() {
        const nowMs = this.now().getTime();
        if (nowMs - this.availabilityAt < this.availabilityTtlMs)
            return;
        const { access } = this.access();
        const presets = this.service("agentPresets");
        const next = new Set();
        if (presets?.resolve !== undefined) {
            const targets = [
                ["wsl-a", access.wslPresetId],
                ["wsl-b", access.wslExecHostPresetId],
                ["host", access.hostPresetId],
            ];
            for (const [target, id] of targets) {
                if (id === undefined)
                    continue;
                try {
                    const resolved = await presets.resolve(id);
                    if (resolved?.broken === undefined)
                        next.add(target);
                }
                catch {
                    // an absent preset is not a target
                }
            }
        }
        this.availableTargets = next;
        this.availabilityAt = nowMs;
    }
    targetAvailable(target, officialBundleAvailable) {
        if (target === "wsl-b" && !officialBundleAvailable)
            return false;
        return this.availableTargets.has(target);
    }
    async snapshot() {
        const { access, policyAvailable } = this.access();
        const officialBundleAvailable = this.bundleAvailable();
        await this.refreshAvailability();
        const registry = this.service("workspaceRegistry");
        const migrationStatus = this.service("workspaceMigration")?.status() ?? {};
        const remoteAccess = this.service("remoteAccess");
        const journalEntries = migrationStatus.journal?.entries ?? {};
        const accessible = (id) => {
            try {
                return remoteAccess?.allows?.({ kind: "workspace", id }) ?? true;
            }
            catch {
                return true;
            }
        };
        const workspaces = [];
        const workspaceModes = new Map();
        const workspaceMigrations = new Map();
        const workspaceBySession = new Map();
        for (const workspace of registry?.list() ?? []) {
            if (!accessible(workspace.id))
                continue;
            const environment = registry?.environments.get(workspace.defaultEnvironmentId);
            const paths = (environment?.resources ?? []).map((resource) => resource.path);
            const decision = classifyWorkspaceMode(paths, access, officialBundleAvailable);
            const entry = journalEntries[workspace.id];
            const state = workspaceMigrationState(decision.mode, entry?.state);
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
            for (const sessionId of workspace.sessionIds)
                workspaceBySession.set(sessionId, workspace.id);
        }
        const signal = new AbortController().signal;
        const controller = this.service("sessionController");
        const query = this.service("sessionQuery");
        const [list, records] = await Promise.all([
            controller?.list({}, signal) ?? Promise.resolve({ items: [] }),
            query?.listSessions(signal) ?? Promise.resolve([]),
        ]);
        const headers = new Map(records.map((record) => [record.header.id, record.header]));
        const conversions = readSessionModeConversions(this.auditPath)?.entries ?? {};
        const defaultId = this.service("agentPresets")?.defaultId;
        const sessions = list.items.map((item) => {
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
            const audit = conversions[item.sessionId];
            const target = decision.repairTarget;
            const targetId = target === undefined ? undefined : targetPresetId(target, access);
            const targetAvailable = target !== undefined && targetId !== undefined
                && this.targetAvailable(target, officialBundleAvailable);
            let repair;
            if (decision.repairNeeded && target !== undefined) {
                if (!targetAvailable) {
                    repair = {
                        needed: true, target, targetAvailable: false, state: "failed",
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                        reason: target === "wsl-b" && !officialBundleAvailable
                            ? "B unavailable: official Execution Host bundle is not enabled"
                            : `target preset ${String(targetId)} is unavailable`,
                    };
                }
                else if (!this.config.repairLegacySessions) {
                    repair = {
                        needed: true, target, targetAvailable, state: "pending",
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                    };
                }
                else if (audit?.state === "failed") {
                    repair = {
                        needed: true, target, targetAvailable, state: "failed",
                        from: audit.fromPreset,
                        at: audit.updatedAt,
                        ...(audit.reason === undefined ? {} : { reason: audit.reason }),
                    };
                }
                else {
                    repair = {
                        needed: true, target, targetAvailable, state: "pending",
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                    };
                }
            }
            else if (audit?.state === "converted" && audit.toPreset === preset) {
                repair = {
                    needed: false, target: audit.mode, targetAvailable: true, state: "converted",
                    from: audit.fromPreset, at: audit.updatedAt,
                };
            }
            else {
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
export function apply(ctx, config) {
    // A shared service under out-of-order HMR can mount while the outgoing row
    // still holds the name; the takeover helper defers the provision instead of
    // failing the row on Cordis's duplicate-provide refusal.
    mountTakeover(ctx, "sessionModes", () => {
        ctx.provide("sessionModes", new SessionModesService(ctx, config));
    });
}
