/**
 * Service-layer planning and creation for the future "Remote WSL workspace"
 * entry. The UI should call this instead of asking users to create placeholder
 * directories or markers by hand. Workspace registration and session binding
 * remain separate steps and are not claimed here.
 *
 * @module dsh-plugin-wsl-env/remote-workspace-entry
 */
import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { isAbsolute, join, posix, relative } from "node:path";
import { normalizeWslNativeDirectoryPath } from "./exec-host-workspace.js";

export { defaultRemoteWorkspaceStore } from "./remote-workspace-files.js";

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
 *   The distro comes by one of two paths: a non-empty `distro` is taken as given
 *   and the handle is not shape-checked (the route already admitted it against the
 *   registry, so a custom handle such as `my-distro` is vouched for); without one,
 *   the handle must follow the `wsl-<distro>` convention and the distro is its suffix.
 * @returns paths and marker content the service will create.
 */
export function planRemoteWorkspaceEntry(input: { readonly store: string; readonly host: string; readonly remoteCwd: string; readonly distro?: string }): RemoteWorkspaceEntryPlan {
  const store = input.store.trim();
  if (store.length === 0 || !isAbsolute(store)) throw new RemoteWorkspaceEntryError("workspace store must be an absolute local path", "REMOTE_WORKSPACE_INPUT");
  const host = input.host.trim();
  const given = input.distro?.trim() ?? "";
  let distro: string;
  if (given.length > 0) {
    distro = given;
  } else {
    if (!/^wsl-[A-Za-z0-9._-]+$/u.test(host)) throw new RemoteWorkspaceEntryError(`execution host ${JSON.stringify(host)} is not a WSL handle`, "REMOTE_WORKSPACE_INPUT");
    distro = host.slice(4);
  }
  let normalized: string | undefined;
  try { normalized = normalizeWslNativeDirectoryPath(input.remoteCwd.trim(), distro, "remoteCwd"); }
  catch (error) { throw new RemoteWorkspaceEntryError(error instanceof Error ? error.message : String(error), "REMOTE_WORKSPACE_INPUT"); }
  const remoteCwd = normalized === undefined ? undefined : (posix.normalize(normalized).replace(/\/+$/u, "") || "/");
  if (remoteCwd === undefined || remoteCwd === "/") throw new RemoteWorkspaceEntryError("choose a project directory below the distro root", "REMOTE_WORKSPACE_INPUT");
  const directory = posix.basename(remoteCwd);
  if (directory.length === 0 || directory === "." || directory === ".."
    || /[\u0000-\u001f<>:"/\\|?*]/u.test(directory)
    || /[. ]$/u.test(directory)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(directory)) {
    throw new RemoteWorkspaceEntryError("project directory needs a normal last path segment", "REMOTE_WORKSPACE_INPUT");
  }
  const id = createHash("sha256").update(JSON.stringify([host, remoteCwd])).digest("hex").slice(0, 16);
  const placeholderPath = join(store, id, directory);
  const rel = relative(store, placeholderPath);
  if (rel !== join(id, directory) || isAbsolute(rel) || rel === ".." || rel.startsWith("..")) {
    throw new RemoteWorkspaceEntryError("project directory cannot be represented safely inside the workspace store", "REMOTE_WORKSPACE_INPUT");
  }
  return { id, host, remoteCwd, directory, store, placeholderPath, markerPath: join(store, `${id}.json`) };
}

/** Result of placeholder creation; `created: false` means an identical entry already existed. */
export interface RemoteWorkspaceEntryResult extends RemoteWorkspaceEntryPlan { readonly created: boolean }

/**
 * Read the marker at `plan.markerPath`. Returns `false` when absent, `true`
 * when it matches the plan exactly, and throws on any conflicting or corrupt marker.
 */
async function readMatchingMarker(plan: RemoteWorkspaceEntryPlan): Promise<boolean> {
  let existing: string;
  try {
    existing = await readFile(plan.markerPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(existing); } catch { parsed = undefined; }
  const marker = parsed as Record<string, unknown> | undefined;
  if (marker?.host !== plan.host || marker?.cwd !== plan.remoteCwd || marker?.directory !== plan.directory) {
    throw new RemoteWorkspaceEntryError(`remote workspace ${plan.id} already exists with a different mapping`, "REMOTE_WORKSPACE_CONFLICT");
  }
  return true;
}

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
  if (await readMatchingMarker(plan)) {
    await mkdir(plan.placeholderPath, { recursive: true });
    return { ...plan, created: false };
  }
  const idDir = join(plan.store, plan.id);
  let createdIdDir = false;
  let createdPlaceholder = false;
  let published = false;
  const tmp = `${plan.markerPath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    try {
      await mkdir(idDir);
      createdIdDir = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    try {
      await mkdir(plan.placeholderPath);
      createdPlaceholder = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const st = await lstat(plan.placeholderPath).catch(() => undefined);
      if (st === undefined || !st.isDirectory()) {
        throw new RemoteWorkspaceEntryError(`remote workspace ${plan.id} was created concurrently`, "REMOTE_WORKSPACE_CONFLICT");
      }
    }
    await writeFile(tmp, text, { encoding: "utf8", flag: "wx" });
    try {
      await link(tmp, plan.markerPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
        await writeFile(plan.markerPath, text, { encoding: "utf8", flag: "wx" });
      } else {
        throw error;
      }
    }
    published = true;
    return { ...plan, created: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      if (await readMatchingMarker(plan)) {
        return { ...plan, created: false };
      }
      throw new RemoteWorkspaceEntryError(`remote workspace ${plan.id} was created concurrently`, "REMOTE_WORKSPACE_CONFLICT");
    }
    throw error;
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
    if (!published) {
      if (createdPlaceholder) await rmdir(plan.placeholderPath).catch(() => {});
      if (createdIdDir) await rmdir(idDir).catch(() => {});
    }
  }
}
