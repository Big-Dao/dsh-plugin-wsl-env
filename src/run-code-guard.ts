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
import { mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
import { resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";

/** Loader row identity. */
export const name = "run-code-guard";
/** Same placeholder store as fs-routing.\n */
export const inject: string[] = [];
/** @param ctx - root context. @param config - placeholder store. */
export const Config = z.object({ remoteWorkspaceStore: z.string().default("") });

export interface RunCodeGuardConfig {
  remoteWorkspaceStore: string;
}

/** Tools that still operate on the Host process and cannot yet target a remote workspace. */
export const REMOTE_LOCAL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "run_code",
  "lsp",
  "document_render",
  "document_convert",
  "document_recalculate",
  "load_workspace_dependencies",
]);

/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @returns denial reason for a Host-only tool in a remote workspace, otherwise undefined.
 */
export function remoteRunCodeDenial(config: RunCodeGuardConfig, toolName: string, cwd: string): string | undefined {
  const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  const localOnly = REMOTE_LOCAL_ONLY_TOOLS.has(toolName) || toolName.startsWith("document_");
  if (!localOnly) return undefined;
  const mapped = mapRemoteWorkspaceLocalPathSync(store, cwd);
  if (mapped === undefined) return undefined;
  return `${toolName} is disabled for remote WSL workspace ${JSON.stringify(cwd)} because it still runs on the Windows Host; use Layer A or individual host-bound tools for this workspace.`;
}

/**
 * @param ctx - root context.
 * @param config - row config.
 */
export function apply(ctx: Context, config: RunCodeGuardConfig): void {
  ctx.on("tools/pre-execute", async (exec, next) => {
    const session = (exec as { agent?: { session?: { header?: { cwd?: unknown } } } }).agent?.session;
    const cwd = typeof session?.header?.cwd === "string" ? session.header.cwd : "";
    const reason = remoteRunCodeDenial(config, String((exec as { name?: unknown }).name ?? ""), cwd);
    if (reason !== undefined) return { kind: "deny" as const, reason };
    return next();
  });
}

/** Cordis row wrapper. */
export default class RunCodeGuardRow {
  static Config = Config;
  constructor(ctx: Context, config: RunCodeGuardConfig) { apply(ctx, config); }
}
