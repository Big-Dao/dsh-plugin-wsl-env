/**
 * Assertion checks for the search deny guard: the check a distro search runs
 * before rg starts when the row carries a `denyReads` list — the empty list's
 * zero-cost pass-through, the exclude a listed path inside the workspace
 * adds, the refusal of a target that resolves into a listed path, and the
 * fail-closed refusals when neither the list nor a target can be resolved.
 *
 *   node test/search-deny.test.mjs
 */
import assert from "node:assert/strict";
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import { searchDenyGuard } from "../lib/search-deny.js";

let passed = 0;
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Defers one check; the loop at the bottom runs each through `runCheck`.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const runCheck = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

const CWD = "/home/u/proj";
const ARGV = ["rg", "--json", "--regexp=hole", "--", "."];
const FACTS = "d /home/u/proj/secrets\n";
const INPUT = { argv: ARGV, cwd: CWD, entries: ["~/proj/secrets"], wslPath: "wsl.exe", distro: "ubuntu", run: async () => FACTS, resolvePath: async (/** @type {string} */ linuxPath) => linuxPath };

await check("an empty denyReads leaves the argv alone and probes nothing", async () => {
  resetDenyReadsCache();
  let called = 0;
  const verdict = await searchDenyGuard({ ...INPUT, entries: [], run: async () => { called += 1; return ""; } });
  assert.deepEqual(verdict, { argv: ARGV });
  assert.equal(called, 0);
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

await check("a target spelled outside the working directory is refused before anything asks the distro", async () => {
  resetDenyReadsCache();
  // rg names what it walks by the target's own spelling, so an exclude written
  // relative to the working directory never fires for `../proj`: the denied
  // directory would be searched. The spelling alone decides — no probe, no
  // round trip.
  let asked = 0;
  const quiet = async () => { asked += 1; return FACTS; };
  const resolve = async (/** @type {string} */ linuxPath) => { asked += 1; return linuxPath; };
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "../proj"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "../proj" });
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "/home/u"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "/home/u" });
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "src", "src/../src"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "src/../src" }, "one stray target refuses the whole search, by name");
  assert.deepEqual(await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "../proj", "src"], run: quiet, resolvePath: resolve }), { refuse: "spelling", path: "../proj" }, "the offending target is named wherever it stands");
  assert.equal(asked, 0, "the spelling is judged on the host, before any probe or resolution");
});

await check("the guard escapes the glob syntax of a denied path", async () => {
  resetDenyReadsCache();
  // Unescaped, `d[1]/**` is a character class that matches `d1/` and leaves
  // the listed directory `d[1]` searched.
  const verdict = await searchDenyGuard({ ...INPUT, entries: ["~/proj/d[1]"], run: async () => "d /home/u/proj/d[1]\n" });
  assert.ok("argv" in verdict, "the search runs");
  assert.deepEqual(verdict.argv, ["rg", "--json", "--regexp=hole", "--glob=!/d\\[1\\]/**", "--", "."]);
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

for (const [name, fn] of checks) await runCheck(name, fn);
console.log(`\n${passed} search-deny checks pass`);
