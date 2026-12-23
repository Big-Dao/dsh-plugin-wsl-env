import { isWslUnc, uncToPosix } from "./paths.js";
import { planRemoteWorkspaceEntry, type RemoteWorkspaceEntryPlan } from "./remote-workspace-entry.js";
import type { WorkspaceMigrationResource } from "./workspace-migration-state.js";
import { resolveWslHostHandle } from "./wsl-host-handle.js";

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

export function planWorkspaceMigrations(input: {
  readonly workspaces: readonly MigrationWorkspaceInput[];
  readonly store: string;
  readonly availableHosts: ReadonlySet<string>;
}): { candidates: MigrationCandidate[]; skipped: MigrationSkip[]; notApplicable: string[] } {
  const candidates: MigrationCandidate[] = [];
  const skipped: MigrationSkip[] = [];
  const notApplicable: string[] = [];
  for (const workspace of input.workspaces) {
    const before = workspace.resources;
    // A workspace that does not reference any WSL UNC directory at all is not
    // part of the Layer A migration population: it is not recorded, counted,
    // or reported by the doctor/panel. Only WSL-related workspaces (at least
    // one `\\wsl.localhost\...` or `\\wsl$\...` directory) are judged.
    if (!before.some((resource) => resource.kind === "dir" && isWslUnc(resource.path))) {
      notApplicable.push(workspace.workspaceId);
      continue;
    }
    const reject = (reason: string) => skipped.push({
      workspaceId: workspace.workspaceId,
      environmentId: workspace.environmentId,
      title: workspace.title,
      before,
      reason,
    });
    if (before.length !== 1) {
      reject(`expected one directory resource, found ${before.length}`);
      continue;
    }
    const resource = before[0];
    if (resource === undefined || resource.kind !== "dir") {
      reject("unsupported environment resource");
      continue;
    }
    if (!isWslUnc(resource.path)) {
      reject("not a WSL UNC directory");
      continue;
    }
    const parsed = uncToPosix(resource.path);
    if (parsed === undefined) {
      reject("WSL UNC path could not be parsed");
      continue;
    }
    const requestedHost = `wsl-${parsed.distro}`;
    const resolvedHost = resolveWslHostHandle(requestedHost, input.availableHosts);
    if (!resolvedHost.ok) {
      reject(resolvedHost.reason === "ambiguous"
        ? resolvedHost.message
        : `execution host ${requestedHost} is not registered`);
      continue;
    }
    const host = resolvedHost.handle;
    try {
      const plan = planRemoteWorkspaceEntry({ store: input.store, host, remoteCwd: parsed.linuxPath });
      candidates.push({
        workspaceId: workspace.workspaceId,
        environmentId: workspace.environmentId,
        title: workspace.title,
        before,
        host,
        remoteCwd: plan.remoteCwd,
        plan,
      });
    } catch (error) {
      reject(error instanceof Error ? error.message : String(error));
    }
  }
  return { candidates, skipped, notApplicable };
}
