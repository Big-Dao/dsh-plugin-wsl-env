import { type RemoteWorkspaceEntryPlan } from "./remote-workspace-entry.js";
import type { WorkspaceMigrationResource } from "./workspace-migration-state.js";
export interface MigrationWorkspaceInput {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly title: string;
    readonly resources: readonly WorkspaceMigrationResource[];
}
export interface MigrationCandidate {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly title: string;
    readonly before: readonly WorkspaceMigrationResource[];
    readonly host: string;
    readonly remoteCwd: string;
    readonly plan: RemoteWorkspaceEntryPlan;
}
export interface MigrationSkip {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly title: string;
    readonly before: readonly WorkspaceMigrationResource[];
    readonly reason: string;
}
export declare function planWorkspaceMigrations(input: {
    readonly workspaces: readonly MigrationWorkspaceInput[];
    readonly store: string;
    readonly availableHosts: ReadonlySet<string>;
}): {
    candidates: MigrationCandidate[];
    skipped: MigrationSkip[];
    notApplicable: string[];
};
