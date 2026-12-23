import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { planWorkspaceMigrations } from "../lib/workspace-migration-plan.js";

const STORE = join("/tmp", "wsl-migration-store");
const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";
/** @param {string} path @returns {Array<import("../lib/workspace-migration-state.js").WorkspaceMigrationResource>} */
const dir = (path) => [{ kind: "dir", path }];

test("plans one-directory WSL UNC workspaces and records only WSL-related skips", () => {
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
  assert.deepEqual(result.skipped.map((entry) => entry.workspaceId).sort(), ["missing", "multi", "root"]);
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "multi" && /one directory/u.test(entry.reason)));
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "root"));
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "missing" && /wsl-Debian/u.test(entry.reason)));
  assert.deepEqual(result.notApplicable, ["host"], "a Windows-only workspace is not recorded as skipped");
});

test("ordinary Windows single- and multi-directory workspaces are notApplicable", () => {
  const result = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu"]),
    workspaces: [
      { workspaceId: "single", environmentId: "env-1", title: "single", resources: dir("C:\\work") },
      { workspaceId: "multi", environmentId: "env-2", title: "multi", resources: [...dir("C:\\work"), ...dir("D:\\other")] },
      { workspaceId: "empty", environmentId: "env-3", title: "empty", resources: [] },
    ],
  });
  assert.equal(result.candidates.length, 0);
  assert.deepEqual(result.skipped, [], "no ordinary workspace is reported as skipped");
  assert.deepEqual(result.notApplicable.sort(), ["empty", "multi", "single"]);
});

test("a multi-directory workspace that contains a WSL UNC directory is still skipped", () => {
  const result = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu"]),
    workspaces: [
      { workspaceId: "mixed", environmentId: "env-1", title: "mixed", resources: [...dir("C:\\work"), ...dir(UNC)] },
    ],
  });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.notApplicable, []);
  assert.deepEqual(result.skipped.map((entry) => entry.workspaceId), ["mixed"]);
});

test("WSL host handles resolve case-insensitively to the registered canonical handle", () => {
  const lowerUnc = "\\\\wsl.localhost\\ubuntu\\home\\u\\project";
  const result = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu"]),
    workspaces: [
      { workspaceId: "ws-1", environmentId: "env-1", title: "project", resources: dir(lowerUnc) },
    ],
  });
  assert.equal(result.skipped.length, 0, "a lowercase distro is not skipped");
  const [candidate] = result.candidates;
  assert.ok(candidate);
  assert.equal(candidate.host, "wsl-Ubuntu", "the planner emits the registered canonical handle");
  assert.equal(candidate.plan.host, "wsl-Ubuntu");
  assert.equal(candidate.remoteCwd, "/home/u/project");
});

test("an exact spelling wins over another case variant, and ambiguity is an explicit skip", () => {
  const exact = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu", "wsl-ubuntu"]),
    workspaces: [
      { workspaceId: "ws-1", environmentId: "env-1", title: "project", resources: dir(UNC) },
    ],
  });
  assert.equal(exact.skipped.length, 0);
  assert.equal(exact.candidates[0]?.host, "wsl-Ubuntu");

  const ambiguous = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu", "wsl-ubuntu"]),
    workspaces: [
      { workspaceId: "ws-2", environmentId: "env-2", title: "project", resources: dir("\\\\wsl.localhost\\UBUNTU\\home\\u\\project") },
    ],
  });
  assert.deepEqual(ambiguous.candidates, []);
  assert.deepEqual(ambiguous.skipped.map((entry) => entry.workspaceId), ["ws-2"]);
  assert.match(ambiguous.skipped[0]?.reason ?? "", /more than one registered handle/u);
  assert.match(ambiguous.skipped[0]?.reason ?? "", /wsl-Ubuntu/u);
  assert.match(ambiguous.skipped[0]?.reason ?? "", /wsl-ubuntu/u);
});
