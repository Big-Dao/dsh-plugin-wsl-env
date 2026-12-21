/**
 * B0 Layer B guard composition probe.
 *
 * Boots the real Cordis Context and real `@deepseek-ai/dsh-exec-host` registry,
 * mounts the compiled `exec-host-workspace-guard` plugin row, and exercises
 * its public `toolExecHosts.set()` interception. This composition scenario
 * disables the Layer B placeholder store explicitly so it keeps exercising
 * the Layer A WSL-UNC admission path; the default Layer B store's refusal
 * of Layer A WSL UNC workspaces is covered by test/exec-host-workspace.test.mjs.
 *
 *   node test/probe/exec-host-workspace-guard.mjs
 */
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";
import { environmentSnapshot, markConfinedWslEnvironment } from "../../lib/environment-watch.js";
import * as guardPlugin from "../../lib/exec-host-workspace-guard.js";
import { WslExecHostWorkspaceError } from "../../lib/exec-host-workspace-guard.js";

/** @param {() => boolean} ready @param {number} [limit] */
async function waitFor(ready, limit = 200) {
  for (let i = 0; i < limit; i += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("probe condition did not become ready");
}

const ctx = new Context();
ctx.plugin(ExecHostRegistry);
await waitFor(() => ctx.get("execHosts") !== undefined);
const execHosts = ctx.get("execHosts");
assert.ok(execHosts !== undefined, "real ExecHostRegistry is mounted");
const handle = execHosts.handle("wsl-ubuntu");
const unregister = execHosts.register({ handle, displayName: "Ubuntu" }, {
  open: async () => { throw new Error("transport open is not used by the workspace guard probe"); },
});
const unmark = markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
assert.deepEqual(environmentSnapshot(ctx).confinedHandles, ["wsl-ubuntu"]);

let workspace = "C:\\Users\\probe\\project";
/** @type {Array<{ session: unknown, target: unknown }>} */
const recorded = [];
const service = {
  /** @param {unknown} session @param {{ host: string, cwd: string } | undefined} target */
  async set(session, target) {
    recorded.push({ session, target });
    return target;
  },
};
ctx.provide("workingDirectory", { get: () => workspace });
ctx.provide("toolExecHosts", service);
const liveService = ctx.get("toolExecHosts");
assert.ok(liveService !== undefined, "test toolExecHosts service is visible");
const original = liveService.set;
ctx.plugin(guardPlugin, { remoteWorkspaceStore: "" });
await waitFor(() => liveService.set !== original);

const session = { id: "probe-session" };
await assert.rejects(
  () => liveService.set(session, { host: "wsl-ubuntu", cwd: "/home/probe/project" }),
  (/** @type {unknown} */ error) => error instanceof WslExecHostWorkspaceError && error.code === "WSL_WORKSPACE_REQUIRED",
);
assert.equal(recorded.length, 0, "the Windows workspace was refused before recording");
console.log("GUARD REFUSED WINDOWS WORKSPACE: PASS");

workspace = "\\\\wsl.localhost\\Ubuntu\\home\\probe\\project";
await liveService.set(session, { host: "wsl-ubuntu", cwd: "/home/probe/project" });
assert.equal(recorded.length, 1, "the aligned WSL workspace was recorded");
console.log("GUARD ACCEPTED WSL WORKSPACE: PASS");

await liveService.set(session, undefined);
assert.equal(recorded.length, 2, "clearing the selection to the local host stays allowed");
await liveService.set(session, { host: "build-host", cwd: "/srv/project" });
assert.equal(recorded.length, 3, "non-WSL execution hosts are outside this guard");
console.log("GUARD KEPT LOCAL AND NON-WSL PATHS: PASS");

await ctx.fiber.dispose();
unregister();
unmark();
console.log("EXEC HOST WORKSPACE GUARD PROBE: PASS");
