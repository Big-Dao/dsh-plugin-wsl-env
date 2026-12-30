import type { RepairTarget } from "./session-mode-policy.js";
export declare const SESSION_MODE_CONVERSION_VERSION = 1;
export type SessionModeConversionState = "converted" | "failed";
export interface SessionModeConversionEntry {
    readonly sessionId: string;
    readonly fromPreset?: string;
    readonly toPreset: string;
    readonly mode: RepairTarget;
    readonly state: SessionModeConversionState;
    readonly reason?: string;
    readonly reloadRequired?: boolean;
    readonly updatedAt: string;
}
export interface SessionModeConversionJournal {
    readonly version: number;
    readonly entries: Readonly<Record<string, SessionModeConversionEntry>>;
}
export declare function sessionModeConversionPath(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
export declare function readSessionModeConversions(path: string): SessionModeConversionJournal | undefined;
export declare function writeSessionModeConversions(path: string, journal: SessionModeConversionJournal): void;
export declare function recordSessionModeConversion(path: string, entry: SessionModeConversionEntry): void;
