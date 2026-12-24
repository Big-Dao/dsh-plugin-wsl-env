import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { type RepairTarget, type SessionMode, type WorkspaceMode, type WorkspaceTag } from "./session-mode-policy.js";
export declare const name = "session-modes";
export declare const inject: string[];
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    repairLegacySessions: z<boolean, boolean, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    repairLegacySessions: z<boolean, boolean, "defined">;
}>>, "plain">;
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
    readonly migration: {
        readonly state: string;
        readonly reason?: string;
    };
    readonly sessionCount: number;
}
export interface SessionModesSession {
    readonly sessionId: string;
    readonly workspaceId?: string;
    readonly workspaceMode?: WorkspaceMode;
    readonly workspaceMigration?: {
        readonly state: string;
        readonly reason?: string;
    };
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
export declare class SessionModesService {
    private readonly ctx;
    private readonly config;
    private readonly auditPath;
    private readonly now;
    private readonly availabilityTtlMs;
    private availableTargets;
    private availabilityAt;
    constructor(ctx: Context, config: SessionModesConfig, options?: SessionModesServiceOptions);
    private service;
    private access;
    private bundleAvailable;
    private refreshAvailability;
    private targetAvailable;
    snapshot(): Promise<SessionModesSnapshot>;
}
export declare function apply(ctx: Context, config: SessionModesConfig): void;
export interface SessionModesRouteService {
    snapshot(): Promise<SessionModesSnapshot>;
    repairSession?(sessionId: string): Promise<unknown>;
}
