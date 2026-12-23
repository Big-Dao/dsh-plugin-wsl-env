import { isWslUnc, uncToPosix } from "./paths.js";
import { planRemoteWorkspaceEntry } from "./remote-workspace-entry.js";
export function planWorkspaceMigrations(input) {
    const candidates = [];
    const skipped = [];
    for (const workspace of input.workspaces) {
        const before = workspace.resources;
        const reject = (reason) => skipped.push({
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
        const host = `wsl-${parsed.distro}`;
        if (!input.availableHosts.has(host)) {
            reject(`execution host ${host} is not registered`);
            continue;
        }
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
        }
        catch (error) {
            reject(error instanceof Error ? error.message : String(error));
        }
    }
    return { candidates, skipped };
}
