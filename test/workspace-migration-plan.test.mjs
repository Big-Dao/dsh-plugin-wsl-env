import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { planWorkspaceMigrations } from "../lib/workspace-migration-plan.js";

const STORE = join("/tmp", "wsl-migration-store");
const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";
/** @param {string} path @returns {Array<import("../lib/workspace-migration-state.js").WorkspaceMigrationResource>} */
const dir = (path) => [{ kind: "dir", path }];

test("plans one-directory WSL UNC workspaces and skips everything else", () => {
  const result = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu"]),
    workspaces: [
      { workspaceId: "wsl", environmentId: "env-1", title: "project", resources: dir(UNC) },
      { workspaceId: "multi", environmentId: "env-2", title: "multi", resources: [...dir(UNC), ...dir("C:\\work")] },
      { workspaceId: "root", environmentId: "env-3", title: "root", resources: dir("\\\\wsl.localhost\\Ubuntu\\") },
      { workspaceId: "host", environmentId: "env-4", title: "host", resources: dir("C:\\work") },
      { workspaceId: "missing", environmentId: "env-5", title: "missing", resources: dir("\\\\wsl.localhost\\Debian\\home\\u\\p") },
    ],
  });
  assert.equal(result.candidates.length, 1);
  const [candidate] = result.candidates;
  assert.ok(candidate);
  assert.equal(candidate.workspaceId, "wsl");
  assert.equal(candidate.host, "wsl-Ubuntu");
  assert.equal(candidate.remoteCwd, "/home/u/project");
  assert.equal(candidate.plan.placeholderPath, join(STORE, candidate.plan.id, "project"));
  assert.deepEqual(result.skipped.map((entry) => entry.workspaceId).sort(), ["host", "missing", "multi", "root"]);
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "multi" && /one directory/u.test(entry.reason)));
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "root"));
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "missing" && /wsl-Debian/u.test(entry.reason)));
});
