#!/usr/bin/env bash
# Run the filesystem-substrate probe against a real distro: the full agent
# substrate stack — `WslAgent` over a real `wsl.exe` transport, `AgentSubstrate`
# on top — driving resolve, stat, reads, the write/edit orchestration with its
# guards, and the distro-native behaviours the unit suites can only fake or run
# under the local shell: reading through `/etc/os-release`'s symlink, a new
# file's 0600 publication mode, and mode preservation on overwrite.
#
# Like test/probe/watch.sh, this needs no harness boot: the substrate is a
# plain Node host process plus the resident agent, and `wsl.exe` is reachable
# from inside the distro through interop. Run it from inside the distro:
#
#   test/probe/substrate.sh

set -euo pipefail

# Shared preamble: PROBE_DIR/REPO_DIR, the distro (refused loudly when no host
# names one), and the fnm PATH fallback.
# shellcheck source=probe-env.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/probe-env.sh"
command -v node >/dev/null 2>&1 || { echo "substrate probe: node not found (fnm env not loaded?)" >&2; exit 1; }
command -v wsl.exe >/dev/null 2>&1 || { echo "substrate probe: wsl.exe not found (interop off?)" >&2; exit 1; }

export DSH_WSL_ENV_SUBSTRATE_REPO="$REPO_DIR"
# A scratch dir inside the checkout: the probe creates real files there.
mkdir -p "$REPO_DIR/test/probe/.scratch"
export DSH_WSL_ENV_SUBSTRATE_DIR="$(mktemp -d "$REPO_DIR/test/probe/.scratch/substrate.XXXXXX")"
FRESH_ROOT="$(mktemp -u "$REPO_DIR/test/probe/.scratch/substrate-fresh.XXXXXX")"
export FRESH_ROOT

JS="$(mktemp "$REPO_DIR/test/probe/.scratch/substrate-probe.XXXXXX.mjs")"
# Every path this probe creates is removed on ANY exit, not just the happy one.
trap 'rm -f "$JS"; rm -rf "$DSH_WSL_ENV_SUBSTRATE_DIR" "$FRESH_ROOT"' EXIT
cat >"$JS" <<'EOF'
import assert from "node:assert/strict";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const REPO = process.env.DSH_WSL_ENV_SUBSTRATE_REPO;
const { sharedAgent } = await import(`${REPO}/lib/agent-shared.js`);
const { AgentSubstrate } = await import(`${REPO}/lib/fs-substrate.js`);
const { makeCheck } = await import(`${process.env.DSH_WSL_ENV_PROBE_DIR}/check.mjs`);
const { check, summary } = makeCheck();

const distro = process.env.DSH_WSL_ENV_DISTRO; // probe-env.sh resolved it or refused
const root = process.env.DSH_WSL_ENV_SUBSTRATE_DIR;
const freshRoot = process.env.FRESH_ROOT;



const codeOf = (error) => (error && typeof error === "object" ? error.code : undefined);
const agent = sharedAgent(distro);
const sub = new AgentSubstrate({ agent, distro });

await check("the real wsl.exe transport answers the agent handshake", async () => {
  // Every later call rides this; a failure here is the transport's, and the
  // message names it.
  await agent.ping();
});

await check("resolve keeps the UNC identity and reads through /etc/os-release's symlink", async () => {
  const target = await sub.resolve("/etc/os-release");
  assert.ok(target.targetKey.startsWith("\\\\wsl.localhost\\"), `UNC identity: ${target.targetKey}`);
  // Both substrates derive the display from the canonical identity, so the
  // model sees the symlink's target (/usr/lib/os-release), as on the share.
  assert.ok(target.displayPath.endsWith("os-release"), `Linux display: ${target.displayPath}`);
  const text = await sub.readText(target);
  assert.match(text, /^(ID|NAME|PRETTY_NAME)=/m, "the distro's own file, read through its symlink");
});

await check("writeText publishes a new file at 0600 and preserves the mode on overwrite", async () => {
  const fresh = join(root, "fresh.txt");
  const created = await sub.writeText(await sub.resolve(fresh), "created\n", { createMode: 0o600 });
  assert.equal(created.operation, "create");
  assert.equal(statSync(fresh).mode & 0o777, 0o600, "the peer's POSIX publication mode, on a real distro");
  chmodSync(fresh, 0o604);
  const updated = await sub.writeText(await sub.resolve(fresh), "updated\n", { createMode: 0o600 });
  assert.equal(updated.operation, "update");
  assert.equal(updated.before, "created\n");
  assert.equal(statSync(fresh).mode & 0o777, 0o604, "overwrite keeps the original bits");
});

await check("editText round-trips CRLF on ext4 and refuses a stale version", async () => {
  const path = join(root, "crlf.txt");
  const target = await sub.resolve(path);
  await sub.writeText(target, "alpha\r\nbeta\r\n", { createMode: 0o600 });
  const outcome = await sub.editText(target, { oldString: "beta", newString: "gamma" }, undefined);
  assert.equal(outcome.after, "alpha\ngamma\n");
  assert.equal(readFileSync(path, "utf8"), "alpha\r\ngamma\r\n");
  await assert.rejects(
    sub.editText(target, { oldString: "gamma", newString: "delta" }, { version: "bogus" }),
    (error) => codeOf(error) === "FS_STALE_VERSION",
  );
});

await check("a guarded create refuses an existing file without touching it", async () => {
  const path = join(root, "observed.txt");
  const target = await sub.resolve(path);
  await sub.writeText(target, "keep\n", { createMode: 0o600 });
  await assert.rejects(
    sub.writeText(target, "nope\n", { createMode: 0o600, expected: { kind: "createIfAbsent" } }),
    (error) => codeOf(error) === "FS_NOT_OBSERVED",
  );
  assert.equal(readFileSync(path, "utf8"), "keep\n");
});

await check("listDir walks a real tree with native symlink identities", async () => {
  const rows = await sub.listDir(await sub.resolve(root));
  const names = rows.map((row) => row.name);
  assert.ok(names.includes("fresh.txt") && names.includes("crlf.txt") && names.includes("observed.txt"), JSON.stringify(names));
  assert.ok(rows.every((row) => row.target.targetKey.startsWith("\\\\wsl.localhost\\")));
});

// Stage two: the confined resident. The profile is the command path's read-only
// base plus the workspace bind — what a `workspace-write` policy grants. The argv
// comes from the production builder (`lib/bwrap.js`), which imports nothing, so
// this probe asserts the very command the provider hands its resident instead of
// a second copy of it that can drift.
const { AGENT_PRIVATE_RUN_DIR, bwrapArgvPrefix } = await import(`${REPO}/lib/bwrap.js`);
const { WslAgent } = await import(`${REPO}/lib/agent.js`);
const { DistroFs } = await import(`${REPO}/lib/fsio-agent.js`);
// The private run dir is part of the production profile since #148: the
// resident's tmpfs, named to the script through DSH_AGENT_RUN_DIR. Without it
// the script falls back on its own candidates, and a confined /run/user is
// read-only — the resident died at its handshake on the hosted gate from
// 2026-12-13 (blind) until the gate was unblinded on 2026-12-16.
const confined = new WslAgent({
  distro,
  scriptPath: `${REPO}/agent/wsl-agent.sh`,
  argvPrefix: bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: root, privateRunDir: AGENT_PRIVATE_RUN_DIR }),
});
const confinedFs = new DistroFs({ agent: confined, distro });

await check("a confined resident starts inside the bwrap profile", async () => {
  await confined.ping();
});

await check("kernel enforcement: a confined write inside the workspace lands, outside it is refused by the kernel", async () => {
  await confinedFs.writeFileAtomic(join(root, "confined.txt"), "inside\n", {});
  assert.equal(readFileSync(join(root, "confined.txt"), "utf8"), "inside\n");
  const outsidePath = "/usr/local/share/wsl-env-probe-must-not-exist.txt";
  await assert.rejects(
    confinedFs.writeFileAtomic(outsidePath, "nope\n", {}),
    (error) => codeOf(error) === "FS_SANDBOX_DENIED" && /[Rr]ead-only file system/.test(error.message),
    "the kernel's read-only mount refused what no host check had to catch",
  );
  assert.equal(statSync(outsidePath, { throwIfNoEntry: false }), undefined, "nothing was created");
});

await confined.close();

// WSL-305: the workspace root may not exist when the resident first spawns —
// a fresh distro's first write happens before anything created it, and bwrap
// refuses a missing bind source. The factory's prepare creates the root
// (`mkdir -p`) before bwrap runs; assert that absent-root spawn end to end.
const { confinedAgent } = await import(`${REPO}/lib/agent-confined.js`);
const fresh = confinedAgent({ distro, policy: { mode: "workspace-write", workspaceRoot: freshRoot } });
const freshFs = new DistroFs({ agent: fresh, distro });

await check("a confined resident starts with a workspace root that does not exist yet (WSL-305)", async () => {
  await freshFs.writeFileAtomic(join(freshRoot, "first.txt"), "first\n", {});
  assert.equal(readFileSync(join(freshRoot, "first.txt"), "utf8"), "first\n", "the mkdir -p ran before bwrap, so the write landed");
  await assert.rejects(
    freshFs.writeFileAtomic("/usr/local/share/wsl-env-probe-must-not-exist.txt", "nope\n", {}),
    (error) => codeOf(error) === "FS_SANDBOX_DENIED",
    "the created root is still fenced",
  );
});

await fresh.close();

await agent.close();
summary("substrate probe");
EOF

node "$JS"
