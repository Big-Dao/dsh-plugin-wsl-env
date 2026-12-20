/**
 * Fail-closed guard for `run_code` in remote workspaces.
 *
 * Until the PTC program itself can run inside the execution host, allowing
 * `run_code` from a remote placeholder session would execute model-authored
 * code on Windows while its nested tools target WSL. Deny only that tool for
 * remote-placeholder sessions; every other tool and host session passes on.
 *
 * @module dsh-plugin-wsl-env/run-code-guard
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
/** Loader row identity. */
export declare const name = "run-code-guard";
/** Same placeholder store as fs-routing.\n */
export declare const inject: string[];
/** @param ctx - root context. @param config - placeholder store. */
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    remoteWorkspaceStore: z<string, string, "defined">;
}>>, "plain">;
export interface RunCodeGuardConfig {
    remoteWorkspaceStore: string;
}
/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @returns denial reason for a remote `run_code`, otherwise undefined.
 */
export declare function remoteRunCodeDenial(config: RunCodeGuardConfig, toolName: string, cwd: string): string | undefined;
/**
 * @param ctx - root context.
 * @param config - row config.
 */
export declare function apply(ctx: Context, config: RunCodeGuardConfig): void;
/** Cordis row wrapper. */
export default class RunCodeGuardRow {
    static Config: z<Schemastery.ObjectS<NoInfer<{
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        remoteWorkspaceStore: z<string, string, "defined">;
    }>>, "plain">;
    constructor(ctx: Context, config: RunCodeGuardConfig);
}
