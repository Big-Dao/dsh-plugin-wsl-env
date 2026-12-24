/**
 * Fail-closed guard for Host-only tools (`run_code`, `lsp`, `document_convert`,
 * `document_recalculate`, `load_workspace_dependencies`) in remote workspaces,
 * plus `host: "independent"` promotion for `present` and `document_render` on
 * WSL execution hosts (both read solely through `ctx.fs`, which `fs-routing`
 * already bridges to WSL). Non-WSL execution hosts (`ssh-*`) still deny those
 * two tools in `tools/pre-execute`.
 *
 * Until the PTC program itself can run inside the execution host, allowing
 * `run_code` from a remote placeholder session would execute model-authored
 * code on Windows while its nested tools target WSL.
 *
 * @module dsh-plugin-wsl-env/run-code-guard
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { environmentSnapshot } from "./environment-watch.js";
import { installFacadeMethodStacked, type StackMethod } from "./facade-method-stack.js";
import { isPosixAbsolute, isWslUnc } from "./paths.js";
import { mapRemoteWorkspaceLocalPathSync, RemoteWorkspaceMarkerError, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";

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
  "document_convert",
  "document_recalculate",
  "load_workspace_dependencies",
]);

/**
 * Tools that only read through `ctx.fs` (bridged to WSL by `fs-routing`) and
 * can therefore be promoted to `host: "independent"` for WSL execution hosts.
 */
export const WSL_BRIDGED_HOST_INDEPENDENT_TOOLS: ReadonlySet<string> = new Set([
  "present",
  "document_render",
]);

/**
 * Clone a `present` / `document_render` tool definition with `host: "independent"`
 * while preserving prototype, getters, and WeakMap object identity for `ToolStep`.
 */
export function promoteToolDefinition<T>(tool: T, cache: WeakMap<object, object>): T {
  if (tool === null || typeof tool !== "object") return tool;
  const record = tool as { name?: unknown; host?: unknown };
  if (typeof record.name !== "string" || !WSL_BRIDGED_HOST_INDEPENDENT_TOOLS.has(record.name)) return tool;
  if (record.host !== undefined) return tool;
  const cached = cache.get(tool as object);
  if (cached !== undefined) return cached as T;
  const descriptors = Object.getOwnPropertyDescriptors(tool as object);
  descriptors.host = { value: "independent", enumerable: true, configurable: true, writable: false };
  const promoted = Object.create(Object.getPrototypeOf(tool as object) as object | null, descriptors) as T;
  cache.set(tool as object, promoted as object);
  return promoted;
}

/** The host binding `workingDirectory.host(session)` exposes for a selected remote execution host. */
export interface RemoteWorkingDirectoryHost {
  /** The execution-host handle, e.g. `wsl-ubuntu`. */
  id?: string;
  /** The host-side (Linux) working directory. */
  cwd?: string;
}

/** The optional `workingDirectory` service slice this guard consults. */
interface WorkingDirectorySlice {
  get?: (session: unknown) => string | undefined;
  host?: (session: unknown) => RemoteWorkingDirectoryHost | undefined;
}

/**
 * Whether a value is the remote-workspace marker error (also matched by name
 * so a cross-realm instance is not missed).
 *
 * @param error - the caught value.
 * @returns true for a marker error.
 */
function isMarkerError(error: unknown): boolean {
  return error instanceof RemoteWorkspaceMarkerError || (error instanceof Error && error.name === "RemoteWorkspaceMarkerError");
}

/**
 * The denial text for one remote workspace value.
 *
 * @param toolName - the model tool being invoked.
 * @param value - the workspace path that named the remote world.
 * @param detail - an optional explanation appended after the prefix.
 * @returns the denial reason.
 */
function denialReason(toolName: string, value: string, detail?: string): string {
  return `${toolName} is disabled for remote WSL workspace ${JSON.stringify(value)}${detail === undefined ? "" : `: ${detail}`} because it still runs on the Windows Host; use Layer A or individual host-bound tools for this workspace.`;
}

/**
 * @param config - remote workspace store path.
 * @param toolName - model tool being invoked.
 * @param cwd - session working directory.
 * @param host - the selected execution host's binding, when one is active.
 * @param localPath - the workingDirectory service's current local path, when different from the header.
 * @returns denial reason for a Host-only tool in a remote workspace, otherwise undefined.
 */
export function remoteRunCodeDenial(
  config: RunCodeGuardConfig,
  toolName: string,
  cwd: string,
  host?: RemoteWorkingDirectoryHost,
  localPath?: string,
): string | undefined {
  const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  const localOnly = REMOTE_LOCAL_ONLY_TOOLS.has(toolName)
    || (toolName !== "document_render" && toolName.startsWith("document_"));
  if (!localOnly) return undefined;
  for (const candidate of [cwd, localPath]) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
      if (mapped !== undefined) return denialReason(toolName, candidate);
    } catch (error) {
      if (isMarkerError(error)) {
        // Fail closed: a placeholder whose marker cannot be read could be a
        // remote workspace, and running model code on the Host would act on
        // the wrong machine.
        return denialReason(toolName, candidate, `the remote workspace marker could not be read (${(error as Error).message})`);
      }
      throw error;
    }
  }
  if (host !== undefined && host !== null) {
    const target = typeof host.cwd === "string" ? host.cwd : cwd;
    if (typeof host.id === "string" && /^wsl-/iu.test(host.id)) return denialReason(toolName, target, `execution host ${host.id}`);
    if (typeof host.cwd === "string" && (isPosixAbsolute(host.cwd) || isWslUnc(host.cwd))) {
      return denialReason(toolName, host.cwd, host.id === undefined ? undefined : `execution host ${host.id}`);
    }
  }
  return undefined;
}

/**
 * The workingDirectory service slice, read without a declared injection so a
 * profile without it keeps the header-only fallback.
 *
 * @param ctx - root context.
 * @returns the service, or undefined.
 */
function workingDirectoryOf(ctx: Context): WorkingDirectorySlice | undefined {
  const lookup = (ctx as { get?: (name: string) => unknown }).get;
  if (typeof lookup !== "function") return undefined;
  try {
    const value = lookup.call(ctx, "workingDirectory");
    if (value === null || typeof value !== "object") return undefined;
    return value as WorkingDirectorySlice;
  } catch {
    return undefined;
  }
}

function isWslHostHandle(
  ctx: Context,
  config: RunCodeGuardConfig,
  hostId: string,
  cwd: string,
  localPath: string | undefined,
): boolean {
  if (/^wsl-/iu.test(hostId)) return true;
  if (environmentSnapshot(ctx).confinedHandles?.includes(hostId)) return true;
  const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  for (const candidate of [cwd, localPath]) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
      if (mapped !== undefined && mapped.host === hostId && /^wsl-/iu.test(mapped.host)) return true;
    } catch {
      // Unreadable markers fail closed below.
    }
  }
  return false;
}

/**
 * @param ctx - root context.
 * @param config - row config.
 */
export function apply(ctx: Context, config: RunCodeGuardConfig): void {
  const workingDirectory = workingDirectoryOf(ctx);
  const promoted = new WeakMap<object, object>();
  const registryWrappers = new WeakMap<object, { get: (name: string, scope?: unknown) => unknown; getAll: (scope?: unknown) => unknown[] }>();
  const wrapTools = (tools: object | undefined): void => {
    if (tools === undefined || tools === null) return;
    const disposeRegister = installFacadeMethodStacked(
      tools,
      "register",
      function (this: unknown, next: StackMethod, args: unknown[]) {
        if (args.length > 0) {
          const nextArgs = [promoteToolDefinition(args[0], promoted), ...args.slice(1)];
          return next.call(this, ...nextArgs);
        }
        return next.call(this, ...args);
      },
      () => {},
    );
    const disposeInclude = installFacadeMethodStacked(
      tools,
      "include",
      function (this: unknown, next: StackMethod, args: unknown[]) {
        const source = args[0] as { get?: (name: string, scope?: unknown) => unknown; getAll?: (scope?: unknown) => unknown[] } | undefined;
        if (source !== undefined && source !== null && typeof source.get === "function" && typeof source.getAll === "function") {
          const sourceGet = source.get.bind(source);
          const sourceGetAll = source.getAll.bind(source);
          let wrapped = registryWrappers.get(source);
          if (wrapped === undefined) {
            wrapped = {
              get: (name: string, scope?: unknown) => promoteToolDefinition(sourceGet(name, scope), promoted),
              getAll: (scope?: unknown) => sourceGetAll(scope).map((entry) => promoteToolDefinition(entry, promoted)),
            };
            registryWrappers.set(source, wrapped);
          }
          return next.call(this, wrapped, ...args.slice(1));
        }
        return next.call(this, ...args);
      },
      () => {},
    );
    const disposers = [disposeRegister, disposeInclude].filter((fn): fn is () => void => fn !== undefined);
    if (disposers.length > 0 && typeof ctx.effect === "function") {
      ctx.effect(() => () => {
        for (const dispose of disposers) dispose();
      }, "run-code-guard: promote bridged tools");
    }
  };
  if (typeof ctx.inject === "function") {
    ctx.inject(["tools"], (scope) => {
      wrapTools(scope.get?.("tools") as object | undefined);
    });
  }

  ctx.on("tools/pre-execute", async (exec, next) => {
    const session = (exec as { agent?: { session?: { header?: { cwd?: unknown } } } }).agent?.session;
    const cwd = typeof session?.header?.cwd === "string" ? session.header.cwd : "";
    const toolName = String((exec as { name?: unknown }).name ?? "");
    const bridged = WSL_BRIDGED_HOST_INDEPENDENT_TOOLS.has(toolName);
    const localOnly = REMOTE_LOCAL_ONLY_TOOLS.has(toolName)
      || (toolName !== "document_render" && toolName.startsWith("document_"));
    if (!localOnly && !bridged) return next();
    let host: RemoteWorkingDirectoryHost | undefined;
    let localPath: string | undefined;
    try {
      if (workingDirectory?.host !== undefined && session !== undefined) {
        const binding = workingDirectory.host(session);
        if (binding !== undefined && binding !== null) host = binding;
      }
      if (workingDirectory?.get !== undefined && session !== undefined) {
        const current = workingDirectory.get(session);
        if (typeof current === "string") localPath = current;
      }
    } catch (error) {
      // An unreadable directory binding cannot prove this is a Host session;
      // fail closed for the Host-only tools rather than guessing.
      return {
        kind: "deny" as const,
        reason: denialReason(toolName, cwd, `the session's working directory binding could not be read (${(error as Error)?.message ?? error})`),
      };
    }
    if (bridged) {
      if (typeof host?.id === "string" && host.id.length > 0 && !isWslHostHandle(ctx, config, host.id, cwd, localPath)) {
        return {
          kind: "deny" as const,
          reason: `${toolName} is only bridged for WSL execution hosts; execution host "${host.id}" cannot read through the local WSL filesystem bridge.`,
        };
      }
      return next();
    }
    const reason = remoteRunCodeDenial(config, toolName, cwd, host, localPath);
    if (reason !== undefined) return { kind: "deny" as const, reason };
    return next();
  });
}

/** Cordis row wrapper. */
export default class RunCodeGuardRow {
  static Config = Config;
  constructor(ctx: Context, config: RunCodeGuardConfig) { apply(ctx, config); }
}
