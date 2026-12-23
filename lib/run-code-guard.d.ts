/**
 * Fail-closed guard for Host-only tools (`run_code`, `lsp`, `document_*`)
 * in remote workspaces. `present` is allowed: rc.4 present reads through
 * `ctx.fs` (routed to WSL by this plugin) and its artifact is served through
 * `workspaceFiles`, so it does not open the remote file on the Host.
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
/** Tools that still operate on the Host process and cannot yet target a remote workspace. */
export declare const REMOTE_LOCAL_ONLY_TOOLS: ReadonlySet<string>;
/** The host binding `workingDirectory.host(session)` exposes for a selected remote execution host. */
export interface RemoteWorkingDirectoryHost {
    /** The execution-host handle, e.g. `wsl-ubuntu`. */
    id?: string;
    /** The host-side (Linux) working directory. */
    cwd?: string;
}
/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @param host - the selected execution host's binding, when one is active.
 * @param localPath - the workingDirectory service's current local path, when different from the header.
 * @returns denial reason for a Host-only tool in a remote workspace, otherwise undefined.
 */
export declare function remoteRunCodeDenial(config: RunCodeGuardConfig, toolName: string, cwd: string, host?: RemoteWorkingDirectoryHost, localPath?: string): string | undefined;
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
