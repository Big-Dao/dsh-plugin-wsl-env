/**
 * Layer B workspace admission guard for the legacy `toolExecHosts` service.
 *
 * `0.3.0-rc.4` records a host and a remote cwd without moving the Session's
 * local workspace. This plugin row wraps the public service write so a
 * confined WSL host cannot be selected for a Windows workspace, a different
 * distro or a non-native remote directory. The newer `execHostPolicy` remote
 * workspace records both host and workspace itself, so this guard is scoped
 * to the legacy service and does not double-enforce that shape.
 *
 * @module dsh-plugin-wsl-env/exec-host-workspace-guard
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { type WslExecHostWorkspaceIssue } from "./exec-host-workspace.js";
/** Refused Layer B host selection: carries the stable workspace issue code. */
export declare class WslExecHostWorkspaceError extends Error {
    readonly code: WslExecHostWorkspaceIssue["code"];
    readonly remedy: string;
    /** @param issue - the failed workspace binding check. */
    constructor(issue: WslExecHostWorkspaceIssue);
}
/** The subset of a legacy legacy execution-host selection the guard reads. */
export interface LegacyExecHostSelection {
    readonly host: string;
    readonly cwd: string;
}
/** The writable public method installed by the legacy host service. */
export interface LegacyExecHostService {
    set(session: unknown, target: LegacyExecHostSelection | undefined): Promise<unknown>;
}
/** Structural Host dependencies used by the Cordis row and pure tests. */
export interface WslExecHostWorkspaceGuardOptions {
    readonly service: LegacyExecHostService;
    readonly workspaceOf: (session: unknown) => string | undefined;
    readonly confinedHandles: () => readonly string[];
    readonly hostEntries?: () => readonly {
        handle?: unknown;
        displayName?: unknown;
    }[];
    /** Remote-workspace placeholder store; when non-empty, placeholders are admitted. */
    readonly remoteWorkspaceStore?: string;
}
/**
 * Install an idempotent wrapper around one legacy `toolExecHosts.set`.
 * Only writes targeting a currently confined WSL handle are checked; clearing
 * the selection and non-WSL hosts pass through unchanged.
 *
 * @param options - service, Session workspace and confined-handle lookups.
 * @returns disposer removing this guard from the method's wrapper stack.
 */
export declare function installWslExecHostWorkspaceGuard(options: WslExecHostWorkspaceGuardOptions): () => void;
export declare const name = "exec-host-workspace-guard";
export declare const inject: string[];
/**
 * Mount the legacy-service guard when `toolExecHosts` and `execHosts` exist.
 * Newer hosts exposing only `execHostPolicy` simply leave this row dormant.
 *
 * @param ctx - Cordis Host context.
 */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
export declare function apply(ctx: Context, config?: {
    remoteWorkspaceStore?: string;
}): void;
