/**
 * Assertion checks for the file-search spawn routing — the pure decision that
 * sends the search tool's packaged ripgrep into the distro instead of across
 * the 9p share, extracted from the subprocess provider so it has unit tests of
 * its own (the same shape as `terminal-route.js`, whose decision this mirrors
 * for the other rewritten launch) — and for the denyReads decision a routed
 * search settles before rg runs: which arguments name the search targets, and
 * whether a listed path makes the search refuse or exclude.
 *
 * Not covered here: the provider wiring that applies the rewrite
 * (`lib/subprocess.js` imports the DSH peers) — that remains the probes'
 * territory.
 *
 *   node test/search-route.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { inspectSearchArgv, isSearchProgram, searchDenyDecision, searchSpawnRewrite, searchSpellingRefusal, searchTargetSpelling, searchTargets, withSearchGlobs } from "../lib/search-route.js";

const { check, runChecks } = createCheckHarness();

const PACKAGED_RG = "C:\\app\\resources\\@vscode\\ripgrep\\bin\\rg.exe";
const WORKSPACE = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";

check("every routed rg runs with --no-config, so RIPGREP_CONFIG_PATH cannot add options (#169 item 7)", () => {
  // ripgrep 15 has no `--config-path` option: it loads the file named by
  // RIPGREP_CONFIG_PATH unless `--no-config` is on the command line. A config
  // carrying `--iglob`/`--follow` would outrank the excludes and the option
  // refusal alike, so the flag rides ahead of the tool's own arguments.
  for (const tool of [["-n", "--json", "SANDBOX_UNAVAILABLE"], ["--files", "--", "src"]]) {
    const rewrite = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({ argv: [PACKAGED_RG, ...tool], cwd: WORKSPACE, wslPath: "wsl.exe" }));
    assert.equal(rewrite.rgArgv[0], "rg");
    assert.equal(rewrite.rgArgv[1], "--no-config");
    assert.deepEqual(rewrite.rgArgv.slice(2, 2 + tool.length), tool, "the tool's arguments follow untouched");
    assert.equal(rewrite.wslArgv[6], "rg");
    assert.equal(rewrite.wslArgv[7], "--no-config", "the one-shot fallback runs the same command");
    assert.equal(rewrite.wslArgv.filter((part) => part === "--no-config").length, 1, "the flag is added exactly once");
  }
});

check("`--hyperlink-format` and `--generate` consume the next word like the other value options", () => {
  // A `--` that is their value is not the terminator; the real one stands after it.
  assert.equal(inspectSearchArgv(["--hyperlink-format", "--", "src"]).separator, -1);
  assert.equal(inspectSearchArgv(["--generate", "--", "src"]).separator, -1);
  assert.equal(inspectSearchArgv(["--hyperlink-format", "default", "--", "src"]).separator, 2);
  assert.equal(inspectSearchArgv(["--generate=man", "--", "src"]).separator, 1);
  assert.deepEqual(searchTargets(["--hyperlink-format", "--", "src"]), [], "the tool named no path");
});

check("the options that run a program or load a config are unsafe on the unsandboxed rg", () => {
  for (const token of ["--pre", "--hostname-bin", "--config-path", "--pre=sh", "--hostname-bin=/bin/sh"]) {
    assert.equal(inspectSearchArgv([token, "x"]).unsafe, token, `${token} is flagged`);
  }
  assert.equal(inspectSearchArgv(["--pre-glob", "*.md", "--", "."]).unsafe, undefined, "a glob alone runs nothing");
});

check("a `--` that is an option's value is not the terminator", () => {
  const rewrite = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({
    argv: [PACKAGED_RG, "-e", "--", "src"],
    cwd: WORKSPACE,
    wslPath: "wsl.exe",
  }));
  assert.deepEqual(rewrite.rgArgv.slice(2), ["-e", "--", "src", "--", "."], "the tool named no path, so the working directory is walked");
  const explicit = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({
    argv: [PACKAGED_RG, "-e", "--", "--", "src"],
    cwd: WORKSPACE,
    wslPath: "wsl.exe",
  }));
  assert.deepEqual(explicit.rgArgv.slice(2), ["-e", "--", "--", "src"], "the real terminator is kept");
});


check("isSearchProgram judges the program by its own name", () => {
  assert.equal(isSearchProgram("rg"), true);
  assert.equal(isSearchProgram(PACKAGED_RG), true, "the packaged binary's absolute path matches");
  assert.equal(isSearchProgram("/usr/bin/rg"), true, "a POSIX absolute path matches");
  assert.equal(isSearchProgram("RG.EXE"), true, "the name is judged case-insensitively");
  assert.equal(isSearchProgram("rgi"), false, "a longer name is not rg");
  assert.equal(isSearchProgram("ripgrep"), false, "the project name is not the binary name");
  assert.equal(isSearchProgram("grep"), false);
  assert.equal(isSearchProgram(""), false);
  assert.equal(isSearchProgram(undefined), false);
  assert.equal(isSearchProgram(42), false);
});

check("a distro workspace's search is rewritten into the distro's rg", () => {
  const rewrite = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({
    argv: [PACKAGED_RG, "-n", "--json", "SANDBOX_UNAVAILABLE"],
    cwd: WORKSPACE,
    wslPath: "C:\\Windows\\System32\\wsl.exe",
  }));
  assert.notEqual(rewrite, undefined);
  assert.equal(rewrite.distro, "ubuntu");
  assert.equal(rewrite.linuxCwd, "/home/andy/proj");
  assert.deepEqual(rewrite.wslArgv, [
    "C:\\Windows\\System32\\wsl.exe",
    "-d",
    "ubuntu",
    "--cd",
    "/home/andy/proj",
    "--exec",
    "rg",
    "--no-config",
    "-n",
    "--json",
    "SANDBOX_UNAVAILABLE",
    "--",
    ".",
  ]);
  assert.deepEqual(rewrite.rgArgv, ["rg", "--no-config", "-n", "--json", "SANDBOX_UNAVAILABLE", "--", "."]);
  assert.equal(rewrite.wslArgv.slice(-rewrite.rgArgv.length).join(" "), rewrite.rgArgv.join(" "), "the fallback wraps the same command");
});

check("a search with no explicit path gains `-- .` — the stdin-heuristic guard", () => {
  // `wsl.exe --exec` hands distro-side rg a relay fifo on stdin; rg's
  // readable-stdin heuristic then searches stdin (instantly empty) instead of
  // the directory. The tool spells an explicit path with a bare `--`, so its
  // absence is the signal to append `-- .` — the `--cd` directory.
  const rewrite = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({
    argv: [PACKAGED_RG, "--json", "--regexp=hole"],
    cwd: WORKSPACE,
    wslPath: "wsl.exe",
  }));
  assert.deepEqual(rewrite.wslArgv.slice(-2), ["--", "."]);
  assert.equal(rewrite.wslArgv.filter((part) => part === "--").length, 1, "the separator is appended exactly once");
});

check("a search that already names a path is forwarded verbatim", () => {
  const rewrite = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({
    argv: [PACKAGED_RG, "--json", "--regexp=hole", "--", "lib"],
    cwd: WORKSPACE,
    wslPath: "wsl.exe",
  }));
  assert.deepEqual(rewrite.wslArgv.slice(-2), ["--", "lib"]);
  assert.equal(rewrite.wslArgv.filter((part) => part === "--").length, 1, "no second separator is added");
});

check("the legacy wsl$ spelling and the distro root both route", () => {
  const legacy = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({ argv: ["rg", "x"], cwd: "\\\\wsl$\\debian\\srv", wslPath: "wsl.exe" }));
  assert.equal(legacy.distro, "debian");
  assert.equal(legacy.linuxCwd, "/srv");

  const root = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({ argv: ["rg", "x"], cwd: "\\\\wsl.localhost\\ubuntu", wslPath: "wsl.exe" }));
  assert.equal(root.linuxCwd, "/", "a bare distro root searches from /");
});

check("a spawn the decision does not name passes through untouched", () => {
  const drive = searchSpawnRewrite({ argv: ["rg", "x"], cwd: "C:\\Users\\andy\\proj", wslPath: "wsl.exe" });
  assert.equal(drive, undefined, "a host directory keeps the host binary, which is native there");

  const absent = searchSpawnRewrite({ argv: ["rg", "x"], cwd: /** @type {*} */ (undefined), wslPath: "wsl.exe" });
  assert.equal(absent, undefined, "no directory means no distro evidence");

  const relative = searchSpawnRewrite({ argv: ["rg", "x"], cwd: "proj", wslPath: "wsl.exe" });
  assert.equal(relative, undefined);

  const posix = searchSpawnRewrite({ argv: ["rg", "x"], cwd: "/home/andy/proj", wslPath: "wsl.exe" });
  assert.equal(posix, undefined, "a POSIX cwd would need an async distro query spawn cannot pay");

  const notRg = searchSpawnRewrite({ argv: ["node", "script.js"], cwd: WORKSPACE, wslPath: "wsl.exe" });
  assert.equal(notRg, undefined, "any other program is the shipped spawn's business");

  const noArgv = searchSpawnRewrite({ argv: /** @type {*} */ (undefined), cwd: WORKSPACE, wslPath: "wsl.exe" });
  assert.equal(noArgv, undefined);
});

check("the forwarded arguments survive byte for byte, and only the program changes", () => {
  const args = ["--json", "--max-count", "5", "-e", "a|b", "--", "dir with space"];
  const rewrite = /** @type {NonNullable<ReturnType<typeof searchSpawnRewrite>>} */ (searchSpawnRewrite({ argv: ["rg", ...args], cwd: WORKSPACE, wslPath: "wsl.exe" }));
  assert.deepEqual(rewrite.wslArgv.slice(8), args);
  assert.equal(rewrite.wslArgv[6], "rg");
  assert.deepEqual(rewrite.wslArgv.slice(6, 8), ["rg", "--no-config"], "only the program and its config opt-out are added");
});

check("searchTargets lists the paths after `--`, and nothing when the tool named none", () => {
  assert.deepEqual(searchTargets(["--json", "--regexp=x"]), []);
  assert.deepEqual(searchTargets(["--json", "--regexp=x", "--", "."]), ["."]);
  assert.deepEqual(searchTargets(["--files", "--", "src", "/etc"]), ["src", "/etc"]);
});

check("searchDenyDecision refuses a target inside a denied path", () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] };
  assert.deepEqual(
    searchDenyDecision({ targets: [".ssh", "src"], physical: ["/home/u/.ssh", "/home/u/proj/src"], cwd: "/home/u", masks }),
    { kind: "refuse", reason: "denied", path: ".ssh" },
  );
  // A listed file named outright. The working directory is the one directory
  // the target lies in and resolves to itself; from any other, the target is
  // outside it and the spelling rule refuses it first (see the spelling checks
  // below).
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/.git-credentials"], physical: ["/home/u/.git-credentials"], cwd: "/home/u", masks, physicalCwd: "/home/u" }),
    { kind: "refuse", reason: "denied", path: "/home/u/.git-credentials" },
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/.git-credentials"], physical: ["/home/u/.git-credentials"], cwd: "/home/u/proj", masks }),
    { kind: "refuse", reason: "spelling", path: "/home/u/.git-credentials" },
    "the spelling is judged before the distro is asked anything, so it also refuses a listed path",
  );
});

check("searchDenyDecision excludes denied paths inside the target, anchored at the top level", () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] };
  assert.deepEqual(
    searchDenyDecision({ targets: ["."], physical: ["/home/u"], cwd: "/home/u", masks }),
    { kind: "exclude", globs: ["!/.ssh/**", "!/.git-credentials"] },
  );
});

check("searchDenyDecision anchors on the target's walked spelling, not its physical one", () => {
  // `link` is a symlink to /opt/data; rg walks it as link/.
  assert.deepEqual(
    searchDenyDecision({ targets: ["link"], physical: ["/opt/data"], cwd: "/home/u/proj", masks: { dirs: ["/opt/data/secrets"], files: [] } }),
    { kind: "exclude", globs: ["!/link/secrets/**"] },
  );
});

check("searchDenyDecision allows an untouched target", () => {
  assert.deepEqual(
    searchDenyDecision({ targets: ["src"], physical: ["/home/u/proj/src"], cwd: "/home/u/proj", masks: { dirs: ["/home/u/.ssh"], files: [] } }),
    { kind: "allow" },
  );
});

check("searchDenyDecision refuses a target outside the working directory instead of excluding against it", () => {
  // rg names what it walks by the target's own spelling, and an anchored glob
  // is matched relative to the working directory — an exclude written for a
  // target outside it never fires (measured on ripgrep 15.1.0). Such a target
  // is refused, never searched.
  assert.deepEqual(
    searchDenyDecision({ targets: ["/opt/data"], physical: ["/opt/data"], cwd: "/home/u/proj", masks: { dirs: ["/opt/data/secrets"], files: [] } }),
    { kind: "refuse", path: "/opt/data", reason: "spelling" },
  );
});

check("searchDenyDecision refuses spellings the excludes cannot follow", () => {
  // Each spelling here names the working directory or a directory inside it,
  // yet rg echoes the stray segment into the names it gives the files, and no
  // exclude can be written against those names. `/home/u` is the working
  // directory's ancestor.
  const cwd = "/home/u/proj";
  for (const target of ["..", "../proj", "src/../src", "src//x", "src/./x", "src/.", ".//x", "/home/u"]) {
    assert.deepEqual(
      searchDenyDecision({ targets: [target], physical: ["/home/u/proj/src"], cwd, masks: { dirs: ["/home/u/proj/src/secrets"], files: [] } }),
      { kind: "refuse", reason: "spelling", path: target },
      `target ${JSON.stringify(target)}`,
    );
  }
});

check("searchDenyDecision accepts the canonical spellings and keeps absolute targets inside cwd", () => {
  const cwd = "/home/u/proj";
  // The list does not touch the target, so nothing is excluded — and the
  // spelling alone refuses nothing. The working directory resolves to itself.
  const untouched = { dirs: ["/home/u/.ssh"], files: ["/home/u/.netrc"] };
  const inside = "/home/u/proj/src";
  for (const target of [".", "src", "./src", "src/", "/home/u/proj/src"]) {
    assert.deepEqual(
      searchDenyDecision({ targets: [target], physical: [target === "." ? "/home/u/proj" : inside], cwd, masks: untouched, physicalCwd: cwd }),
      { kind: "allow" },
      `target ${JSON.stringify(target)}`,
    );
  }
});

check("searchDenyDecision escapes glob metacharacters in the excluded path", () => {
  // Unescaped, `[1]` is a character class and `{1}` an alternation: the glob
  // then matches `d1/s1/` and leaves the listed `d[1]/s{1}` itself searched.
  assert.deepEqual(
    searchDenyDecision({ targets: ["."], physical: ["/home/u/proj"], cwd: "/home/u/proj", masks: { dirs: ["/home/u/proj/d[1]/s{1}"], files: [] } }),
    { kind: "exclude", globs: ["!/d\\[1\\]/s\\{1\\}/**"] },
  );
});

check("searchDenyDecision refuses every other stray spelling, absolute ones included", () => {
  const cwd = "/home/u/proj";
  const masks = { dirs: ["/home/u/proj/secrets"], files: [] };
  for (const target of ["././src", ".//", "", "/home/u/proj/../proj", "/home/u/proj//src", "/home/u/proj/./src", "/home//u/proj", "/home/u/proj/src/", "/home/u/proj/", "/"]) {
    assert.deepEqual(
      searchDenyDecision({ targets: [target], physical: [cwd], cwd, masks }),
      { kind: "refuse", reason: "spelling", path: target },
      `target ${JSON.stringify(target)}`,
    );
  }
  assert.deepEqual(
    searchDenyDecision({ targets: ["src", "../proj"], physical: ["/home/u/proj/src", "/home/u/proj"], cwd, masks }),
    { kind: "refuse", reason: "spelling", path: "../proj" },
    "the offending target is the one named",
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["../proj", "src"], physical: ["/home/u/proj", "/home/u/proj/src"], cwd, masks }),
    { kind: "refuse", reason: "spelling", path: "../proj" },
    "wherever it stands",
  );
});

check("searchDenyDecision writes the same exclude for every accepted spelling of a target", () => {
  const masks = { dirs: ["/home/u/proj/src/keys"], files: [] };
  const expected = { kind: "exclude", globs: ["!/src/keys/**"] };
  for (const target of ["src", "./src", "src/", "./src/", "/home/u/proj/src"]) {
    assert.deepEqual(searchDenyDecision({ targets: [target], physical: ["/home/u/proj/src"], cwd: "/home/u/proj", masks, physicalCwd: "/home/u/proj" }), expected, `target ${JSON.stringify(target)}`);
  }
  const whole = { dirs: ["/home/u/proj/.ssh"], files: ["/home/u/proj/.netrc"] };
  for (const target of [".", "./", "/home/u/proj"]) {
    assert.deepEqual(
      searchDenyDecision({ targets: [target], physical: ["/home/u/proj"], cwd: "/home/u/proj", masks: whole, physicalCwd: "/home/u/proj" }),
      { kind: "exclude", globs: ["!/.ssh/**", "!/.netrc"] },
      `target ${JSON.stringify(target)}`,
    );
  }
});

check("searchTargetSpelling sorts a target by its letters alone: relative, absolute or stray", () => {
  const cwd = "/home/u/proj";
  // Settled as acceptable without asking the distro anything.
  for (const target of [".", "./", "src", "./src", "src/", "./src/", "deep/dir", "./deep/dir/"]) {
    assert.equal(searchTargetSpelling(target, cwd), "relative", `target ${JSON.stringify(target)}`);
  }
  // Inside the working directory as spelled; acceptable only once the working
  // directory is known to be its own physical path.
  for (const target of [cwd, `${cwd}/src`]) {
    assert.equal(searchTargetSpelling(target, cwd), "absolute", `target ${JSON.stringify(target)}`);
  }
  // Refused whatever the working directory resolves to.
  const stray = ["", "..", "../proj", "src/../src", "src//keys", "src/./keys", "src/.", "././src", ".//", ".//x", "/home/u", "/opt/data", "/", "/home/u/proj-other", `${cwd}/`, `${cwd}/src/`, `${cwd}/../proj`, `${cwd}//src`, `${cwd}/./src`, `//home/u/proj`, `${cwd}/src//`];
  for (const target of stray) {
    assert.equal(searchTargetSpelling(target, cwd), "stray", `target ${JSON.stringify(target)}`);
  }
  assert.equal(searchTargetSpelling("/", "/"), "absolute", "the root is inside itself");
  assert.equal(searchTargetSpelling("/tmp", "/"), "absolute", "every absolute spelling is inside the root");
  assert.equal(searchTargetSpelling("/tmp/", "/"), "stray", "a trailing slash is a stray segment all the same");
});

check("searchSpellingRefusal settles an absolute spelling by what the working directory resolves to", () => {
  const cwd = "/home/u/proj";
  const targets = ["src", "/home/u/proj/src"];
  // The working directory is its own physical path: both spellings stand.
  assert.equal(searchSpellingRefusal(targets, cwd, "/home/u/proj"), undefined);
  assert.equal(searchSpellingRefusal(targets, cwd, "/home/u//proj/"), undefined, "compared as paths, not as spellings");
  // Reached through a symlink, not resolved, or resolved somewhere else: the
  // absolute spelling is refused and the relative one is not touched.
  assert.equal(searchSpellingRefusal(targets, cwd, "/mnt/data/proj"), "/home/u/proj/src");
  assert.equal(searchSpellingRefusal(targets, cwd, undefined), "/home/u/proj/src", "the rule fails closed until the path is known");
  assert.equal(searchSpellingRefusal(["src", "./src"], cwd, "/mnt/data/proj"), undefined, "a relative spelling never needs the working directory resolved");
  assert.equal(searchSpellingRefusal(["src", ".."], cwd, "/home/u/proj"), "..", "a stray spelling is refused first");
});

check("searchDenyDecision refuses an absolute target when the working directory is reached through a symlink", () => {
  // rg matches an exclude against paths relative to its own — physical —
  // working directory, and names an absolute target's files by the spelling it
  // was given. With `/home/u/proj` a symlink to `/mnt/data/proj`, the file is
  // named `/home/u/proj/src/x` while the exclude is matched against
  // `/mnt/data/proj`: it never fires (measured on ripgrep 15.1.0). Such a
  // target is refused, never searched.
  const cwd = "/home/u/proj";
  const physicalCwd = "/mnt/data/proj";
  const masks = { dirs: ["/mnt/data/proj/src/secrets"], files: [] };
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/proj/src"], physical: ["/mnt/data/proj/src"], cwd, masks, physicalCwd }),
    { kind: "refuse", reason: "spelling", path: "/home/u/proj/src" },
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/proj"], physical: ["/mnt/data/proj"], cwd, masks, physicalCwd }),
    { kind: "refuse", reason: "spelling", path: "/home/u/proj" },
    "the working directory's own name is an absolute spelling too",
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["src", "/home/u/proj/src"], physical: ["/mnt/data/proj/src", "/mnt/data/proj/src"], cwd, masks, physicalCwd }),
    { kind: "refuse", reason: "spelling", path: "/home/u/proj/src" },
    "the absolute target is the one named",
  );
});

check("searchDenyDecision still excludes for relative targets under a working directory reached through a symlink", () => {
  // rg names what a relative spelling walks relatively, so the exclude
  // relates to it whatever the working directory resolves to.
  const cwd = "/home/u/proj";
  const physicalCwd = "/mnt/data/proj";
  const masks = { dirs: ["/mnt/data/proj/secrets", "/mnt/data/proj/src/keys"], files: ["/mnt/data/proj/.netrc"] };
  /** @type {Array<[string, string, string[]]>} */
  const cases = [
    ["src", "/mnt/data/proj/src", ["!/src/keys/**"]],
    ["./src", "/mnt/data/proj/src", ["!/src/keys/**"]],
    [".", "/mnt/data/proj", ["!/secrets/**", "!/src/keys/**", "!/.netrc"]],
  ];
  for (const [target, physical, globs] of cases) {
    assert.deepEqual(
      searchDenyDecision({ targets: [target], physical: [physical], cwd, masks, physicalCwd }),
      { kind: "exclude", globs },
      `target ${JSON.stringify(target)}`,
    );
  }
});

check("searchDenyDecision accepts an absolute target only once the working directory is known to be its own physical path", () => {
  const cwd = "/home/u/proj";
  const untouched = { dirs: ["/home/u/.ssh"], files: [] };
  const allowed = { kind: "allow" };
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/proj/src"], physical: ["/home/u/proj/src"], cwd, masks: untouched, physicalCwd: "/home/u/proj" }),
    allowed,
    "no symlink on the way: accepted as before",
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/proj/src"], physical: ["/home/u/proj/src"], cwd, masks: untouched }),
    { kind: "refuse", reason: "spelling", path: "/home/u/proj/src" },
    "the path not resolved: refused — the rule does not assume",
  );
});

check("searchDenyDecision escapes every character a glob reads as syntax", () => {
  // `d[1]` unescaped is a character class, `b{1}` an alternation, `q?x` a
  // single-character wildcard and `a*b` a star: none matches the path it was
  // written for, and the listed path is searched.
  const masks = { dirs: ["/home/u/proj/b{1}", "/home/u/proj/d[1]"], files: ["/home/u/proj/q?x", "/home/u/proj/a*b"] };
  assert.deepEqual(
    searchDenyDecision({ targets: ["."], physical: ["/home/u/proj"], cwd: "/home/u/proj", masks }),
    { kind: "exclude", globs: ["!/b\\{1\\}/**", "!/d\\[1\\]/**", "!/a\\*b", "!/q\\?x"] },
  );
});

check("searchDenyDecision escapes a backslash and a lone closing bracket in the excluded path", () => {
  // `a\b` holds one backslash. Unescaped, rg's glob reads `\b` as an escape
  // of `b` and the exclude then names `ab`, not the listed path; `]` is
  // escaped alike so it is never read as the end of a character class.
  assert.deepEqual(
    searchDenyDecision({ targets: ["."], physical: ["/home/u/proj"], cwd: "/home/u/proj", masks: { dirs: ["/home/u/proj/a\\b"], files: ["/home/u/proj/d]1"] } }),
    { kind: "exclude", globs: ["!/a\\\\b/**", "!/d\\]1"] },
    "each exclude matches the letters of its own path",
  );
});

check("withSearchGlobs inserts the excludes after the tool's own globs, before `--`", () => {
  assert.deepEqual(
    withSearchGlobs(["--json", "--glob=*.ts", "--regexp=x", "--", "."], ["!/.ssh/**"]),
    ["--json", "--glob=*.ts", "--regexp=x", "--glob=!/.ssh/**", "--", "."],
  );
  assert.deepEqual(withSearchGlobs(["--files"], ["!/creds"]), ["--files", "--glob=!/creds"]);
  assert.deepEqual(
    withSearchGlobs(["--files", "--iglob=*.md", "--", "."], ["!/.ssh/**"]),
    ["--files", "--iglob=*.md", "--iglob=!/.ssh/**", "--", "."],
    "when --iglob is present, excludes use --iglob= so they override earlier --iglob includes",
  );
  assert.deepEqual(
    withSearchGlobs(["-e", "--", "--", "."], ["!/.ssh/**"]),
    ["-e", "--", "--glob=!/.ssh/**", "--", "."],
    "an option value equal to `--` is not mistaken for the option terminator",
  );
});

check("searchDenyDecision handles physical root `/` without dropping the leading slash", () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/etc/shadow"] };
  assert.deepEqual(
    searchDenyDecision({ targets: ["rootlink"], physical: ["/"], cwd: "/home/u/proj", masks }),
    { kind: "exclude", globs: ["!/rootlink/home/u/.ssh/**", "!/rootlink/etc/shadow"] },
    "a workspace symlink to `/` preserves the slash between the link name and the denied path",
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["."], physical: ["/"], cwd: "/", masks }),
    { kind: "exclude", globs: ["!/home/u/.ssh/**", "!/etc/shadow"] },
    "a search from the distro root `/` anchors excludes at top-level paths",
  );
});

check("searchDenyDecision excludes each denied path from every target that covers it, sorted and deduplicated", () => {
  const masks = { dirs: ["/home/u/proj/src/keys", "/home/u/proj/vendor/keys"], files: ["/home/u/proj/vendor/creds", "/home/u/proj/src/creds"] };
  // `vendor` and `./vendor/` name the same directory twice; one exclude each.
  assert.deepEqual(
    searchDenyDecision({
      targets: ["src", "vendor", "./vendor/"],
      physical: ["/home/u/proj/src", "/home/u/proj/vendor", "/home/u/proj/vendor"],
      cwd: "/home/u/proj",
      masks,
    }),
    { kind: "exclude", globs: ["!/src/keys/**", "!/vendor/keys/**", "!/src/creds", "!/vendor/creds"] },
  );
});

check("searchDenyDecision refuses the search when any one target is denied, naming that target", () => {
  // `alias` is a symlink into ~/.ssh; rg follows it because it was named.
  const masks = { dirs: ["/home/u/.ssh"], files: [] };
  assert.deepEqual(
    searchDenyDecision({
      targets: ["src", "alias/id_ed25519", "lib"],
      physical: ["/home/u/proj/src", "/home/u/.ssh/id_ed25519", "/home/u/proj/lib"],
      cwd: "/home/u/proj",
      masks,
    }),
    { kind: "refuse", reason: "denied", path: "alias/id_ed25519" },
  );
});

check("withSearchGlobs without a `--` appends the excludes, and an empty list changes nothing", () => {
  assert.deepEqual(withSearchGlobs(["--files"], ["!/creds", "!/keys/**"]), ["--files", "--glob=!/creds", "--glob=!/keys/**"]);
  assert.deepEqual(withSearchGlobs(["--json", "--regexp=x", "--", "."], []), ["--json", "--regexp=x", "--", "."]);
});

await runChecks("search-route");
