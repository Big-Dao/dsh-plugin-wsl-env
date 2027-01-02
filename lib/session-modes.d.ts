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
    readonly repairSeam: {
        readonly state: string;
        readonly reason: string;
    };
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
    readonly repair: SessionModeRepairState;
    readonly changeCaptureError?: string;
}
/** One session's repair provenance, shared by the snapshot and the repair POST. */
export interface SessionModeRepairState {
    readonly needed: boolean;
    readonly target?: RepairTarget;
    readonly targetAvailable: boolean;
    readonly state: "none" | "pending" | "running" | "converted" | "failed";
    readonly from?: string;
    readonly at?: string;
    readonly reason?: string;
    readonly reloadRequired?: boolean;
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
    private unavailableReasons;
    private availabilityAt;
    private readonly repairContext;
    private seamDisposers;
    private readonly seamStackDepths;
    private installed;
    private disposed;
    private readonly sessionChains;
    constructor(ctx: Context, config: SessionModesConfig, options?: SessionModesServiceOptions);
    private service;
    private access;
    private bundleAvailable;
    private refreshAvailability;
    private targetAvailable;
    /**
     * Read the current pre-mount repair seam state. The probe and diagnostics
     * use this instead of reaching into the module singleton.
     *
     * @returns the published seam state and its one-line reason.
     */
    repairSeam(): {
        readonly state: string;
        readonly reason: string;
    };
    snapshot(): Promise<SessionModesSnapshot>;
    private defaultPresetId;
    private warn;
    private enqueue;
    /**
     * Refresh target availability and install the resolve wrappers. Called once
     * by the row's `apply`; a host without the methods leaves the seam inactive
     * instead of failing the row.
     */
    prepare(): Promise<void>;
    private installWrappers;
    /**
     * Publish the seam from the shared wrapper stacks, matching auto-preset's
     * remaining-stack pattern: a stale row's disposer may remove only its own
     * entry, and the replacement's entry keeps the seam active.
     */
    private publishSeamFromStacks;
    private wrapPresetForObservation;
    /**
     * Refuse a broken preset before `composeAgent` enters `ctx.agents.create()`
     * or `ctx.agents.resume()`, avoiding a failed mount and upstream rollback
     * disposal. Since DSH 0.4.1-alpha.2 a stored session's `session/disposed`
     * publishes `api-session/added` (`agentAvailable: false`) rather than
     * `api-session/removed`, which is now reserved for absent/deleted records.
     * Always active as a non-mutating safety guard even when `repairLegacySessions` is false.
     */
    private wrapComposeAgent;
    private wrapResolve;
    private afterResolve;
    private maybeRepair;
    private recordFailure;
    /**
     * The final converted provenance for a session whose effective preset now
     * matches its conversion audit; undefined when the audit says otherwise.
     *
     * @param preset - the effective preset after the resolve/repair path.
     * @param audit - the session's conversion audit entry, when one exists.
     * @returns the converted repair state, or undefined.
     */
    private convertedRepairState;
    repairSession(sessionId: string): Promise<SessionModeRepairOutcome>;
    dispose(): void;
}
export type SessionModeRepairErrorCode = "AUTO_REPAIR_DISABLED" | "POLICY_UNAVAILABLE" | "SEAM_UNAVAILABLE" | "SESSION_NOT_FOUND" | "RESOLVE_FAILED" | "RUNNING" | "TARGET_UNAVAILABLE" | "REPAIR_FAILED";
export declare class SessionModeRepairError extends Error {
    readonly code: SessionModeRepairErrorCode;
    constructor(code: SessionModeRepairErrorCode, message: string);
}
export interface SessionModeRepairOutcome {
    readonly repaired: boolean;
    readonly type: SessionMode;
    readonly repair: SessionModeRepairState;
    readonly reason?: string;
}
export declare function apply(ctx: Context, config: SessionModesConfig): Promise<void>;
export interface SessionModesRouteService {
    snapshot(): Promise<SessionModesSnapshot>;
    repairSession?(sessionId: string): Promise<SessionModeRepairOutcome>;
}
