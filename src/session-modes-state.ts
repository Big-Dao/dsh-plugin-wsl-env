import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RepairTarget } from "./session-mode-policy.js";

export const SESSION_MODE_CONVERSION_VERSION = 1;
export type SessionModeConversionState = "converted" | "failed";

export interface SessionModeConversionEntry {
  readonly sessionId: string;
  readonly fromPreset?: string;
  readonly toPreset: string;
  readonly mode: RepairTarget;
  readonly state: SessionModeConversionState;
  readonly reason?: string;
  readonly updatedAt: string;
}

export interface SessionModeConversionJournal {
  readonly version: number;
  readonly entries: Readonly<Record<string, SessionModeConversionEntry>>;
}

export function sessionModeConversionPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
  return join(dshHome, "data", "dsh-plugin-wsl-env", "session-mode-conversions.json");
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

export function readSessionModeConversions(path: string): SessionModeConversionJournal | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionModeConversionJournal>;
    if (parsed.version !== SESSION_MODE_CONVERSION_VERSION) return undefined;
    if (parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return undefined;
    return parsed as SessionModeConversionJournal;
  } catch {
    return undefined;
  }
}

export function writeSessionModeConversions(path: string, journal: SessionModeConversionJournal): void {
  atomicWriteJson(path, journal);
}

export function recordSessionModeConversion(path: string, entry: SessionModeConversionEntry): void {
  const current = readSessionModeConversions(path) ?? { version: SESSION_MODE_CONVERSION_VERSION, entries: {} };
  const entries = { ...current.entries, [entry.sessionId]: entry };
  writeSessionModeConversions(path, { version: SESSION_MODE_CONVERSION_VERSION, entries });
}
