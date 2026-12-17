/**
 * Consumer-contract test: the REAL upstream `@deepseek-ai/dsh-skill-filesystem`
 * provider discovering skills through the plugin's `WslFileSystem`.
 *
 * Why this file exists: the byte-for-byte preset-row parity test proves the
 * provider is COMPOSED inside `preset-wsl`, and the fs tests prove the
 * substrate's own contract, but nothing stood in the consumer's place. On
 * 2026-12-08 that gap let a coordinate bug through: the provider re-joins a
 * listed entry's Linux `displayPath` with the host's `path.join` before
 * resolving `SKILL.md`, and `resolve()` refused the drive-less `\home\…` form
 * that join produces on Windows, so every user and project skill root was
 * skipped while the bundled (host-read) root kept working. This test boots the
 * actual provider against the actual filesystem over an in-memory distro tree
 * and asserts the candidates a session would see.
 *
 * The fake substrate is scripted at the agent seam (no wsl.exe); the provider
 * is the shipped package, unmodified.
 *
 *   node test/skill-filesystem.test.mjs
 */
import assert from "node:assert/strict";
import { it } from "node:test";
import { resolve as pathResolve } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { FileSystemSkillProvider } from "@deepseek-ai/dsh-skill-filesystem";
import { WslFileSystem } from "../lib/index.js";
import { FsTargetKey } from "@deepseek-ai/dsh-fs";
import { configureAgentBackend } from "../lib/native-agent.js";

const DISTRO = "ubuntu";
const PROJECT = "/home/andy/proj";

const SKILL = (/** @type {string} */ name) => `---\nname: ${name}\ndescription: "Skill ${name} for the consumer-contract test."\n---\n\nBody of ${name}.\n`;

/** An in-memory distro tree keyed by Linux path. */
const TREE = new Map([
  [`${PROJECT}/.git`, { type: "directory" }],
  [`${PROJECT}/.agents`, { type: "directory" }],
  [`${PROJECT}/.agents/skills`, { type: "directory" }],
  [`${PROJECT}/.agents/skills/probe-skill`, { type: "directory" }],
  [`${PROJECT}/.agents/skills/probe-skill/SKILL.md`, { type: "file", content: SKILL("probe-skill") }],
  ["/home/andy/.agents", { type: "directory" }],
  ["/home/andy/.agents/skills", { type: "directory" }],
  ["/home/andy/.agents/skills/user-skill", { type: "directory" }],
  ["/home/andy/.agents/skills/user-skill/SKILL.md", { type: "file", content: SKILL("user-skill") }],
  ["/home/andy/.dsh", { type: "directory" }],
  ["/home/andy/.dsh/skills", { type: "directory" }],
]);

/**
 * The drive a Windows host resolves a POSIX path against (`D:` on the GitHub
 * runner, `C:` on a desktop); the plugin maps `<drive>:\home\x` back to
 * `/mnt/<drive>/home/x`. Empty on a POSIX host, where nothing shifts.
 */
const HOST_MOUNT = /^([A-Za-z]):/.exec(pathResolve(PROJECT))?.[1]?.toLowerCase() ?? "";
const HOST_MOUNT_PREFIX = HOST_MOUNT === "" ? "" : `/mnt/${HOST_MOUNT}`;

/**
 * Undo that shift so the tree stays keyed by the distro spelling.
 * @param {string} linux - the coordinate the substrate was handed.
 * @returns {string} the tree key.
 */
const keyOf = (/** @type {string} */ linux) => (HOST_MOUNT_PREFIX === "" ? linux : linux.replace(/^\/mnt\/[a-z](?=\/)/i, ""));

const toTarget = (/** @type {string} */ linux) => ({ displayPath: linux, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${linux.replaceAll("/", "\\")}`) });

const substrate = {
  resolve: async (/** @type {string} */ linux) => toTarget(linux),
  stat: async (/** @type {{ displayPath: string }} */ target) => {
    const node = TREE.get(keyOf(target.displayPath));
    return node && { type: node.type, size: node.content?.length ?? 0 };
  },
  listDir: async (/** @type {{ displayPath: string }} */ target) => {
    const prefix = `${keyOf(target.displayPath)}/`;
    const names = new Set();
    for (const key of TREE.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (rest.length === 0 || rest.includes("/")) continue;
      names.add(rest);
    }
    return [...names].sort().map((name) => {
      const linux = `${target.displayPath}/${name}`;
      return { name, type: TREE.get(keyOf(linux))?.type ?? "other", target: toTarget(linux) };
    });
  },
  readText: async (/** @type {{ displayPath: string }} */ target) => {
    const node = TREE.get(keyOf(target.displayPath));
    if (node?.type !== "file") throw Object.assign(new Error(`not a file: ${target.displayPath}`), { code: "FS_NOT_REGULAR_FILE" });
    return node.content;
  },
};

/**
 * Boot the plugin fs over the scripted substrate (it provides `ctx.fs` itself),
 * and the real provider on the same context — the shape `preset-wsl` composes.
 * @returns {{ provider: FileSystemSkillProvider, fs: WslFileSystem, warns: string[] }} the provider, the filesystem it reads, and its captured warn lines.
 */
function boot() {
  configureAgentBackend("shell");
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: "workspace-write", resolve: () => ({ mode: "workspace-write", workspaceRoot: `${PROJECT}` }) });
  const fs = new WslFileSystem(ctx, WslFileSystem.Config({ distro: DISTRO, sandbox: true }));
  fs.agentSubstrate = async () => /** @type {Awaited<ReturnType<WslFileSystem["agentSubstrate"]>>} */ (/** @type {unknown} */ (substrate));
  const warns = /** @type {string[]} */ ([]);
  ctx.logger = /** @type {typeof ctx.logger} */ ({ ...ctx.logger, warn: (/** @type {string} */ line) => { warns.push(String(line)); } });
  const control = { invalidate: () => {}, signal: new AbortController().signal };
  const provider = new FileSystemSkillProvider(ctx, control, { watch: false, dshHome: "/home/andy/.dsh", agentsHome: "/home/andy/.agents" });
  return { provider, fs, warns };
}

it("the real skill-filesystem provider discovers project and user skills through the plugin fs", async () => {
  const { provider, warns } = boot();
  const found = await provider.list({ cwd: PROJECT });
  const observation = Array.isArray(found) ? { candidates: found, complete: true } : found;
  assert.equal(observation.complete, true, `no root may be skipped: ${warns.join(" | ")}`);
  assert.deepEqual(warns, [], "the consumer logs no skipped root");
  assert.deepEqual(
    observation.candidates.map((c) => `${c.name}@${c.source}`).sort(),
    ["probe-skill@project-agents", "user-skill@user-agents"],
  );
  for (const candidate of observation.candidates) {
    const definition = await provider.get(candidate, {});
    assert.equal(definition?.content, `Body of ${candidate.name}.`, `${candidate.name} loads its body through the same fs`);
  }
});

it("the candidate's instruction file is the entry the consumer re-resolved, and resolves once more", async () => {
  // The provider lists the root, joins each entry's displayPath with the HOST
  // `path.join`, resolves that again and records `processPath` of the result.
  // Whatever the host did to the spelling, the identity must come back whole:
  // this is the round trip that failed on Windows hosts. On a POSIX host
  // processPath answers the UNC identity; for a `/mnt/<drive>` project root on
  // Windows it answers the native drive spelling. Either must resolve again.
  //
  // On a Windows host the POSIX cwd resolves to `C:\home\andy\proj`, which
  // the filesystem maps to `/mnt/c/home/andy/proj` — the documented
  // project-root boundary (LIMITATIONS, "Bundled skills"). The expectation
  // follows the host: the round trip itself is what must hold on both.
  const projectLinux = (/** @type {string} */ rest) => `${HOST_MOUNT_PREFIX}/home/andy/proj${rest}`;
  const userLinux = (/** @type {string} */ rest) => `${HOST_MOUNT_PREFIX}/home/andy/.agents${rest}`;
  const uncOf = (/** @type {string} */ linux) => `\\\\wsl.localhost\\ubuntu${linux.replaceAll("/", "\\")}`;
  const processPathOf = (/** @type {string} */ linux) => {
    const driven = /^\/mnt\/([a-z])\/([\s\S]*)$/.exec(linux);
    const drive = driven?.[1];
    const rest = driven?.[2];
    if (drive === undefined || rest === undefined) return uncOf(linux);
    return `${drive.toUpperCase()}:\\${rest.replaceAll("/", "\\")}`;
  };
  const { provider, fs } = boot();
  const found = await provider.list({ cwd: PROJECT });
  const byName = new Map((Array.isArray(found) ? found : found.candidates).map((c) => [c.name, c]));
  assert.equal(byName.get("probe-skill")?.path, processPathOf(projectLinux("/.agents/skills/probe-skill/SKILL.md")));
  assert.equal(byName.get("user-skill")?.path, processPathOf(userLinux("/skills/user-skill/SKILL.md")));
  /** @type {[string, string][]} */
  const expected = [["probe-skill", projectLinux("/.agents/skills/probe-skill/SKILL.md")], ["user-skill", userLinux("/skills/user-skill/SKILL.md")]];
  for (const [name, linux] of expected) {
    const path = byName.get(name)?.path;
    assert.ok(path, `${name}: the candidate records its instruction file`);
    const again = await fs.resolve(path);
    assert.equal(again.displayPath, linux, `${name}: the recorded path resolves again to the same identity`);
  }
});
