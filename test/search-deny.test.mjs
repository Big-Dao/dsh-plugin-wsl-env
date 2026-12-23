/**
 * Assertion checks for the search deny guard: the check a distro search runs
 * before rg starts when the row carries a `denyReads` list — the empty list's
 * zero-cost pass-through, the exclude a listed path inside the workspace
 * adds, the refusal of a target that resolves into a listed path, and the
 * fail-closed refusals when neither the list nor a target can be resolved.
 *
 *   node test/search-deny.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import { searchDenyGuard } from "../lib/search-deny.js";

const { check, runChecks } = createCheckHarness();

const CWD = "/home/u/proj";
const ARGV = ["rg", "--json", "--regexp=hole", "--", "."];

const FACTS = "d /home/u/proj/secrets\n";
const INPUT = { argv: ARGV, cwd: CWD, entries: ["~/proj/secrets"], wslPath: "wsl.exe", distro: "ubuntu", run: async () => FACTS, resolvePath: async (/** @type {string} */ linuxPath) => linuxPath };

await check("the guard keeps the leading --no-config and places excludes after it (#169 item 7)", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, argv: ["rg", "--no-config", "--json", "--regexp=hole", "--", "src"] });
  assert.deepEqual(verdict, { argv: ["rg", "--no-config", "--json", "--regexp=hole", "--", "src"] }, "a sibling of the listed path is left alone, flag included");
  const excluded = await searchDenyGuard({ ...INPUT, argv: ["rg", "--no-config", "--json", "--regexp=hole", "--", "."] });
  assert.deepEqual(excluded, { argv: ["rg", "--no-config", "--json", "--regexp=hole", "--glob=!/secrets/**", "--", "."] }, "the exclude lands before the terminator, after the flag");
  const bare = await searchDenyGuard({ ...INPUT, argv: ["rg", "--no-config", "--files"] });
  assert.deepEqual(bare, { argv: ["rg", "--no-config", "--files", "--glob=!/secrets/**"] });
});

await check("an empty denyReads leaves the argv alone and probes nothing", async () => {
  resetDenyReadsCache();
  let called = 0;
  const verdict = await searchDenyGuard({ ...INPUT, entries: [], run: async () => { called += 1; return ""; } });
  assert.deepEqual(verdict, { argv: ARGV });
  assert.equal(called, 0);
});

await check("an empty denyReads leaves a stray target alone as well: no list, no spelling rule", async () => {
  resetDenyReadsCache();
  const stray = ["rg", "--files", "--", ".."];
  let asked = 0;
  const quiet = async () => { asked += 1; return FACTS; };
  const resolve = async (/** @type {string} */ linuxPath) => { asked += 1; return linuxPath; };
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: stray, entries: [], run: quiet, resolvePath: resolve }), { argv: stray });
  assert.equal(asked, 0, "nothing asks the distro when there is nothing to hide");
});

await check("the guard excludes a denied directory inside the workspace", async () => {
  resetDenyReadsCache();
  assert.deepEqual(await searchDenyGuard(INPUT), { argv: ["rg", "--json", "--regexp=hole", "--glob=!/secrets/**", "--", "."] });
});

await check("the guard refuses a target that resolves into a denied path", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "alias", "src"], resolvePath: async (linuxPath) => (linuxPath.endsWith("/alias") ? "/home/u/proj/secrets" : linuxPath) });
  assert.deepEqual(verdict, { refuse: "denied", path: "alias" });
});

await check("a target whose physical path cannot be resolved refuses the search", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, resolvePath: async () => { throw new Error("agent out"); } });
  assert.ok("refuse" in verdict, "the search is refused, not run unchecked");
  assert.equal(verdict.refuse, "unresolved");
});

await check("a failing denyReads probe refuses the search instead of skipping the check", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, run: async () => { throw new Error("boom"); } });
  assert.ok("refuse" in verdict, "the search is refused, not run unchecked");
  assert.equal(verdict.refuse, "unresolved");
});

await check("the guard refuses a spelling the excludes cannot follow before any probing", async () => {
  resetDenyReadsCache();
  // rg names what it walks by the target's own spelling, so an exclude written
  // relative to the working directory never fires for `..`: the listed
  // directory would be searched. The spelling alone decides — no probe, no
  // round trip.
  let asked = 0;
  const run = async () => { asked += 1; return FACTS; };
  const resolvePath = async (/** @type {string} */ linuxPath) => { asked += 1; return linuxPath; };
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", ".."], run, resolvePath }), { refuse: "spelling", path: ".." });
  assert.equal(asked, 0, "neither the probe nor the path resolver ran");
});

await check("the guard refuses an absolute target outside the working directory", async () => {
  resetDenyReadsCache();
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "/home/u"] }), { refuse: "spelling", path: "/home/u" });
});

await check("one stray target refuses the whole search by name, wherever it stands", async () => {
  resetDenyReadsCache();
  let asked = 0;
  const quiet = async () => { asked += 1; return FACTS; };
  const resolve = async (/** @type {string} */ linuxPath) => { asked += 1; return linuxPath; };
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "src", "src/../src"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "src/../src" }, "one stray target refuses the whole search, by name");
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "../proj", "src"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "../proj" }, "the offending target is named wherever it stands");
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "/home/u/proj/src/"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "/home/u/proj/src/" }, "an absolute spelling keeps no trailing slash");
  assert.equal(asked, 0, "the spelling is judged on the host, before any probe or resolution");
});

await check("an absolute target is refused when the working directory is reached through a symlink", async () => {
  resetDenyReadsCache();
  // rg matches an exclude against paths relative to its own — physical —
  // working directory, and names an absolute target's files by the spelling it
  // was given. With `/home/u/proj` a symlink to `/mnt/data/proj`, the file is
  // named `/home/u/proj/src/x` while the exclude is matched against
  // `/mnt/data/proj`: it never fires (measured on ripgrep 15.1.0). The guard
  // resolves the working directory once and refuses such a target.
  /** @type {string[]} */
  const asked = [];
  let probed = 0;
  const resolvePath = async (/** @type {string} */ linuxPath) => {
    asked.push(linuxPath);
    return linuxPath === CWD ? "/mnt/data/proj" : linuxPath.startsWith(`${CWD}/`) ? `/mnt/data/proj${linuxPath.slice(CWD.length)}` : linuxPath;
  };
  const run = async () => { probed += 1; return FACTS; };
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", `${CWD}/src`], run, resolvePath }), { refuse: "spelling", path: `${CWD}/src` });
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", CWD], run, resolvePath }), { refuse: "spelling", path: CWD }, "the working directory's own name is an absolute spelling too");
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "src", `${CWD}/src`], run, resolvePath }), { refuse: "spelling", path: `${CWD}/src` }, "the absolute target is the one named");
  assert.deepEqual(asked, [CWD, CWD, CWD], "each search asked for the working directory once, and for nothing else");
  assert.equal(probed, 0, "the list is not probed for a search that is refused");
});

await check("relative targets under a working directory reached through a symlink still get their excludes", async () => {
  resetDenyReadsCache();
  // rg names what a relative spelling walks relatively, so the exclude
  // relates to it whatever the working directory resolves to.
  const resolvePath = async (/** @type {string} */ linuxPath) => (linuxPath === CWD ? "/mnt/data/proj" : linuxPath.startsWith(`${CWD}/`) ? `/mnt/data/proj${linuxPath.slice(CWD.length)}` : linuxPath);
  const search = (/** @type {string} */ target) => searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", target], entries: ["~/proj/secrets", "~/proj/src/keys"], run: async () => "d /mnt/data/proj/secrets\nd /mnt/data/proj/src/keys\n", resolvePath });
  assert.deepEqual(await search("src"), { argv: ["rg", "--files", "--glob=!/src/keys/**", "--", "src"] });
  assert.deepEqual(await search("./src"), { argv: ["rg", "--files", "--glob=!/src/keys/**", "--", "./src"] });
  assert.deepEqual(await search("."), { argv: ["rg", "--files", "--glob=!/secrets/**", "--glob=!/src/keys/**", "--", "."] });
});

await check("the working directory is resolved only when a target is spelled absolutely", async () => {
  resetDenyReadsCache();
  /** @type {string[]} */
  const asked = [];
  const resolvePath = async (/** @type {string} */ linuxPath) => { asked.push(linuxPath); return linuxPath; };
  await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "src", "lib"], resolvePath });
  assert.deepEqual(asked, [`${CWD}/src`, `${CWD}/lib`], "one resolution per relative target, none for the working directory");
  asked.length = 0;
  await searchDenyGuard({ ...INPUT, argv: ["rg", "--files"], resolvePath });
  assert.deepEqual(asked, [CWD], "the default target is resolved once: the working directory is not resolved again for it");
  // An absolute target equal to cwd reuses the already-resolved working directory.
  asked.length = 0;
  const absolute = await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", CWD], resolvePath });
  assert.deepEqual(asked, [CWD], "an absolute cwd target reuses the working directory resolution");
  assert.deepEqual(absolute, { argv: ["rg", "--files", "--glob=!/secrets/**", "--", CWD] }, "and a working directory that is its own physical path leaves the target accepted");
  // An absolute subdirectory target resolves the working directory first, then the target.
  asked.length = 0;
  await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", `${CWD}/src`], resolvePath });
  assert.deepEqual(asked, [CWD, `${CWD}/src`], "the working directory is resolved once, before the subdirectory target");
});

await check("an absolute target whose working directory cannot be resolved refuses the search as unchecked", async () => {
  resetDenyReadsCache();
  let probed = 0;
  const verdict = await searchDenyGuard({
    ...INPUT,
    argv: ["rg", "--files", "--", `${CWD}/src`],
    run: async () => { probed += 1; return FACTS; },
    resolvePath: async (/** @type {string} */ linuxPath) => {
      if (linuxPath === CWD) throw new Error("agent out");
      return linuxPath;
    },
  });
  assert.ok("refuse" in verdict, "the search is refused, not run on a spelling that was not checked");
  assert.equal(verdict.refuse, "unresolved");
  assert.ok("detail" in verdict);
  assert.equal(verdict.detail, "agent out");
  assert.equal(probed, 0, "the list is not probed first");
});

await check("the guard escapes the glob syntax of a denied path", async () => {
  resetDenyReadsCache();
  // Unescaped, `d[1]/**` is a character class that matches `d1/` and leaves
  // the listed directory `d[1]` searched.
  const verdict = await searchDenyGuard({ ...INPUT, entries: ["~/proj/d[1]"], run: async () => "d /home/u/proj/d[1]\n" });
  assert.ok("argv" in verdict, "the search runs");
  assert.deepEqual(verdict.argv, ["rg", "--json", "--regexp=hole", "--glob=!/d\\[1\\]/**", "--", "."]);
});

await check("a refused entry refuses the search as unchecked, carrying the entry's refusal", async () => {
  resetDenyReadsCache();
  // `~/.ssh` is a symlink to the Windows side: another letter case of its
  // physical path names the same file, so the list cannot hold. The guard
  // does not fall back to searching against the entries that would work.
  const entry = "/mnt/c/Users/me/.ssh";
  let resolved = 0;
  const verdict = await searchDenyGuard({
    ...INPUT,
    entries: [entry],
    run: async () => "c 0\n",
    resolvePath: async (/** @type {string} */ linuxPath) => { resolved += 1; return linuxPath; },
  });
  assert.ok("refuse" in verdict, "the search is refused, not run against a list that cannot hold");
  assert.equal(verdict.refuse, "unresolved");
  assert.ok("detail" in verdict);
  assert.match(verdict.detail, /^Invalid denyReads entry "\/mnt\/c\/Users\/me\/\.ssh": it resolves to a path on a case-insensitive file system/u, "the resolver's own refusal rides along, as it does on the other planes");
  assert.equal(resolved, 0, "no target is resolved once the list is refused");
});

await check("the default target is refused when the working directory lies inside a denied path", async () => {
  resetDenyReadsCache();
  // The tool names no path: rg would walk the working directory, and the
  // working directory is itself inside the listed directory.
  const inside = `${CWD}/secrets/keys`;
  assert.deepEqual(await searchDenyGuard({ ...INPUT, cwd: inside, argv: ["rg", "--files"] }), { refuse: "denied", path: "." }, "the default target is the working directory, refused by that name");
  assert.deepEqual(await searchDenyGuard({ ...INPUT, cwd: inside, argv: ["rg", "--files", "--", "."] }), { refuse: "denied", path: "." });
  assert.deepEqual(await searchDenyGuard({ ...INPUT, cwd: inside, argv: ["rg", "--files", "--", "./"] }), { refuse: "denied", path: "./" }, "named by the spelling the model gave");
});

await check("an unresolved refusal carries the distro's own reason", async () => {
  resetDenyReadsCache();
  const target = await searchDenyGuard({ ...INPUT, resolvePath: async () => { throw new Error("agent out"); } });
  assert.ok("refuse" in target, "a target that will not resolve refuses the search");
  assert.equal(target.refuse, "unresolved");
  assert.ok("detail" in target);
  assert.equal(target.detail, "agent out", "and reports why");
  // The facts of the first call are still fresh; forget them so the next one
  // runs the probe again.
  resetDenyReadsCache();
  const probe = await searchDenyGuard({ ...INPUT, run: async () => { throw new Error("boom"); } });
  assert.ok("refuse" in probe, "a probe that fails refuses the search");
  assert.equal(probe.refuse, "unresolved");
  assert.ok("detail" in probe);
  assert.match(probe.detail, /boom/, "the probe's failure is named inside the refusal");
});

await check("a list whose entries all resolve to nothing leaves the argv untouched and resolves no target", async () => {
  resetDenyReadsCache();
  let resolved = 0;
  const verdict = await searchDenyGuard({ ...INPUT, run: async () => "m 0\n", resolvePath: async (linuxPath) => { resolved += 1; return linuxPath; } });
  assert.deepEqual(verdict, { argv: ARGV });
  assert.equal(resolved, 0, "no target needs a physical path when nothing is hidden");
});

await check("the guard checks the working directory when the argv names no target", async () => {
  resetDenyReadsCache();
  /** @type {string[]} */
  const asked = [];
  const verdict = await searchDenyGuard({ ...INPUT, argv: ["rg", "--files"], resolvePath: async (linuxPath) => { asked.push(linuxPath); return linuxPath; } });
  assert.deepEqual(asked, [CWD], "the default target is the working directory");
  assert.deepEqual(verdict, { argv: ["rg", "--files", "--glob=!/secrets/**"] }, "without a `--` the exclude is appended");
});

await check("unsafe rg flags and pre-separator positional targets are refused before any probe", async () => {
  resetDenyReadsCache();
  let probed = 0;
  const run = async () => { probed += 1; return FACTS; };
  for (const [argv, expectedPath] of /** @type {Array<[string[], string]>} */ ([
    [["rg", "-L", "--files", "--", "."], "-L"],
    [["rg", "-nL", "--files", "--", "."], "-nL"],
    [["rg", "--follow", "--files", "--", "."], "--follow"],
    [["rg", "-f", "/etc/passwd", "--", "."], "-f"],
    [["rg", "--ignore-file=/etc/passwd", "--", "."], "--ignore-file=/etc/passwd"],
    [["rg", "--files", "/home/u/.ssh", "--", "."], "/home/u/.ssh"],
  ])) {
    const verdict = await searchDenyGuard({ ...INPUT, argv, run });
    assert.deepEqual(verdict, { refuse: "spelling", path: expectedPath }, `argv ${JSON.stringify(argv)} is refused`);
  }
  assert.equal(probed, 0, "unsafe argv is refused before probing the distro");
});

await check("the guard probes through the caller's transport and distro, not the resident", async () => {
  resetDenyReadsCache();
  /** @type {string[][]} */
  const probes = [];
  await searchDenyGuard({ ...INPUT, wslPath: "C:\\Windows\\System32\\wsl.exe", distro: "debian", run: async (argv) => { probes.push(argv); return FACTS; } });
  const probe = probes[0];
  assert.equal(probe?.[0], "C:\\Windows\\System32\\wsl.exe", "the probe is a one-shot wsl.exe launch on the row's path");
  assert.deepEqual(probe?.slice(1, 3), ["-d", "debian"]);
  assert.deepEqual(probe?.slice(-1), ["~/proj/secrets"], "the entry rides the probe verbatim");
});

await check("aborting while the denyReads probe is in flight settles immediately as unresolved", async () => {
  resetDenyReadsCache();
  try {
    const controller = new AbortController();
    const pending = searchDenyGuard({
      ...INPUT,
      run: () => new Promise(() => {}),
      signal: controller.signal,
    });
    controller.abort(new Error("search cancelled"));
    const verdict = await pending;
    assert.ok("refuse" in verdict);
    assert.equal(verdict.refuse, "unresolved");
    if ("detail" in verdict) assert.match(verdict.detail, /search cancelled/);
  } finally {
    resetDenyReadsCache();
  }
});

await runChecks("search-deny");
