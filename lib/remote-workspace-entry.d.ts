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
export declare class RemoteWorkspaceEntryError extends Error {
    readonly code: RemoteWorkspaceEntryErrorCode;
    /** @param message - safe user/developer explanation. @param code - stable identity. */
    constructor(message: string, code: RemoteWorkspaceEntryErrorCode);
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
export declare function planRemoteWorkspaceEntry(input: {
    readonly store: string;
    readonly host: string;
    readonly remoteCwd: string;
    readonly distro?: string;
}): RemoteWorkspaceEntryPlan;
/** Result of placeholder creation; `created: false` means an identical entry already existed. */
export interface RemoteWorkspaceEntryResult extends RemoteWorkspaceEntryPlan {
    readonly created: boolean;
}
/**
 * Create the empty local placeholder and marker for one planned remote project.
 * Repeating the same request is idempotent; an id collision with a different
 * mapping is refused without modifying either entry.
 * @param plan - result of {@link planRemoteWorkspaceEntry}.
 * @returns the plan plus whether this call created new storage.
 */
export declare function createRemoteWorkspacePlaceholder(plan: RemoteWorkspaceEntryPlan): Promise<RemoteWorkspaceEntryResult>;
