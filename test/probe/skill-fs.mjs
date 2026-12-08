/**
 * Real-machine probe: the upstream skill-filesystem discovery sequence against
 * the plugin's composed `ctx.fs`, for every local skill root a WSL session scans.
 *
 * For each root it does what `@deepseek-ai/dsh-skill-filesystem` does: resolve
 * the root, list it, take an entry's `displayPath`, append `SKILL.md` with the
 * HOST's `path.join`, resolve that again, stat it as a file and read it. The
 * win32 join is applied on every platform so the Windows-host shape
 * (`\home\andy\…\SKILL.md`, drive-less) is exercised wherever the probe runs;
 * that shape skipped every user and project root before 2026-12-08.
 *
 * Exit status is the verdict: 0 every leg PASS, 1 any leg FAIL. Run it from
 * inside the distro through test/probe/skills.sh (the suite's entry), or
 * directly:
 *
 *   node test/probe/skill-fs.mjs
 */
import { mkdirSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 as pathWin32 } from "node:path";
import { pathToFileURL } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import Include from "@deepseek-ai/cordis-plugin-include";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import { WslFileSystem } from "../../lib/index.js";

const ROW = "@deepseek-ai/dsh-plugin-wsl-env/fs";
const DISTRO = process.env.DSH_WSL_ENV_DISTRO ?? "ubuntu";
// The Windows home as a drive path (`C:\Users\<user>`), derived from
// probe-env.sh's `/mnt/c/Users/<user>` form; empty when no home is named.
const WIN_HOME = process.env.DSH_WSL_ENV_WIN_HOME ?? "";
const REPO = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const WORKSPACE = `\\\\wsl.localhost\\${DISTRO}${REPO.replaceAll("/", "\\")}`;

const sandboxPolicyStub = {
  name: "sandbox-policy",
  inject: [],
  /** @param {Context} ctx - the plugin's context. */
  apply(ctx) {
    ctx.provide("sandboxPolicy", {
      defaultMode: "workspace-write",
      workspaceRoot: WORKSPACE,
      resolve: () => ({ mode: "workspace-write", workspaceRoot: WORKSPACE }),
    });
  },
};

let failures = 0;

/**
 * Run one leg and record its verdict.
 * @param {string} name - the leg's name.
 * @param {() => Promise<string>} fn - the leg; returns its one-line detail.
 */
async function leg(name, fn) {
  try {
    console.log(`PASS  ${name}: ${await fn()}`);
  } catch (error) {
    failures += 1;
    const thrown = /** @type {{ code?: string, message?: string }} */ (error);
    console.log(`FAIL  ${name}: ${thrown?.code ?? ""} ${thrown?.message ?? error}`.trim());
  }
}

/**
 * `/mnt/c/Users/x` -> `C:\Users\x`.
 * @param {string} posix - the mounted Windows home.
 * @returns {string} the drive path.
 */
function toDrive(posix) {
  const m = /^\/mnt\/([a-z])(\/.*)$/i.exec(posix);
  if (m === null) throw new Error(`not a drive mount: ${posix}`);
  return `${m[1]?.toUpperCase()}:${m[2]?.replaceAll("/", "\\") ?? ""}`;
}

/**
 * The upstream sequence for one root: resolve, list, join the first directory
 * entry's displayPath with the host join, re-resolve, stat, read.
 * @param {import("@deepseek-ai/dsh-fs").FileSystem} fs - the composed filesystem.
 * @param {string} root - the root as the provider spells it.
 * @returns {Promise<string>} what the leg observed.
 */
async function discover(fs, root) {
  const target = await fs.resolve(root);
  const entries = await fs.listDir(target).catch((error) => {
    if (error?.code === "FS_NOT_FOUND" || error?.code === "FS_NOT_DIRECTORY") return [];
    throw error;
  });
  const dir = entries.find((e) => e.type === "directory");
  if (dir === undefined) return `0 entries under ${target.displayPath}`;
  const joined = pathWin32.join(dir.target.displayPath, "SKILL.md");
  const file = await fs.resolve(joined);
  const info = await fs.stat(file);
  if (info?.type !== "file") throw new Error(`stat(${joined}) is ${info?.type ?? "absent"}, not a file`);
  const text = await fs.readText(file);
  const name = /^name:\s*(\S+)/m.exec(text)?.[1];
  if (name === undefined) throw new Error(`no frontmatter name in ${file.displayPath}`);
  return `${entries.length} entries; read ${name} via ${joined}`;
}

// A project-level skill inside the checkout, so the project legs have
// something to find; planted before the boot and removed on ANY exit.
const probeSkill = join(REPO, ".agents", "skills", "skill-fs-probe");
mkdirSync(join(REPO, ".agents", "skills"), { recursive: true });
mkdirSync(probeSkill, { recursive: true });
await writeFile(join(probeSkill, "SKILL.md"), "---\nname: skill-fs-probe\ndescription: \"Temporary probe skill; safe to delete.\"\n---\n\nProbe body.\n");
process.on("exit", () => { rmSync(probeSkill, { recursive: true, force: true }); });

const root = await mkdtemp(join(tmpdir(), "dsh-wsl-env-skillfs-"));
try {
  const configPath = join(root, "cordis.yml");
  await writeFile(configPath, [`- name: '${ROW}'`, "  config:", `    distro: ${DISTRO}`, "    sandbox: true", ""].join("\n"));
  const context = new Context();
  context.baseUrl = pathToFileURL(root).href + "/";
  await context.plugin(sandboxPolicyStub);
  await context.plugin(Loader);
  context.loader.builtins.include = Include;
  const importModule = async (/** @type {string} */ specifier) => {
    if (specifier === ROW) return WslFileSystem;
    if (specifier === "sandbox-policy") return sandboxPolicyStub;
    throw new Error(`unexpected Loader import: ${specifier}`);
  };
  context.loader.internal = /** @type {NonNullable<Loader["internal"]>} */ (/** @type {unknown} */ ({ version: "v2", import: importModule }));
  await context.loader.create({ name: "cordis:include", config: { path: pathToFileURL(configPath).href } });
  await context.loader.await();
  const fs = /** @type {import("@deepseek-ai/dsh-fs").FileSystem} */ (context.fs);
  console.log(`ctx.fs: ${fs?.constructor?.name}; distro: ${DISTRO}`);

  await leg("project .agents/skills (POSIX root)", () => discover(fs, `${REPO}/.agents/skills`));
  await leg("project .agents/skills (UNC root)", () => discover(fs, `${WORKSPACE}\\.agents\\skills`));
  await leg("user ~/.dsh/skills (drive root; empty is fine)", async () => {
    if (WIN_HOME === "") return "skipped: no Windows home named";
    return discover(fs, `${toDrive(WIN_HOME)}\\.dsh\\skills`);
  });
  await leg("user ~/.agents/skills (drive root)", async () => {
    if (WIN_HOME === "") return "skipped: no Windows home named";
    return discover(fs, `${toDrive(WIN_HOME)}\\.agents\\skills`);
  });
  await leg("an absent root refuses with FS_NOT_FOUND (upstream reads that as empty)", async () => {
    const t = await fs.resolve(`${REPO}/.dsh/skills`);
    try {
      await fs.listDir(t);
    } catch (error) {
      const code = /** @type {{ code?: string }} */ (error)?.code;
      if (code === "FS_NOT_FOUND" || code === "FS_NOT_DIRECTORY") return `${code} for ${t.displayPath}`;
      throw error;
    }
    throw new Error(`listDir on ${t.displayPath} did not refuse`);
  });
} finally {
  await rm(root, { recursive: true, force: true });
  const { sharedAgent } = await import("../../lib/agent-shared.js");
  await sharedAgent(DISTRO).close().catch(() => {});
}

console.log(failures === 0 ? "RESULT: all legs passed" : `RESULT: ${failures} leg(s) failed`);
process.exit(failures === 0 ? 0 : 1);
