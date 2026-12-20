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
import { mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";

/** Loader row identity. */
export const name = "run-code-guard";
/** Same placeholder store as fs-routing.\n */
export const inject: string[] = [];
/** @param ctx - root context. @param config - placeholder store. */
export const Config = z.object({ remoteWorkspaceStore: z.string().default("") });

export interface RunCodeGuardConfig {
  remoteWorkspaceStore: string;
}

/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @returns denial reason for a remote `run_code`, otherwise undefined.
 */
export function remoteRunCodeDenial(config: RunCodeGuardConfig, toolName: string, cwd: string): string | undefined {
  const store = config.remoteWorkspaceStore.trim();
  if (store.length === 0 || toolName !== "run_code") return undefined;
  const mapped = mapRemoteWorkspaceLocalPathSync(store, cwd);
  if (mapped === undefined) return undefined;
  return `run_code is disabled for remote WSL workspace ${JSON.stringify(cwd)} until PTC programs execute inside the execution host; use the individual host-bound tools or Layer A for this workspace.`;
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
