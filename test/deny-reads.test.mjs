/**
 * Assertion checks for the deny-reads resolver: the configured-spelling rule,
 * the probe argv, the parse of the probe's facts into masks and skipped
 * entries, the outermost-entry filter, the deny checks, and the once-per-list
 * cache with its fail-closed probe.
 *
 *   node test/deny-reads.test.mjs
 */
import assert from "node:assert/strict";
import {
  DENY_FACTS_TTL_MS,
  DenyReadError,
  DenyReadsProbeError,
  EMPTY_DENY_MASKS,
  denyReadsConflict,
  denyReadsProbeArgv,
  denyReadsProbeScript,
  isDeniedReadPath,
  parseDenyReadsFacts,
  resetDenyReadsCache,
  resolveDenyMasks,
  validateDenyReadsConfig,
} from "../lib/deny-reads.js";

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

const FACTS = "d /home/u/.ssh\nf /home/u/.git-credentials\nm 2\no 3\nh 4\n";
const ENTRIES = ["~/.ssh", "~/.git-credentials", "/absent", "/dev/tty", "~/later"];

await check("validateDenyReadsConfig accepts ~, ~/... and absolute Linux paths; refuses every other spelling", async () => {
  validateDenyReadsConfig(["~", "~/.ssh", "/etc/secret"]);
  validateDenyReadsConfig(undefined);
  for (const bad of ["relative/path", "C:\\Users", "\\\\wsl.localhost\\ubuntu\\etc", "~user/.ssh", "", "a\nb"]) {
    assert.throws(() => validateDenyReadsConfig([bad]), /denyReads: /, JSON.stringify(bad));
  }
});

await check("denyReadsProbeArgv runs the script in the distro with the entries as arguments", async () => {
  assert.deepEqual(denyReadsProbeArgv("wsl.exe", "ubuntu", ["~/.ssh", "/etc/x"]), ["wsl.exe", "-d", "ubuntu", "--exec", "sh", "-c", denyReadsProbeScript(), "wsl-deny-reads", "~/.ssh", "/etc/x"]);
  assert.deepEqual(denyReadsProbeArgv("wsl.exe", "", ["~"]).slice(0, 3), ["wsl.exe", "--exec", "sh"]);
});

await check("parseDenyReadsFacts splits directories, files and the skipped entries", async () => {
  assert.deepEqual(parseDenyReadsFacts(FACTS, ENTRIES), {
    masks: { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] },
    skipped: [
      { entry: "/absent", reason: "missing" },
      { entry: "/dev/tty", reason: "type" },
      { entry: "~/later", reason: "home" },
    ],
  });
});

await check("nested and duplicate entries keep only the outermost mask", async () => {
  const facts = "f /home/u/.ssh/id\nd /home/u/.ssh\nd /home/u\nf /home/u/.ssh/id\nf /home/u/creds\n";
  assert.deepEqual(parseDenyReadsFacts(facts, ["a", "b", "c", "d", "e"]).masks, { dirs: ["/home/u"], files: [] });
});

await check("isDeniedReadPath matches a directory's subtree and a file exactly", async () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/creds"] };
  for (const hidden of ["/home/u/.ssh", "/home/u/.ssh/id", "/home/u/creds"]) assert.equal(isDeniedReadPath(hidden, masks), true, hidden);
  for (const visible of ["/home/u/.sshx", "/home/u/creds/x", "/other", "/home"]) assert.equal(isDeniedReadPath(visible, masks), false, visible);
});

await check("denyReadsConflict names the first root equal to or under a denied path", async () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/creds"] };
  assert.equal(denyReadsConflict(masks, ["/home/u/proj", "/home/u/.ssh/work"]), "/home/u/.ssh/work");
  assert.equal(denyReadsConflict(masks, ["/home/u/creds"]), "/home/u/creds");
  assert.equal(denyReadsConflict(masks, ["/home/u/proj", "/home"]), undefined);
});

await check("resolveDenyMasks probes once per distro and list, and re-probes after the TTL", async () => {
  resetDenyReadsCache();
  let calls = 0;
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const run = async () => { calls += 1; return FACTS; };
    const input = { entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run };
    assert.deepEqual((await resolveDenyMasks(input)).masks, { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] });
    await resolveDenyMasks(input);
    assert.equal(calls, 1, "the second call reused the cached facts");
    now += DENY_FACTS_TTL_MS;
    await resolveDenyMasks(input);
    assert.equal(calls, 2, "an entry created after the first probe is picked up once the facts expire");
    await resolveDenyMasks({ ...input, distro: "debian" });
    assert.equal(calls, 3, "another distro is another probe");
  } finally {
    Date.now = realNow;
  }
});

await check("an empty list is the empty masks, with no probe", async () => {
  resetDenyReadsCache();
  let called = 0;
  const resolved = await resolveDenyMasks({ entries: [], wslPath: "wsl.exe", distro: "ubuntu", run: async () => { called += 1; return ""; } });
  assert.deepEqual(resolved, { masks: EMPTY_DENY_MASKS, skipped: [] });
  assert.equal(called, 0);
});

await check("a failed probe throws DenyReadsProbeError and is retried", async () => {
  resetDenyReadsCache();
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls === 1) throw new Error("boom"); return FACTS; };
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run: flaky }),
    (error) => error instanceof DenyReadsProbeError,
  );
  assert.equal((await resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run: flaky })).masks.dirs.length, 1);
  assert.equal(calls, 2, "a failure is not cached");
});

await check("a truncated probe output is refused and retried, never read as a smaller list", async () => {
  resetDenyReadsCache();
  let calls = 0;
  const run = async () => { calls += 1; return calls === 1 ? "d /home/u/.ssh\n" : FACTS; };
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run }),
    (error) => error instanceof DenyReadsProbeError,
  );
  assert.equal((await resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run })).skipped.length, 3, "the retry reads the complete facts");
  assert.equal(calls, 2);
});

await check("output that is not the probe's is refused", async () => {
  resetDenyReadsCache();
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run: async () => "some banner from wsl.exe\n" }),
    (error) => error instanceof DenyReadsProbeError,
  );
});

await check("an invalid entry throws DenyReadError naming it, before any probe", async () => {
  resetDenyReadsCache();
  let called = 0;
  await assert.rejects(
    () => resolveDenyMasks({ entries: ["~/.ssh", "relative"], wslPath: "wsl.exe", distro: "ubuntu", run: async () => { called += 1; return ""; } }),
    (error) => error instanceof DenyReadError && error.entry === "relative",
  );
  assert.equal(called, 0);
});

await check("masks.dirs with trailing slashes normalize and still match", () => {
  const parsed = parseDenyReadsFacts("d /home/u/.ssh/\nf /home/u/.netrc\n", ["~/.ssh/", "~/.netrc"]);
  assert.deepEqual(parsed.masks, { dirs: ["/home/u/.ssh"], files: ["/home/u/.netrc"] });
  assert.equal(isDeniedReadPath("/home/u/.ssh", { dirs: ["/home/u/.ssh/"], files: [] }), true);
  assert.equal(isDeniedReadPath("/home/u/.ssh/id_ed25519", { dirs: ["/home/u/.ssh/"], files: [] }), true);
  assert.equal(denyReadsConflict({ dirs: ["/home/u/.ssh/"], files: [] }, ["/home/u/.ssh"]), "/home/u/.ssh");
});

for (const [name, fn] of checks) await runCheck(name, fn);
console.log(`\n${passed} deny-reads checks pass`);
