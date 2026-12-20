/**
 * Plugin-owned workspaceChanges replacement (authorized rc.4 extension).
 *
 * Local and Layer A sessions stay on the upstream recorder: this row calls
 * upstream's apply() on a proxy that captures its provided service instead of
 * registering it. Remote-workspace placeholder sessions are recorded with the
 * WSL-hosted RemoteChangeRecorder, then both services are merged under the
 * single `workspaceChanges` name.
 *
 * @module dsh-plugin-wsl-env/workspace-changes-wsl
 */
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import * as upstream from "@deepseek-ai/dsh-workspace-changes";
/** Upstream config plus the placeholder store whose sessions use remote recording. */
export interface Config extends upstream.Config {
    remoteWorkspaceStore: string;
}
/** Stable Loader identity. */
export declare const name = "workspace-changes-wsl";
export declare const inject: string[];
export declare const Config: z<Config>;
/**
 * @param ctx - root context.
 * @param config - upstream limits plus the remote placeholder store.
 */
export declare function apply(ctx: Context, config: Config): void;
