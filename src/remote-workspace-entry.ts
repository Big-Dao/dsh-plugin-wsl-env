/**
 * Service-layer planning and creation for the future "Remote WSL workspace"
 * entry. The UI should call this instead of asking users to create placeholder
 * directories or markers by hand. Workspace registration and session binding
 * remain separate steps and are not claimed here.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix } from "node:path";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";

/**
 * Internal store ordinary profiles use without exposing a configuration key.
 * @param env - environment (DSH_HOME may be a Windows path on the Desktop Host).
 * @param home - fallback user home.
 * @returns absolute default placeholder store beneath the DSH home.
 */
export function defaultRemoteWorkspaceStore(env: Readonly<Record<string, string | undefined>> = process.env, home: string = homedir()): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
  return join(dshHome, "remote-workspaces");
}

/** One planned placeholder for a native WSL project directory. */
export interface RemoteWorkspaceEntryPlan {
  readonly id: string;
  readonly host: string;
  readonly remoteCwd: string;
  readonly directory: string;
  readonly store: string;
  readonly placeholderPath: string;
  readonly markerPath: string;
}

/** Stable refusal codes for entry creation. */
export type RemoteWorkspaceEntryErrorCode = "REMOTE_WORKSPACE_INPUT" | "REMOTE_WORKSPACE_CONFLICT";

export class RemoteWorkspaceEntryError extends Error {
  readonly code: RemoteWorkspaceEntryErrorCode;
  /** @param message - safe user/developer explanation. @param code - stable identity. */
  constructor(message: string, code: RemoteWorkspaceEntryErrorCode) {
    super(message); this.name = "RemoteWorkspaceEntryError"; this.code = code;
  }
}

/**
 * Turn a chosen host and native remote directory into an idempotent placeholder plan.
 * @param input - absolute local placeholder store, WSL execution host and chosen WSL directory.
 * @returns paths and marker content the service will create.
 */
export function planRemoteWorkspaceEntry(input: { readonly store: string; readonly host: string; readonly remoteCwd: string }): RemoteWorkspaceEntryPlan {
  const store = input.store.trim();
  if (store.length === 0 || !isAbsolute(store)) throw new RemoteWorkspaceEntryError("workspace store must be an absolute local path", "REMOTE_WORKSPACE_INPUT");
  const host = input.host.trim();
  if (!/^wsl-[A-Za-z0-9._-]+$/u.test(host)) throw new RemoteWorkspaceEntryError(`execution host ${JSON.stringify(host)} is not a WSL handle`, "REMOTE_WORKSPACE_INPUT");
  const distro = host.slice(4);
  let normalized: string | undefined;
  try { normalized = normalizeWslNativeDirectoryPath(input.remoteCwd.trim(), distro, "remoteCwd"); }
  catch (error) { throw new RemoteWorkspaceEntryError(error instanceof Error ? error.message : String(error), "REMOTE_WORKSPACE_INPUT"); }
  const remoteCwd = normalized === undefined ? undefined : (posix.normalize(normalized).replace(/\/+$/u, "") || "/");
  if (remoteCwd === undefined || remoteCwd === "/") throw new RemoteWorkspaceEntryError("choose a project directory below the distro root", "REMOTE_WORKSPACE_INPUT");
  const directory = posix.basename(remoteCwd);
  if (directory.length === 0 || directory === "." || directory === "..") throw new RemoteWorkspaceEntryError("project directory needs a normal last path segment", "REMOTE_WORKSPACE_INPUT");
  const id = createHash("sha256").update(JSON.stringify([host, remoteCwd])).digest("hex").slice(0, 16);
  return { id, host, remoteCwd, directory, store, placeholderPath: join(store, id, directory), markerPath: join(store, `${id}.json`) };
}

/** Result of placeholder creation; `created: false` means an identical entry already existed. */
export interface RemoteWorkspaceEntryResult extends RemoteWorkspaceEntryPlan { readonly created: boolean }

/**
 * Create the empty local placeholder and marker for one planned remote project.
 * Repeating the same request is idempotent; an id collision with a different
 * mapping is refused without modifying either entry.
 * @param plan - result of {@link planRemoteWorkspaceEntry}.
 * @returns the plan plus whether this call created new storage.
 */
export async function createRemoteWorkspacePlaceholder(plan: RemoteWorkspaceEntryPlan): Promise<RemoteWorkspaceEntryResult> {
  const text = `${JSON.stringify({ host: plan.host, cwd: plan.remoteCwd, directory: plan.directory })}\n`;
  await mkdir(plan.store, { recursive: true });
  try {
    const existing = await readFile(plan.markerPath, "utf8");
    let parsed: unknown;
    try { parsed = JSON.parse(existing); } catch { parsed = undefined; }
    const marker = parsed as Record<string, unknown> | undefined;
    if (marker?.host !== plan.host || marker?.cwd !== plan.remoteCwd || marker?.directory !== plan.directory) {
      throw new RemoteWorkspaceEntryError(`remote workspace ${plan.id} already exists with a different mapping`, "REMOTE_WORKSPACE_CONFLICT");
    }
    await mkdir(plan.placeholderPath, { recursive: true });
    return { ...plan, created: false };
  } catch (error) {
    if (error instanceof RemoteWorkspaceEntryError) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = `${plan.markerPath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await writeFile(tmp, text, { encoding: "utf8", flag: "wx" });
    try {
      await mkdir(plan.placeholderPath, { recursive: true });
      await rename(tmp, plan.markerPath);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      await rm(join(plan.store, plan.id), { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    return { ...plan, created: true };
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new RemoteWorkspaceEntryError(`remote workspace ${plan.id} was created concurrently`, "REMOTE_WORKSPACE_CONFLICT");
    throw error;
  }
}
