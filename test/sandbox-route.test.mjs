/**
 * Which spawns carry a root-plane `bwrap` profile, and the argv they become
 * inside the distro — including the scratch grants a routed git snapshot needs.
 *
 * The shape this module matches is what `lib/sandbox-provider.js` returns for a
 * distro workspace: `["bwrap", …profile…, "--", program, …]`. The root
 * `subprocess` provider is the only thing that can launch it, so the routing
 * decision is pure, spawn-free and testable here — the same arrangement as
 * `git-route.js` and `search-route.js`.
 *
 * The scratch grants deserve their own note: a routed git snapshot keeps its
 * private index and object store in the caller's Windows temp directory, whose
 * distro spelling (`/mnt/c/…`) a `workspace-write` profile does not bind. The
 * environment names those paths, so the binds are inserted here — before the
 * profile's closing `--`, where bwrap still accepts options — and only the
 * directories of path-shaped `GIT_*` values are granted.
 *
 *   node test/sandbox-route.test.mjs
 */
import assert from "node:assert/strict";
import { bwrapProfileArgs } from "../lib/bwrap.js";
import { SANDBOX_DISTRO_ENV, isSandboxArgv, markSandboxProfileDistro, profileGrantsTemp, sandboxScratchBinds, sandboxSpawnRewrite } from "../lib/sandbox-route.js";
import { exitCodeFor, newTally, runCheck, summaryLine } from "./skip.mjs";

/** The distro workspace a routed spawn's cwd names. */
const UNC = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
/** The profile separator. */
const SEPARATOR = "--";

/** A profile-shaped argv as the sandbox provider returns it. */
const profile = () => ["bwrap", "--ro-bind", "/", "/", "--bind", "/home/andy/proj", "/home/andy/proj", SEPARATOR, "git", "status"];

/** The suite's totals. */
const tally = newTally();
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Defers one check.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);

check("a bwrap profile is recognised, another argv is not", () => {
  assert.equal(isSandboxArgv(profile()), true);
  assert.equal(isSandboxArgv(["git", "status"]), false, "a plain program is not a profile");
  assert.equal(isSandboxArgv(["/usr/bin/bwrap", "--ro-bind", "/", "/", SEPARATOR, "true"]), true, "an absolute bwrap path still matches");
  assert.equal(isSandboxArgv(["bwrap", "--ro-bind", "/", "/"]), false, "without the separator there is no caller argv");
  assert.equal(isSandboxArgv(undefined), false);
});

check("a routed spawn names the distro, the Linux cwd and both launch argv", () => {
  const route = sandboxSpawnRewrite({ argv: profile(), cwd: UNC, wslPath: "wsl.exe" });
  assert.ok(route, "the profile routes");
  assert.equal(route.distro, "ubuntu");
  assert.equal(route.linuxCwd, "/home/andy/proj");
  assert.deepEqual(route.argv, profile(), "no environment means no extra binds");
  assert.deepEqual(route.wslArgv, ["wsl.exe", "-d", "ubuntu", "--cd", "/home/andy/proj", "--exec", ...profile()]);
  assert.deepEqual(route.binds, []);
});

check("a host cwd or a plain argv does not route", () => {
  assert.equal(sandboxSpawnRewrite({ argv: profile(), cwd: "C:\\work", wslPath: "wsl.exe" }), undefined);
  assert.equal(sandboxSpawnRewrite({ argv: profile(), cwd: "/home/andy", wslPath: "wsl.exe" }), undefined);
  assert.equal(sandboxSpawnRewrite({ argv: ["git", "status"], cwd: UNC, wslPath: "wsl.exe" }), undefined);
  assert.equal(sandboxSpawnRewrite({ argv: undefined, cwd: UNC, wslPath: "wsl.exe" }), undefined);
});

check("a profile's distro provenance rejects a different launch distro and is stripped before execution", () => {
  const marked = markSandboxProfileDistro(profile(), "ubuntu");
  const route = sandboxSpawnRewrite({ argv: marked, cwd: UNC, wslPath: "wsl.exe" });
  assert.ok(route);
  assert.ok(!route.argv.includes("--setenv") && !route.argv.includes(SANDBOX_DISTRO_ENV), "the transport marker is stripped before bwrap runs");
  assert.deepEqual(route.argv, profile(), "the remaining argv is the original profile");
  assert.throws(
    () => sandboxSpawnRewrite({
      argv: marked,
      cwd: "\\\\wsl.localhost\\debian\\home\\andy\\proj",
      wslPath: "wsl.exe",
    }),
    /built for distro "ubuntu".*"debian"/s,
    "a profile checked in one distro must not run in another",
  );
});

check("whole-argument host coordinates in the program argv translate; data and profile args do not", () => {
  const route = sandboxSpawnRewrite({
    argv: ["bwrap", "--ro-bind", "/", "/", SEPARATOR,
      "git", "worktree", "add", "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\.agents\\worktrees\\wt",
      "C:\\Users\\you\\pool", "echo \\\\wsl.localhost\\ubuntu\\home", "C:\\a;D:\\b", "--git-dir=/x"],
    cwd: UNC,
    wslPath: "wsl.exe",
  });
  assert.ok(route);
  assert.deepEqual(route.argv, ["bwrap", "--ro-bind", "/", "/", SEPARATOR,
    "git", "worktree", "add", "/home/andy/proj/.agents/worktrees/wt",
    "/mnt/c/Users/you/pool", "echo \\\\wsl.localhost\\ubuntu\\home", "C:\\a;D:\\b", "--git-dir=/x"],
  "the worktree's UNC destination and a drive pool become Linux paths; a command string containing a UNC, a multi-value list, and a flag value pass through");
  assert.deepEqual(route.wslArgv.slice(-10), route.argv.slice(-10), "the one-shot launch carries the same translated program argv");
});

check("the git snapshot's scratch directories are bound before the separator", () => {
  const route = sandboxSpawnRewrite({
    argv: profile(),
    cwd: UNC,
    wslPath: "wsl.exe",
    env: {
      GIT_INDEX_FILE: "C:\\Users\\you\\AppData\\Local\\Temp\\dsh-git\\index-1\\index",
      GIT_OBJECT_DIRECTORY: "C:\\Users\\you\\AppData\\Local\\Temp\\dsh-git\\objects",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "C:\\Users\\you\\AppData\\Local\\Temp\\dsh-git\\objects",
      PATH: "C:\\Windows",
    },
  });
  assert.ok(route);
  assert.deepEqual(route.binds, [
    "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/index-1",
    "/mnt/c/Users/you/AppData/Local/Temp/dsh-git",
  ], "the index file's scratch directory and the object store's parent are granted, deduplicated");
  const separator = route.argv.indexOf(SEPARATOR);
  assert.deepEqual(route.argv.slice(separator - 6, separator), [
    "--bind", "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/index-1", "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/index-1",
    "--bind", "/mnt/c/Users/you/AppData/Local/Temp/dsh-git", "/mnt/c/Users/you/AppData/Local/Temp/dsh-git",
  ], "the binds sit before the profile's closing separator");
  assert.equal(route.argv.at(-1), "status", "the caller's argv still follows the separator");
  assert.deepEqual(route.env, {
    GIT_INDEX_FILE: "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/index-1/index",
    GIT_OBJECT_DIRECTORY: "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/objects",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "/mnt/c/Users/you/AppData/Local/Temp/dsh-git/objects",
  }, "only the path-shaped GIT_* names are translated");
  assert.deepEqual(route.wslenv, ["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]);
});

check("undefined GIT_* selectors stay out of WSLENV: wsl.exe would materialize them empty in the distro", () => {
  // The upstream worktree clears the repository selectors with undefined
  // values; GIT_DIR='' is fatal to git, so only defined names ride WSLENV.
  const route = sandboxSpawnRewrite({
    argv: profile(),
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_TERMINAL_PROMPT: "0" },
  });
  assert.ok(route);
  assert.deepEqual(route.wslenv, ["GIT_TERMINAL_PROMPT"]);
  assert.deepEqual(route.binds, [], "an unset selector grants no scratch directory");
  assert.equal(route.env.GIT_DIR, undefined, "the clearing survives for Node to omit at spawn");
});

check("UNC scratch values translate too, and multi-valued ones are skipped", () => {
  const binds = sandboxScratchBinds({
    GIT_INDEX_FILE: "\\\\wsl.localhost\\ubuntu\\tmp\\dsh\\index",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "C:\\a;C:\\b",
    OTHER: "C:\\ignored",
  });
  assert.deepEqual(binds, ["/tmp/dsh"], "the UNC scratch translates; the semicolon list is not a single path");
});

check("a value that is not a path is not translated and grants nothing", () => {
  assert.deepEqual(sandboxScratchBinds({ GIT_AUTHOR_NAME: "Ada", GIT_CONFIG_COUNT: "0" }), []);
  assert.deepEqual(sandboxScratchBinds(undefined), []);
  assert.deepEqual(sandboxScratchBinds({ GIT_OBJECT_DIRECTORY: "/home/you/objects" }), [], "an already-distro path needs no bind");
});

check("non-scratch GIT_* variables do not receive writable binds, and .. segments normalize", () => {
  assert.deepEqual(sandboxScratchBinds({
    GIT_CONFIG_GLOBAL: "C:\\Users\\alice\\.gitconfig",
    GIT_DIR: "\\\\wsl.localhost\\ubuntu\\home\\alice\\repo\\.git",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "C:\\Users\\alice\\objects",
  }), [], "read-only or selector GIT_* variables never widen writable binds");
  assert.deepEqual(sandboxScratchBinds({
    GIT_INDEX_FILE: "C:\\Users\\alice\\temp\\nested\\..\\index",
  }), ["/mnt/c/Users/alice/temp"], ".. segments fold before the parent directory is taken");
});

check("an inner command carrying its own -- separator keeps binds and coordinate translation on the bwrap separator", () => {
  const route = sandboxSpawnRewrite({
    argv: [
      "bwrap", "--ro-bind", "/", "/", "--tmpfs", "/tmp", SEPARATOR,
      "git", "-C", "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj", "diff", SEPARATOR, "src/index.ts",
    ],
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index" },
  });
  assert.ok(route);
  assert.deepEqual(route.argv, [
    "bwrap", "--ro-bind", "/", "/", "--tmpfs", "/tmp",
    "--bind", "/mnt/c/Users/you/Temp/idx", "/mnt/c/Users/you/Temp/idx",
    SEPARATOR,
    "git", "-C", "/home/andy/proj", "diff", SEPARATOR, "src/index.ts",
  ], "binds land before the first -- and host coordinates between the two -- separators still translate");
});

check("a read-only profile grants no scratch bind, another distro's UNC is left alone, and a whole area is never bound", () => {
  const readOnly = sandboxSpawnRewrite({
    argv: ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", SEPARATOR, "git", "status"],
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index", GIT_OBJECT_DIRECTORY: "\\wsl.localhost\\ubuntu\\tmp\\dsh-obj\\objects" },
  });
  assert.ok(readOnly);
  assert.deepEqual(readOnly.binds, [], "read-only promises no writable path; the scratch stays read-only like everything else");
  const foreign = sandboxSpawnRewrite({
    argv: profile(),
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "\\wsl.localhost\\debian\\tmp\\idx\\index" },
  });
  assert.ok(foreign);
  assert.deepEqual(foreign.binds, [], "a path in another distro is not translated into a bind here");
  assert.deepEqual(sandboxScratchBinds({ GIT_INDEX_FILE: "C:\\index", GIT_OBJECT_DIRECTORY: "\\wsl.localhost\\ubuntu\\tmp\\index" }, { distro: "ubuntu" }), [], "an area root (`/mnt/c`, `/tmp`) is never the bind");
  assert.deepEqual(sandboxScratchBinds({ GIT_INDEX_FILE: "C:\\Users\\alice\\.ssh\\index", GIT_OBJECT_DIRECTORY: "C:\\Windows\\System32\\objects" }), [], "a non-temp host drive path is not scratch");
  assert.deepEqual(sandboxScratchBinds({ GIT_INDEX_FILE: "\\wsl.localhost\\ubuntu\\etc\\index" }), [], "a non-temp distro path is not scratch");
  assert.deepEqual(sandboxScratchBinds({ GIT_INDEX_FILE: "\\wsl.localhost\\ubuntu\\tmp\\dsh\\index" }, { grantsTemp: false }), [], "a profile without a writable mount binds nothing");
});

check("scratch binds are inserted before post-root readonly subpaths, drive masks, socket masks, and denyReads", () => {
  const maskedProfile = [
    "bwrap",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", "/dev/shm",
    "--bind", "/home/andy/proj", "/home/andy/proj",
    "--ro-bind", "/home/andy/proj/.git", "/home/andy/proj/.git",
    "--tmpfs", "/mnt", "--remount-ro", "/mnt",
    "--tmpfs", "/home/andy/.ssh",
    "--remount-ro", "/home/andy/.ssh",
    SEPARATOR,
    "git", "status",
  ];
  const route = sandboxSpawnRewrite({
    argv: maskedProfile,
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "\\\\wsl.localhost\\ubuntu\\tmp\\andy\\scratch\\index" },
  });
  assert.ok(route);
  const scratchIdx = route.argv.indexOf("/tmp/andy/scratch");
  const roGitIdx = route.argv.indexOf("/home/andy/proj/.git");
  const driveMaskIdx = route.argv.indexOf("/mnt");
  const denyMaskIdx = route.argv.indexOf("/home/andy/.ssh");
  assert.ok(scratchIdx > 0, "scratch bind is present");
  assert.ok(scratchIdx < roGitIdx, "scratch bind lands before readonly subpath --ro-bind");
  assert.ok(scratchIdx < driveMaskIdx, "scratch bind lands before /mnt mask");
  assert.ok(scratchIdx < denyMaskIdx, "scratch bind lands before denyReads mask and --remount-ro");
});

check("profileGrantsTemp reads only the bwrap option region, never the caller's argv", () => {
  // The caller's program arguments sit after the profile's `--`; a `--tmpfs`
  // or `--bind` spelled there is data, not a mount the profile made.
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", SEPARATOR, "git", "--tmpfs", "x", "status"]), false,
    "a --tmpfs in the command argv is not a grant");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", SEPARATOR, "git", "--bind", "/a", "/a"]), false,
    "a --bind in the command argv is not a grant");
  assert.equal(profileGrantsTemp(["bwrap", "--setenv", "FOO", "--tmpfs", SEPARATOR, "true"]), false,
    "an option VALUE that spells --tmpfs is not an option");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/tmp", SEPARATOR, "true"]), true,
    "a real tmpfs grant before the separator still counts");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/run/WSL", "--remount-ro", "/run/WSL", SEPARATOR, "true"]), false,
    "a remounted read-only tmpfs mask is not a grant");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--bind", "/w", "/w", SEPARATOR, "true"]), true,
    "a writable bind before the separator counts");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--dev-bind", "/dev/kvm", "/dev/kvm", SEPARATOR, "true"]), false,
    "a device node bind is not a writable directory/scratch grant");
});

check("a read-only profile carrying an allowlisted KVM device bind still grants no scratch bind", () => {
  const profile = bwrapProfileArgs({ mode: "read-only", workspaceRoot: "/home/andy/proj" }, { allowDevices: ["kvm"] });
  assert.ok(profile.includes("--dev-bind"), "fixture carries the device bind");
  assert.equal(profileGrantsTemp(["bwrap", ...profile]), false);
  const route = sandboxSpawnRewrite({
    argv: ["bwrap", ...profile, SEPARATOR, "git", "status"],
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index" },
  });
  assert.ok(route);
  assert.deepEqual(route.binds, [], "a device passthrough never turns a read-only profile into a scratch-granting one");
  assert.equal(route.argv.includes("--bind"), false);
});

check("a read-only profile whose command argv spells --tmpfs still grants no scratch bind", () => {
  const route = sandboxSpawnRewrite({
    argv: ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", SEPARATOR, "git", "--tmpfs", "sneaky", "status"],
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index" },
  });
  assert.ok(route);
  assert.deepEqual(route.binds, [], "the command's own --tmpfs argument must not open a writable bind in a read-only profile");
  assert.deepEqual(route.argv, ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", SEPARATOR, "git", "--tmpfs", "sneaky", "status"],
    "the argv passes through untouched");
});

check("a read-only profile masking /mnt grants no scratch bind: the tmpfs mask is remounted read-only", () => {
  // #161 inserted `--dir /mnt/wsl --ro-bind-try …` between `--tmpfs /mnt` and
  // `--remount-ro /mnt`, so the mask is no longer the option right after the
  // tmpfs. The mask is still a deny, not a writable area.
  const profile = bwrapProfileArgs({ mode: "read-only", workspaceRoot: "/home/andy/proj" }, { maskWindowsDrive: true });
  assert.ok(profile.includes("--tmpfs") && profile.includes("--remount-ro"), "the fixture carries the mask");
  assert.equal(profileGrantsTemp(["bwrap", ...profile]), false, "a remounted read-only /mnt mask is not a grant");
  const route = sandboxSpawnRewrite({
    argv: ["bwrap", ...profile, SEPARATOR, "git", "status"],
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index" },
  });
  assert.ok(route);
  assert.deepEqual(route.binds, [], "a read-only profile must gain no writable --bind, whatever its scratch env names");
  assert.equal(route.argv.includes("--bind"), false, "no writable bind is inserted into the read-only argv");
});

check("a remount-ro after a writable mount closes it; a later mount reopens it", () => {
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/a", "--remount-ro", "/a", SEPARATOR, "true"]), false,
    "the remount applies to the tmpfs mounted earlier, wherever it sits in the option region");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/a", "--remount-ro", "/a", "--tmpfs", "/a", SEPARATOR, "true"]), true,
    "a tmpfs mounted again after the remount is writable");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--tmpfs", "/a", "--tmpfs", "/b", "--remount-ro", "/b", SEPARATOR, "true"]), true,
    "one mask does not close another tmpfs");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--bind", "/w", "/w", "--remount-ro", "/w", SEPARATOR, "true"]), false,
    "a bind remounted read-only is not a grant");
  assert.equal(profileGrantsTemp(["bwrap", "--ro-bind", "/", "/", "--bind-try", "/w", "/w", SEPARATOR, "true"]), true,
    "a --bind-try that lands is a writable mount");
});

check("read-only subpaths close writable scratch targets", () => {
  assert.equal(profileGrantsTemp([
    "bwrap", "--tmpfs", "/var/tmp/x",
    "--ro-bind", "/var/tmp/x", "/var/tmp/x",
    SEPARATOR, "true",
  ]), false, "a ro-bind removes an open tmpfs target");
  assert.equal(profileGrantsTemp([
    "bwrap", "--bind", "/w", "/w",
    "--ro-bind-try", "/w", "/w",
    SEPARATOR, "true",
  ]), false, "ro-bind-try closes a writable bind target");
});

check("scratch binds under /var/tmp and /dev/shm land after their tmpfs, not hidden under it", () => {
  // A per-command workspace-write profile mounts private tmpfses over /tmp,
  // /var/tmp and /dev/shm. A `--bind` placed BEFORE one of them is mounted
  // over and the scratch directory disappears inside the sandbox.
  const built = ["bwrap", ...bwrapProfileArgs({ mode: "workspace-write", workspaceRoot: "/home/andy/proj" }), SEPARATOR, "git", "status"];
  for (const scratch of ["\\\\wsl.localhost\\ubuntu\\var\\tmp\\dsh-obj\\objects", "\\\\wsl.localhost\\ubuntu\\dev\\shm\\dsh-obj\\objects", "\\\\wsl.localhost\\ubuntu\\tmp\\dsh-obj\\objects"]) {
    const route = sandboxSpawnRewrite({ argv: built, cwd: UNC, wslPath: "wsl.exe", env: { GIT_OBJECT_DIRECTORY: scratch } });
    assert.ok(route);
    assert.equal(route.binds.length, 1, `${scratch} names one scratch bind`);
    const bindAt = route.argv.indexOf("--bind");
    const target = route.binds[0] ?? "";
    const tmpfsAt = route.argv.indexOf(target);
    assert.ok(bindAt > 0 && tmpfsAt > bindAt, `the ${target} bind must come after the profile's --tmpfs ${target}`);
    assert.ok(bindAt < route.argv.indexOf(SEPARATOR), "the bind lands inside the option region");
  }
});

check("bwrapProfileArgs output with readonly subpaths, /mnt mask, and denyReads keeps all masks after scratch binds", () => {
  const built = [
    "bwrap",
    ...bwrapProfileArgs(
      { mode: "workspace-write", workspaceRoot: "/home/andy/proj" },
      {
        readonlySubpaths: ["/home/andy/proj/.git"],
        maskWindowsDrive: true,
        denyMasks: { dirs: ["/home/andy/.ssh"], files: ["/home/andy/.npmrc"] },
        socketMasks: ["/run/user/1000/bus"],
      },
    ),
    SEPARATOR,
    "git",
    "status",
  ];
  const route = sandboxSpawnRewrite({
    argv: built,
    cwd: UNC,
    wslPath: "wsl.exe",
    env: { GIT_OBJECT_DIRECTORY: "\\\\wsl.localhost\\ubuntu\\var\\tmp\\dsh-obj\\objects" },
  });
  assert.ok(route);
  const scratchIdx = route.argv.indexOf("/var/tmp/dsh-obj");
  assert.ok(scratchIdx > 0);
  for (const maskPath of ["/home/andy/proj/.git", "/mnt", "/run/user/1000/bus", "/home/andy/.ssh", "/home/andy/.npmrc"]) {
    const maskIdx = route.argv.indexOf(maskPath);
    assert.ok(maskIdx > scratchIdx, `${maskPath} must appear after scratch bind`);
  }
});

for (const [name, fn] of checks) await runCheck(name, fn, tally);
console.log(`\n${summaryLine(tally, "sandbox route")}`);
process.exitCode = exitCodeFor(tally, checks.length);
