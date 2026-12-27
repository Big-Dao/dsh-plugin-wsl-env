/**
 * Assertion checks for the git spawn routing — the pure decision that sends
 * `workspace-changes`' git snapshot commands into the distro instead of
 * across the 9p share, plus the environment translation that keeps the
 * snapshot's private git environment (index, object store, alternates) in
 * distro coordinates. Mirrors `search-route.js`'s shape for the other
 * rewritten launch.
 *
 *   node test/git-route.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { DISTRO_GIT_SENTINEL, gitSpawnRewrite, isGitProgram, translateDiscoveryOutput, translateGitEnv, translateGitEnvValue } from "../lib/git-route.js";

const { check, runChecks } = createCheckHarness();

const WORKSPACE = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
const HOST_GIT = "C:\\Program Files\\Git\\cmd\\git.exe";

check("isGitProgram judges the program by its own name", () => {
  assert.equal(isGitProgram("git"), true);
  assert.equal(isGitProgram(HOST_GIT), true, "an absolute path to git.exe matches");
  assert.equal(isGitProgram("/usr/bin/git"), true);
  assert.equal(isGitProgram("GIT.EXE"), true, "the name is judged case-insensitively");
  assert.equal(isGitProgram("gitk"), false, "a longer name is not git");
  assert.equal(isGitProgram("grep"), false);
});

check("a distro workspace's git snapshot is rewritten into the distro's git", () => {
  const rewrite = gitSpawnRewrite({
    argv: [HOST_GIT, "status", "--porcelain", "-z"],
    cwd: WORKSPACE,
    wslPath: "C:\\Windows\\System32\\wsl.exe",
  });
  assert.ok(rewrite, "the distro workspace's git snapshot is rewritten");
  assert.equal(rewrite.distro, "ubuntu");
  assert.equal(rewrite.linuxCwd, "/home/andy/proj");
  assert.deepEqual(rewrite.wslArgv, [
    "C:\\Windows\\System32\\wsl.exe",
    "-d",
    "ubuntu",
    "--cd",
    "/home/andy/proj",
    "--exec",
    "git",
    "status",
    "--porcelain",
    "-z",
  ]);
  assert.deepEqual(rewrite.gitArgv, ["git", "status", "--porcelain", "-z"]);
});

check("the discovery flags stay on host git — their absolute output is UNC-shaped", () => {
  for (const flag of ["--show-toplevel", "--absolute-git-dir", "--git-path"]) {
    const rewrite = gitSpawnRewrite({ argv: ["git", "rev-parse", flag], cwd: WORKSPACE, wslPath: "wsl.exe" });
    assert.equal(rewrite, undefined, `${flag} prints absolute paths the caller resolves against the UNC world`);
  }
});

check("a sentinel discovery call routes and reports itself as discovery", () => {
  const rewrite = gitSpawnRewrite({ argv: [DISTRO_GIT_SENTINEL, "rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-path", "objects"], cwd: WORKSPACE, wslPath: "wsl.exe" });
  assert.ok(rewrite !== undefined, "the sentinel carries the guard's promise: everything routes");
  assert.equal(rewrite.discovery, true);
  assert.equal(rewrite.gitArgv[0], "git");
  assert.equal(rewrite.linuxCwd, "/home/andy/proj");
});

check("forceDiscovery routes Layer B discovery flags including --git-common-dir and --git-dir", () => {
  for (const flag of ["--show-toplevel", "--absolute-git-dir", "--git-path", "--git-common-dir", "--git-dir"]) {
    const rewrite = gitSpawnRewrite({ argv: [HOST_GIT, "rev-parse", flag], cwd: WORKSPACE, wslPath: "wsl.exe", forceDiscovery: true });
    assert.ok(rewrite !== undefined, `forceDiscovery must route ${flag}`);
    assert.equal(rewrite.discovery, true, `forceDiscovery must mark ${flag} as discovery`);
    assert.equal(rewrite.gitArgv[0], "git");
  }
  const status = gitSpawnRewrite({ argv: [HOST_GIT, "status"], cwd: WORKSPACE, wslPath: "wsl.exe", forceDiscovery: true });
  assert.ok(status !== undefined);
  assert.equal(status.discovery, false, "non-discovery subcommands stay discovery: false even with forceDiscovery");
  assert.equal(
    gitSpawnRewrite({ argv: [HOST_GIT, "rev-parse", "--show-toplevel"], cwd: WORKSPACE, wslPath: "wsl.exe" }),
    undefined,
    "Layer A (forceDiscovery omitted) stays unchanged",
  );
});

check("a sentinel snapshot call routes without the discovery flag", () => {
  const rewrite = gitSpawnRewrite({ argv: [DISTRO_GIT_SENTINEL, "ls-files", "-z"], cwd: WORKSPACE, wslPath: "wsl.exe" });
  assert.ok(rewrite !== undefined);
  assert.ok(!rewrite.discovery, "snapshot calls are not discovery, sentinel or not");
});

check("translateDiscoveryOutput rewrites absolute lines into UNC and keeps relative ones", () => {
  const stdout = Buffer.from("/home/andy/proj\n/home/andy/proj/.git\n.git/objects\n");
  const out = translateDiscoveryOutput("ubuntu", stdout).toString("utf8");
  assert.equal(out, "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\n\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\.git\n.git/objects\n");
});

check("translateDiscoveryOutput leaves non-path stdout untouched", () => {
  const stdout = Buffer.from("");
  assert.equal(translateDiscoveryOutput("ubuntu", stdout).length, 0);
  const relative = Buffer.from("objects\n");
  assert.equal(translateDiscoveryOutput("ubuntu", relative).toString("utf8"), "objects\n");
});

check("a spawn the decision does not name passes through untouched", () => {
  assert.equal(gitSpawnRewrite({ argv: ["git", "status"], cwd: "C:\\proj", wslPath: "wsl.exe" }), undefined);
  assert.equal(gitSpawnRewrite({ argv: ["git", "status"], cwd: undefined, wslPath: "wsl.exe" }), undefined);
  assert.equal(gitSpawnRewrite({ argv: ["node", "x"], cwd: WORKSPACE, wslPath: "wsl.exe" }), undefined);
  assert.equal(gitSpawnRewrite({ argv: undefined, cwd: WORKSPACE, wslPath: "wsl.exe" }), undefined);
});

check("translateGitEnv keeps the git hygiene flags and translates path-shaped values", () => {
  const { env, wslenv } = translateGitEnv({
    GIT_CONFIG_COUNT: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    LC_ALL: "C",
    GIT_INDEX_FILE: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\.git\\index",
    GIT_OBJECT_DIRECTORY: "C:\\Users\\andy\\AppData\\Local\\Temp\\scratch\\objects",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\.git\\objects",
  });
  assert.equal(env.GIT_CONFIG_COUNT, "0", "hygiene flags ride verbatim");
  assert.equal(env.GIT_INDEX_FILE, "/home/andy/proj/.git/index", "UNC identities map onto Linux paths");
  assert.equal(env.GIT_OBJECT_DIRECTORY, "/mnt/c/Users/andy/AppData/Local/Temp/scratch/objects", "drive scratch maps onto its mount");
  assert.equal(env.GIT_ALTERNATE_OBJECT_DIRECTORIES, "/home/andy/proj/.git/objects");
  assert.deepEqual(wslenv, ["GIT_CONFIG_COUNT", "GIT_TERMINAL_PROMPT", "GIT_OPTIONAL_LOCKS", "LC_ALL", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"], "GIT_* names and the pinned LC_ALL ride WSLENV");
  assert.equal(env.LC_ALL, "C", "LC_ALL is forwarded verbatim and imported into the distro");
});

check("a multi-directory list value is not skipped: Windows form folds onto the first drive, POSIX form rides verbatim", () => {
  assert.equal(
    translateGitEnvValue("/a:/b"),
    "/a:/b",
    "a POSIX-form colon list matches neither translator; a list would need split-translate-join",
  );
  assert.equal(
    translateGitEnvValue("C:\\a;D:\\b"),
    "/mnt/c/a;D:/b",
    "the single-value translation matches the first drive and folds the whole list onto its mount (no current caller sets a list)",
  );
});

check("an empty or absent environment translates to nothing to forward", () => {
  assert.deepEqual(translateGitEnv(undefined).wslenv, []);
  assert.deepEqual(translateGitEnv({}).env, {});
});

check("undefined GIT_* selectors are cleared, not WSLENV-named: wsl.exe would materialize them empty", () => {
  // The upstream worktree service's GIT_ENV hygiene map sets every selector
  // to undefined ("clear it"); an empty GIT_DIR reaching the distro is fatal
  // (`not a git repository: ''`), so the names must not ride WSLENV.
  const { env, wslenv } = translateGitEnv({
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    GIT_TERMINAL_PROMPT: "0",
  });
  assert.deepEqual(wslenv, ["GIT_TERMINAL_PROMPT"], "only the defined hygiene flag rides WSLENV");
  assert.equal(env.GIT_DIR, undefined, "the clearing survives in the env (Node omits it at spawn)");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});

check("only GIT_* names ride WSLENV: host variables must not leak into the distro", () => {
  const { env, wslenv } = translateGitEnv({ PATH: "C:\\Windows", GIT_DIR: "/home/andy/proj/.git", HOME: "C:\\Users\\andy" });
  assert.deepEqual(wslenv, ["GIT_DIR"], "the one-shot forwards exactly the names the agent path does");
  assert.equal(env.PATH, "C:\\Windows", "the copy keeps every key; WSLENV decides what crosses");
});

check("LC_ALL is the one non-GIT name forwarded across the relay", () => {
  const { env, wslenv } = translateGitEnv({ LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", LANG: "en_US.UTF-8" });
  assert.deepEqual(wslenv, ["LC_ALL", "GIT_TERMINAL_PROMPT"], "LC_ALL is WSLENV-named when defined; LANG keeps its old posture");
  assert.equal(env.LC_ALL, "C");
});

check("a routed git spawn refuses a GIT_* path that names another distro's UNC share", () => {
  assert.throws(
    () => translateGitEnv(
      { GIT_DIR: "\\\\wsl.localhost\\debian\\home\\you\\proj\\.git" },
      { distro: "ubuntu" },
    ),
    /another WSL distro.*ubuntu|belongs to another WSL distro/u,
    "a cross-distro UNC target must not be folded onto this distro's filesystem",
  );
  const same = translateGitEnv(
    { GIT_DIR: "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\.git" },
    { distro: "ubuntu" },
  );
  assert.equal(same.env.GIT_DIR, "/home/you/proj/.git");
  const drive = translateGitEnv(
    { GIT_OBJECT_DIRECTORY: "C:\\Temp\\scratch" },
    { distro: "ubuntu" },
  );
  assert.equal(drive.env.GIT_OBJECT_DIRECTORY, "/mnt/c/Temp/scratch", "a Windows drive target remains valid");
});

await runChecks("git-route");
