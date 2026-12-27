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
import type {} from "@deepseek-ai/dsh-exec-host";
import { environmentSnapshot } from "./environment-watch.js";
import {
  checkLegacyWslExecHostWorkspace,
  checkLegacyWslRemotePlaceholderWorkspace,
  type WslExecHostWorkspaceIssue,
} from "./exec-host-workspace.js";
import { defaultRemoteWorkspaceStore, mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
import { installFacadeMethodStacked, type StackMethod } from "./facade-method-stack.js";

/** Refused Layer B host selection: carries the stable workspace issue code. */
export class WslExecHostWorkspaceError extends Error {
  readonly code: WslExecHostWorkspaceIssue["code"];
  readonly remedy: string;

  /** @param issue - the failed workspace binding check. */
  constructor(issue: WslExecHostWorkspaceIssue) {
    super(`${issue.code}: ${issue.detail}. ${issue.remedy}`);
    this.name = "WslExecHostWorkspaceError";
    this.code = issue.code;
    this.remedy = issue.remedy;
  }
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
  readonly hostEntries?: () => readonly { handle?: unknown; displayName?: unknown }[];
  /** Remote-workspace placeholder store; when non-empty, placeholders are admitted. */
  readonly remoteWorkspaceStore?: string;
}

/** Resolve the distro a WSL handle names, or the default provider's display name. */
function hostDistro(host: string, entries: readonly { handle?: unknown; displayName?: unknown }[] | undefined): string | undefined {
  const explicit = host.startsWith("wsl-") ? host.slice("wsl-".length) : "";
  if (explicit.length > 0) return explicit;
  const display = entries?.find((entry) => String(entry.handle) === host)?.displayName;
  return typeof display === "string" && display.trim().length > 0 && !/\s/u.test(display.trim())
    ? display.trim()
    : undefined;
}

const GUARD_STACKS_SYMBOL = Symbol.for("dsh-plugin-wsl-env/execHostGuardWrapStacks");

/**
 * Install an idempotent wrapper around one legacy `toolExecHosts.set`.
 * Only writes targeting a currently confined WSL handle are checked; clearing
 * the selection and non-WSL hosts pass through unchanged.
 *
 * @param options - service, Session workspace and confined-handle lookups.
 * @returns disposer removing this guard from the method's wrapper stack.
 */
export function installWslExecHostWorkspaceGuard(options: WslExecHostWorkspaceGuardOptions): () => void {
  const dispose = installFacadeMethodStacked(options.service, "set", async function guardedSet(
    this: unknown,
    next: StackMethod,
    args: unknown[],
  ): Promise<unknown> {
    const session = args[0];
    const target = args[1] as LegacyExecHostSelection | undefined;
    if (target !== undefined && options.confinedHandles().includes(target.host)) {
      const workspace = options.workspaceOf(session);
      if (typeof workspace !== "string" || workspace.length === 0) {
        throw new WslExecHostWorkspaceError({
          ok: false,
          code: "WSL_WORKSPACE_REQUIRED",
          detail: `execution host "${target.host}" is a WSL host, but this Session has no local workspace to validate`,
          remedy: "open a \\\\wsl.localhost\\<distro>\\... workspace of the same distro, or use preset-wsl (Layer A) instead",
        });
      }
      const distro = hostDistro(target.host, options.hostEntries?.());
      const store = options.remoteWorkspaceStore?.trim() ?? "";
      let placeholder;
      if (store.length > 0) {
        try { placeholder = mapRemoteWorkspaceLocalPathSync(store, workspace); }
        catch (error) {
          throw new WslExecHostWorkspaceError({
            ok: false,
            code: "WSL_WORKSPACE_REQUIRED",
            detail: `execution host "${target.host}" received an invalid remote-workspace placeholder: ${error instanceof Error ? error.message : String(error)}`,
            remedy: "repair the remote-workspace marker or open a valid placeholder from the configured store",
          });
        }
      }
      if (placeholder === undefined && store.length > 0) {
        throw new WslExecHostWorkspaceError({
          ok: false,
          code: "WSL_WORKSPACE_REQUIRED",
          detail: `this profile enables Layer B remote workspaces (${JSON.stringify(store)}), but Session workspace ${JSON.stringify(workspace)} is not a Layer B placeholder; Layer A WSL workspaces cannot also bind an execution host`,
          remedy: "open a remote-workspace placeholder from the configured store for Layer B, or remove the Layer B store/host rows to keep using Layer A preset-wsl for WSL UNC workspaces",
        });
      }
      const verdict = placeholder === undefined
        ? checkLegacyWslExecHostWorkspace({
          host: target.host,
          ...(distro === undefined ? {} : { hostDistro: distro }),
          localWorkspace: workspace,
          remoteCwd: target.cwd,
        })
        : checkLegacyWslRemotePlaceholderWorkspace({
          host: target.host,
          ...(distro === undefined ? {} : { hostDistro: distro }),
          marker: placeholder,
          remoteCwd: target.cwd,
        });
      if (!verdict.ok) throw new WslExecHostWorkspaceError(verdict);
    }
    return next.apply(this, args);
  }, undefined, GUARD_STACKS_SYMBOL);
  return dispose ?? (() => {});
}

export const name = "exec-host-workspace-guard";
export const inject = ["workingDirectory"];

/**
 * Mount the legacy-service guard when `toolExecHosts` and `execHosts` exist.
 * Newer hosts exposing only `execHostPolicy` simply leave this row dormant.
 *
 * @param ctx - Cordis Host context.
 */
export const Config = z.object({ remoteWorkspaceStore: z.string().default(defaultRemoteWorkspaceStore()) });
export function apply(ctx: Context, config: { remoteWorkspaceStore?: string } = {}): void {
  ctx.inject(["toolExecHosts", "execHosts"], (scope) => {
    const service = scope.get("toolExecHosts") as LegacyExecHostService | undefined;
    const execHosts = scope.get("execHosts") as { list?: () => { handle?: unknown; displayName?: unknown }[] } | undefined;
    const workingDirectory = scope.get("workingDirectory") as { get?: (session: unknown) => string | undefined } | undefined;
    if (service === undefined || typeof service.set !== "function" || typeof workingDirectory?.get !== "function") return;
    scope.effect(() => installWslExecHostWorkspaceGuard({
      service,
      workspaceOf: (session) => workingDirectory.get?.(session),
      confinedHandles: () => environmentSnapshot(scope).confinedHandles ?? [],
      hostEntries: () => execHosts?.list?.() ?? [],
      remoteWorkspaceStore: config.remoteWorkspaceStore ?? "",
    }), "exec-host-workspace-guard");
  });
}
