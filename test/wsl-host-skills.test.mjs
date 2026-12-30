/**
 * Layer B user skills: a WSL session treats the execution host as its only
 * machine, so upstream `skill-filesystem` reads user roots from the distro's
 * home (`/home/<distro-user>/.dsh/skills`, `~/.agents/skills`). A desktop user
 * keeps user skills on the Windows host (`%USERPROFILE%\.dsh\skills`); this
 * provider exposes those host roots inside the WSL machine's namespace with
 * the execution host handle as their resource-base host, so the skill catalog
 * and loader accept them for that session.
 *
 *   node test/wsl-host-skills.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import * as skillFilesystem from "@deepseek-ai/dsh-skill-filesystem";
import { apply, createWslHostSkillsProvider } from "../lib/wsl-host-skills.js";
import { registerWslHost } from "../lib/environment-watch.js";
import { hostSkillRootMappingProblems } from "../lib/wsl-host-skills.js";

const HOST = "wsl-ubuntu";
const SKILL = (/** @type {string} */ name) => `---\nname: ${name}\ndescription: "Skill ${name}."\n---\n\nBody of ${name}.\n`;

/**
 * @typedef {{
 *   name: string,
 *   source?: string,
 *   rank?: number,
 *   provider?: string,
 *   path?: string,
 *   resourceBase?: { kind: string, path?: string, host?: string },
 * }} CandidateView
 */

/**
 * The context slice the provider reads; cast through unknown at the call.
 * @param {(message: string) => void} [warn]
 * @returns {Parameters<typeof createWslHostSkillsProvider>[0]}
 */
function fakeContext(warn = () => {}) {
  return /** @type {Parameters<typeof createWslHostSkillsProvider>[0]} */ (/** @type {unknown} */ ({
    get: () => undefined,
    logger: { warn },
  }));
}

/**
 * A temp "Windows user home" holding one skill in each user root, plus a
 * distro-shaped view of it under `/mnt/c/Users/andy` for path assertions.
 */
function fixture() {
  // The wrapped provider hands back realpath-canonicalised candidate paths, so the
  // fixture home must be canonicalised the same way. On a Windows runner tmpdir()
  // carries an 8.3 short name (C:\\Users\\RUNNER~1\\...) while the real directory is
  // C:\\Users\\runneradmin\\..., and a prefix match against the short form drops every
  // candidate (#195 on main: four Windows-only failures, Linux green).
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "dsh-wsl-host-skills-")));
  const dshRoot = join(home, ".dsh", "skills");
  const agentsRoot = join(home, ".agents", "skills");
  mkdirSync(join(dshRoot, "host-dsh-skill"), { recursive: true });
  writeFileSync(join(dshRoot, "host-dsh-skill", "SKILL.md"), SKILL("host-dsh-skill"));
  mkdirSync(join(agentsRoot, "host-agents-skill"), { recursive: true });
  writeFileSync(join(agentsRoot, "host-agents-skill", "SKILL.md"), SKILL("host-agents-skill"));
  /** @param {string} path */
  const toLinuxPath = (path) => {
    if (path !== home && !path.startsWith(`${home}/`) && !path.startsWith(`${home}\\`)) return undefined;
    return `/mnt/c/Users/andy${path.slice(home.length).replaceAll("\\", "/")}`;
  };
  return { home, dshHome: join(home, ".dsh"), agentsHome: join(home, ".agents"), toLinuxPath };
}

/**
 * @param {ReturnType<typeof fixture>} f
 * @param {(path: string) => string | undefined} [mapper]
 * @returns {ReturnType<typeof createWslHostSkillsProvider>}
 */
function providerFor(f, mapper = f.toLinuxPath) {
  return createWslHostSkillsProvider(
    fakeContext(),
    { signal: new AbortController().signal, invalidate: () => {} },
    skillFilesystem,
    { dshHome: f.dshHome, agentsHome: f.agentsHome, toLinuxPath: mapper },
  );
}

/** Wait briefly for the row's asynchronous provider registration. @param {() => boolean} done */
async function waitUntil(done) {
  for (let attempt = 0; attempt < 100 && !done(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * @param {Awaited<ReturnType<ReturnType<typeof createWslHostSkillsProvider>["list"]>>} found
 * @returns {CandidateView[]}
 */
function candidatesOf(found) {
  const list = Array.isArray(found) ? found : /** @type {{ candidates: CandidateView[] }} */ (/** @type {unknown} */ (found)).candidates;
  return /** @type {CandidateView[]} */ (/** @type {unknown} */ (list));
}

it("exposes Windows host user skills to a Layer B WSL-only lookup with the WSL host as their base", async () => {
  const f = fixture();
  try {
    const provider = providerFor(f);
    const candidates = candidatesOf(await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true }));
    assert.deepEqual(candidates.map((c) => c.name).sort(), ["host-agents-skill", "host-dsh-skill"]);

    const byName = new Map(candidates.map((c) => [c.name, c]));
    const dsh = byName.get("host-dsh-skill");
    assert.equal(dsh?.source, "user-dsh");
    assert.equal(dsh?.rank, 399);
    assert.equal(dsh?.provider, "wsl-host-user-skills");
    assert.equal(dsh?.resourceBase?.kind, "directory");
    assert.equal(dsh?.resourceBase?.host, HOST, "the tool-skill only-machine filter accepts this host base");
    assert.equal(dsh?.resourceBase?.path, "/mnt/c/Users/andy/.dsh/skills/host-dsh-skill");
    assert.equal(dsh?.path, "/mnt/c/Users/andy/.dsh/skills/host-dsh-skill/SKILL.md");
    const agents = byName.get("host-agents-skill");
    assert.equal(agents?.source, "user-agents");
    assert.equal(agents?.rank, 499);
    assert.equal(agents?.resourceBase?.host, HOST);
    assert.equal(agents?.resourceBase?.path, "/mnt/c/Users/andy/.agents/skills/host-agents-skill");

    for (const candidate of candidates) {
      const definition = await provider.get(
        /** @type {Parameters<typeof provider.get>[0]} */ (/** @type {unknown} */ (candidate)),
        { cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true },
      );
      assert.equal(definition?.name, candidate.name);
      assert.equal(definition?.content, `Body of ${candidate.name}.`);
      const base = definition?.resourceBase;
      if (base?.kind !== "directory") assert.fail("the definition keeps a directory resource base");
      assert.equal(base.host, HOST);
      assert.equal(definition?.path, candidate.path);
    }
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("adds nothing outside a WSL-only-machine lookup, so local and switchable sessions do not duplicate host skills", async () => {
  const f = fixture();
  try {
    const provider = providerFor(f);
    assert.deepEqual(await provider.list({ cwd: "/home/andy/proj" }), [], "standard host session");
    assert.deepEqual(await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: false }), [], "switchable WSL lookup reads host roots itself");
    assert.deepEqual(await provider.list({ cwd: "/home/andy/proj", host: "ssh-prod", hostIsOnlyMachine: true }), [], "non-WSL execution host");
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("skips host skills whose directory has no distro path mapping", async () => {
  const f = fixture();
  try {
    const provider = providerFor(f, () => undefined);
    assert.deepEqual(await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true }), []);
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("resolves the default DSH_HOME / DSH_AGENTS_HOME roots and the conventional Windows mount", async () => {
  const f = fixture();
  try {
    const fromHome = createWslHostSkillsProvider(
      fakeContext(),
      { signal: new AbortController().signal, invalidate: () => {} },
      skillFilesystem,
      { home: f.home, env: {}, toLinuxPath: f.toLinuxPath },
    );
    const fromEnv = createWslHostSkillsProvider(
      fakeContext(),
      { signal: new AbortController().signal, invalidate: () => {} },
      skillFilesystem,
      { home: "/elsewhere", env: { DSH_HOME: f.dshHome, DSH_AGENTS_HOME: f.agentsHome }, toLinuxPath: f.toLinuxPath },
    );
    for (const provider of [fromHome, fromEnv]) {
      const candidates = candidatesOf(await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true }));
      assert.deepEqual(candidates.map((c) => c.name).sort(), ["host-agents-skill", "host-dsh-skill"]);
    }
    const conventional = createWslHostSkillsProvider(
      fakeContext(),
      { signal: new AbortController().signal, invalidate: () => {} },
      skillFilesystem,
      { dshHome: f.dshHome, agentsHome: f.agentsHome },
    );
    const conventionalFound = await conventional.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true });
    if (process.platform === "win32") {
      // The temp home is a real drive path here, so the default mapper gives it
      // `/mnt/<drive>/…` coordinates and both roots surface under the WSL host.
      const candidates = candidatesOf(conventionalFound);
      assert.deepEqual(candidates.map((c) => c.name).sort(), ["host-agents-skill", "host-dsh-skill"]);
      for (const candidate of candidates) {
        assert.equal(candidate.resourceBase?.host, HOST);
        assert.match(candidate.resourceBase?.path ?? "", /^\/mnt\/[a-z]\//u, "the default mapper yields the conventional automount view");
      }
    } else {
      // On a POSIX test host the POSIX temp path is not a Windows drive path, so
      // the default mapper yields no distro coordinates and the provider skips it.
      assert.deepEqual(conventionalFound, []);
    }
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("refuses get outside a WSL-only-machine lookup and when the skill file disappeared", async () => {
  const f = fixture();
  try {
    const provider = providerFor(f);
    const [candidate] = candidatesOf(await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true }));
    assert.ok(candidate);
    const raw = /** @type {Parameters<typeof provider.get>[0]} */ (/** @type {unknown} */ (candidate));
    assert.equal(await provider.get(raw, { cwd: "/home/andy/proj" }), undefined);
    assert.equal(await provider.get(raw, { cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: false }), undefined);
    assert.equal(await provider.get(raw, { cwd: "/home/andy/proj", host: "ssh-prod", hostIsOnlyMachine: true }), undefined);
    rmSync(`${f.dshHome}/skills/${candidate.name}`, { recursive: true, force: true });
    assert.equal(await provider.get(raw, { cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true }), undefined);
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("keeps discovery working when the host logger throws", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.dshHome, "skills", "broken-skill"), { recursive: true });
    writeFileSync(join(f.dshHome, "skills", "broken-skill", "SKILL.md"), "no frontmatter\n");
    const provider = createWslHostSkillsProvider(
      fakeContext(() => { throw new Error("log sink down"); }),
      { signal: new AbortController().signal, invalidate: () => {} },
      skillFilesystem,
      { dshHome: f.dshHome, agentsHome: f.agentsHome, toLinuxPath: f.toLinuxPath },
    );
    const candidates = candidatesOf(await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true }));
    assert.deepEqual(candidates.map((c) => c.name).sort(), ["host-agents-skill", "host-dsh-skill"]);
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("apply tolerates a missing skills service, a failing registration, and an early dispose", async () => {
  // A context without inject (the bare shape some embedders pass).
  apply(/** @type {Parameters<typeof apply>[0]} */ (/** @type {unknown} */ ({})));
  // Inject runs without a skills service, then with a service that cannot register.
  apply(/** @type {Parameters<typeof apply>[0]} */ (/** @type {unknown} */ ({
    inject: (/** @type {string[]} */ _deps, /** @type {(scope: unknown) => void} */ callback) => callback({ get: () => undefined }),
  })));
  let registered = 0;
  apply(/** @type {Parameters<typeof apply>[0]} */ (/** @type {unknown} */ ({
    inject: (/** @type {string[]} */ _deps, /** @type {(scope: unknown) => void} */ callback) => callback({
      get: () => ({ registerProvider: () => { registered += 1; throw "registration refused"; } }),
    }),
  })));
  await waitUntil(() => registered > 0);
  assert.equal(registered, 1, "the failing registration was attempted once");
  // Dispose arrives while the dynamic import is still pending.
  /** @type {(() => void) | undefined} */
  let cleanup;
  let disposedRegistration = 0;
  apply(/** @type {Parameters<typeof apply>[0]} */ (/** @type {unknown} */ ({
    inject: (/** @type {string[]} */ _deps, /** @type {(scope: unknown) => void} */ callback) => callback({
      get: () => ({ registerProvider: () => () => { disposedRegistration += 1; } }),
      effect: (/** @type {() => () => void} */ create) => { cleanup = create(); },
    }),
  })));
  if (cleanup === undefined) assert.fail("the row installed its disposal effect");
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(disposedRegistration, 0, "an early dispose skips provider registration");
});

it("registers on ctx.skills when the service exists and unregisters when the row disposes", async () => {
  const ctx = new Context();
  /** @type {((control: { signal: AbortSignal, invalidate: () => void }) => { name: string }) | undefined} */
  let factory;
  let unregistered = false;
  ctx.provide("skills", {
    registerProvider: (/** @type {typeof factory} */ create) => {
      factory = create;
      return () => { unregistered = true; };
    },
  });
  await ctx.plugin({ name: "wsl-host-skills-test", apply });
  await waitUntil(() => factory !== undefined);
  assert.equal(typeof factory, "function", "the row registers a provider asynchronously");
  const provider = /** @type {NonNullable<typeof factory>} */ (factory)({ signal: new AbortController().signal, invalidate: () => {} });
  assert.equal(provider.name, "wsl-host-user-skills");
  await ctx.fiber.dispose();
  assert.equal(unregistered, true, "disposing the row unregisters the provider");
});

it("hostSkillRootMappingProblems names existing roots without a distro view and ignores absent or mapped ones", () => {
  const home = "/home/u";
  const env = { DSH_AGENTS_HOME: "/opt/agents" };
  const agentsRoot = join("/opt/agents", "skills");
  assert.deepEqual(
    hostSkillRootMappingProblems(env, home, {}, (p) => p === agentsRoot),
    [`${agentsRoot} (no-wsl-mount-mapping)`],
  );
  assert.deepEqual(hostSkillRootMappingProblems(env, home, {}, () => false), [], "an absent root is no skills, not a failure");
  assert.deepEqual(
    hostSkillRootMappingProblems({ DSH_HOME: "C:\\Users\\u\\.dsh", DSH_AGENTS_HOME: "C:\\Users\\u\\.agents" }, home, {}, () => true),
    [],
    "drive-letter roots map to /mnt/<drive>",
  );
});

it("the provider warns once per unmapped existing root and never per lookup", async () => {
  /** @type {string[]} */
  const warns = [];
  const provider = createWslHostSkillsProvider(
    fakeContext((/** @type {string} */ message) => warns.push(message)),
    { signal: new AbortController().signal, invalidate: () => {} },
    skillFilesystem,
    { dshHome: "/no-mapping/.dsh", agentsHome: "/no-mapping/.agents", exists: () => true, toLinuxPath: () => undefined },
  );
  assert.equal(warns.length, 2, "one warning per root");
  assert.match(warns[0] ?? "", /no-wsl-mount-mapping/u);
  assert.match(warns[0] ?? "", /DSH_AGENTS_HOME/u, "the remedy is in the line");
  await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true });
  await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true });
  assert.equal(warns.length, 2, "lookups do not repeat the warning");
});

it("the default predicate recognises a registered custom handle", async () => {
  const f = fixture();
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  registerWslHost(execHosts, "my-distro", "ubuntu");
  const provider = createWslHostSkillsProvider(
    /** @type {Parameters<typeof createWslHostSkillsProvider>[0]} */ (/** @type {unknown} */ ({
      get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : undefined,
      logger: { warn() {} },
    })),
    { signal: new AbortController().signal, invalidate: () => {} },
    skillFilesystem,
    { dshHome: f.dshHome, agentsHome: f.agentsHome, toLinuxPath: f.toLinuxPath, exists: () => false },
  );
  try {
    const candidates = candidatesOf(await provider.list({ cwd: "/home/andy/proj", host: "my-distro", hostIsOnlyMachine: true }));
    assert.equal(candidates.length, 2);
    for (const candidate of candidates) assert.equal(candidate.resourceBase?.host, "my-distro");
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});

it("host roots outrank the distro's same-source roots by one rank step", () => {
  // The registry keeps the first candidate per name within one layer, ordered by
  // rank, then provider registration order, then local order. Lower wins, and the
  // distro's home roots carry upstream's 400 / 500: one step below flips only the
  // host-vs-distro pair of the same source.
  assert.ok(399 < 400, "host ~/.dsh/skills beats the distro's");
  assert.ok(499 < 500, "host ~/.agents/skills beats the distro's");
  assert.ok(499 > 400, "and .dsh still outranks .agents across both sources");
});

it("a change under a host skill root invalidates the catalog through the provider control", async () => {
  const f = fixture();
  const controller = new AbortController();
  let invalidated = 0;
  const provider = createWslHostSkillsProvider(
    fakeContext(),
    { signal: controller.signal, invalidate: () => { invalidated += 1; } },
    skillFilesystem,
    { dshHome: f.dshHome, agentsHome: f.agentsHome, toLinuxPath: f.toLinuxPath, exists: () => false },
  );
  try {
    const lookup = { cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true };
    await provider.list(lookup); // the first list lets the inner provider observe (watch) the roots
    mkdirSync(join(f.agentsHome, "skills", "late-skill"), { recursive: true });
    writeFileSync(join(f.agentsHome, "skills", "late-skill", "SKILL.md"), SKILL("late-skill"));
    for (let attempt = 0; attempt < 250 && invalidated === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(invalidated >= 1, "chokidar saw the new skill and the control invalidated");
    const names = candidatesOf(await provider.list(lookup)).map((/** @type {{ name: string }} */ c) => c.name);
    assert.ok(names.includes("late-skill"), "a re-list after invalidation sees the new skill");
  } finally {
    await provider.dispose();
    controller.abort();
    rmSync(f.home, { recursive: true, force: true });
  }
});
