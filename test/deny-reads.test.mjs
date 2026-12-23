/**
 * Assertion checks for the deny-reads resolver: the configured-spelling rule,
 * the probe argv, the parse of the probe's facts into masks, skipped entries
 * and refused entries, the outermost-entry filter, the deny checks, and the
 * once-per-list cache with its fail-closed probe.
 *
 * The probe body itself runs here too, under the local `sh` — the same
 * `sh -c` text the distro runs, with stand-ins for the tools its case check
 * needs. A POSIX host only: on Windows those checks defer through
 * `test/skip.mjs` and print SKIP, never a borrowed PASS.
 *
 *   node test/deny-reads.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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
import { newTally, runCheck, skip, summaryLine } from "./skip.mjs";

/** The suite's totals: a check this host cannot run counts as skipped, never as passed. */
const tally = newTally();
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Defers one check; the loop at the bottom runs each through `runCheck`.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);

const POSIX = process.platform !== "win32";
/**
 * The absolute path of the host's `sh`: a stand-in PATH must not hide the
 * interpreter that is about to run the probe body.
 */
const SH = POSIX ? spawnSync("sh", ["-c", "command -v sh"], { encoding: "utf8" }).stdout.trim() : "";

/**
 * Defer the current check unless this host can run the probe body.
 */
const needPosix = () => {
  if (!POSIX) skip("the probe body is a POSIX sh script");
};

/**
 * The absolute path of one of the host's commands, or undefined when it has none.
 * @param {string} name - the command.
 * @returns {string | undefined} its path.
 */
const pathOf = (name) => {
  const found = spawnSync(SH, ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
  return found.length > 0 ? found : undefined;
};

/**
 * Whether this host's `sh` runs a stand-in command placed first on PATH. A
 * multi-call BusyBox `sh` may run its own applets ahead of PATH, which makes
 * a stand-in `stat` or `tr` unreachable; the checks that place one defer
 * there instead of failing on a fixture the host will not honor.
 */
const STAND_IN_HONORED = (() => {
  if (!POSIX) return false;
  const scratch = mkdtempSync(join(tmpdir(), "wsl-deny-reads-standin-"));
  try {
    writeFileSync(join(scratch, "stat"), "#!/bin/sh\necho stand-in\n", { mode: 0o755 });
    const found = spawnSync(SH, ["-c", "command -v stat"], { encoding: "utf8", env: { ...process.env, PATH: scratch } }).stdout.trim();
    return found === join(scratch, "stat");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
})();

/**
 * Defer the current check unless a stand-in tool placed on PATH is honored.
 */
const needStandIn = () => {
  if (!STAND_IN_HONORED) skip("this sh runs its own applets ahead of PATH, so a stand-in stat or tr cannot be placed");
};

/**
 * The probe body under the local `sh`, exactly as `denyReadsProbeArgv` hands
 * it to the distro: the same `-c` text, with the entries as arguments.
 * @param {string[]} entries - the configured entries.
 * @param {NodeJS.ProcessEnv} [env] - environment entries laid over the test's own.
 * @returns {import("node:child_process").SpawnSyncReturns<string>} the run's status, stdout and stderr.
 */
const probeLocally = (entries, env = {}) => spawnSync(SH, denyReadsProbeArgv("wsl.exe", "", entries).slice(3), { encoding: "utf8", env: { ...process.env, ...env } });

/**
 * A stand-in tool: a `#!/bin/sh` file on a scratch directory, first on PATH.
 * @param {string} bin - the directory the stand-in tools live in.
 * @param {string} name - the tool's name.
 * @param {string} body - the script's lines, after the interpreter line.
 * @returns {void}
 */
const standIn = (bin, name, body) => {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}`, { mode: 0o755 });
};

/**
 * Link the host's real command into a stand-in directory, when it has one.
 * @param {string} bin - the directory the stand-in tools live in.
 * @param {string} name - the command to link.
 * @returns {void}
 */
const linkReal = (bin, name) => {
  const real = pathOf(name);
  assert.ok(real !== undefined, `precondition: the host has ${name}`);
  mkdirSync(bin, { recursive: true });
  symlinkSync(real, join(bin, name));
};

/**
 * A scratch directory on a case-sensitive file system. On a case-insensitive
 * one (macOS) the probe body rightly refuses every entry under it, so a check
 * that expects a masked entry defers instead.
 * @returns {string} the directory.
 */
const scratchDir = () => {
  const scratch = mkdtempSync(join(tmpdir(), "wsl-deny-reads-"));
  mkdirSync(join(scratch, "CaseProbe"));
  if (!existsSync(join(scratch, "CASEPROBE"))) return scratch;
  rmSync(scratch, { recursive: true, force: true });
  skip("the temp directory lies on a case-insensitive file system");
};

const FACTS = "d /home/u/.ssh\nf /home/u/.git-credentials\nm 2\no 3\nh 4\n";
const ENTRIES = ["~/.ssh", "~/.git-credentials", "/absent", "/dev/tty", "~/later"];
/** A list with a Windows-side path and a distro-side one, for the refusals. */
const DRIVE = "/mnt/c/Users/me/.ssh";
const MIXED = [DRIVE, "/etc/hosts"];

await check("validateDenyReadsConfig accepts ~, ~/... and absolute Linux paths; refuses every other spelling", async () => {
  validateDenyReadsConfig(["~", "~/.ssh", "/etc/secret"]);
  validateDenyReadsConfig(undefined);
  for (const bad of ["relative/path", "C:\\Users", "\\\\wsl.localhost\\ubuntu\\etc", "~user/.ssh", "", "a\nb", "~/a\rb"]) {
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
    refused: [],
  });
});

await check("parseDenyReadsFacts reports a refused entry apart from masks and skipped, and throws nothing", async () => {
  const parsed = parseDenyReadsFacts(`c 0\nf /etc/hosts\nu 2\nm 3\nn 4\n`, [DRIVE, "/etc/hosts", "/mnt/data/key", "/absent", "/home/u/café"]);
  assert.deepEqual(parsed.masks, { dirs: [], files: ["/etc/hosts"] }, "a refused entry adds no mask");
  assert.deepEqual(parsed.refused, [
    { entry: DRIVE, reason: "case" },
    { entry: "/mnt/data/key", reason: "unverified" },
    { entry: "/home/u/café", reason: "unicode" },
  ], "each refusal names its entry and why the probe refused it");
  assert.deepEqual(parsed.skipped, [{ entry: "/absent", reason: "missing" }], "a refusal is not a skipped entry");
  // An index the list does not have names no entry, exactly as for a skipped one.
  assert.deepEqual(parseDenyReadsFacts("c 9\nu 9\n", ["/etc/hosts"]).refused, []);
  assert.deepEqual(parseDenyReadsFacts("m 99\no -1\nh 5\n", ["/etc/hosts"]).skipped, []);
});

await check("nested and duplicate entries keep only the outermost mask", async () => {
  const facts = "f /home/u/.ssh/id\nd /home/u/.ssh\nd /home/u\nf /home/u/.ssh/id\nf /home/u/creds\n";
  assert.deepEqual(parseDenyReadsFacts(facts, ["a", "b", "c", "d", "e"]).masks, { dirs: ["/home/u"], files: [] });
});

await check("isDeniedReadPath matches a directory's subtree and a file exactly", async () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/creds"] };
  for (const hidden of ["/home/u/.ssh", "/home/u/.ssh/id", "/home/u/creds", "/home/u//.ssh/./id", "/home/u/work/../.ssh/config", "/home/u/.ssh/../creds"]) assert.equal(isDeniedReadPath(hidden, masks), true, hidden);
  for (const visible of ["/home/u/.sshx", "/home/u/creds/x", "/other", "/home"]) assert.equal(isDeniedReadPath(visible, masks), false, visible);
});

await check("EMPTY_DENY_MASKS exposes frozen empty arrays", async () => {
  assert.equal(Object.isFrozen(EMPTY_DENY_MASKS), true);
  assert.equal(Object.isFrozen(EMPTY_DENY_MASKS.dirs), true);
  assert.equal(Object.isFrozen(EMPTY_DENY_MASKS.files), true);
  assert.deepEqual(EMPTY_DENY_MASKS, { dirs: [], files: [] });
});

await check("denyReadsConflict names the first root equal to or under a denied path", async () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/creds"] };
  assert.equal(denyReadsConflict(masks, ["/home/u/proj", "/home/u/.ssh/work"]), "/home/u/.ssh/work");
  assert.equal(denyReadsConflict(masks, ["/home/u/creds"]), "/home/u/creds");
  assert.equal(denyReadsConflict({ dirs: ["/home/u//.ssh/"], files: ["/home/u/./creds"] }, ["/home/u/work/../.ssh/cache"]), "/home/u/work/../.ssh/cache");
  assert.equal(denyReadsConflict(masks, ["/home/u/proj", "/home"]), undefined);
});

await check("resolveDenyMasks probes once per distro and list, and re-probes after the TTL", async () => {
  resetDenyReadsCache();
  let calls = 0;
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    // The runner answers the list it was handed: the five facts above for
    // ENTRIES, and one skipped entry per entry for any other list.
    const run = async (/** @type {string[]} */ argv) => {
      calls += 1;
      const named = argv.slice(argv.indexOf("wsl-deny-reads") + 1);
      return named.join("\u0000") === ENTRIES.join("\u0000") ? FACTS : named.map((_, index) => `m ${index}\n`).join("");
    };
    const input = { entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run };
    assert.deepEqual((await resolveDenyMasks(input)).masks, { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] });
    await resolveDenyMasks(input);
    assert.equal(calls, 1, "the second call reused the cached facts");
    now += DENY_FACTS_TTL_MS;
    await resolveDenyMasks(input);
    assert.equal(calls, 2, "an entry created after the first probe is picked up once the facts expire");
    await resolveDenyMasks({ ...input, distro: "debian" });
    assert.equal(calls, 3, "another distro is another probe");
    // The list is part of the key, not only the distro: the same distro with
    // another list must not be answered with the first list's facts.
    await resolveDenyMasks({ ...input, entries: [...ENTRIES] });
    assert.equal(calls, 3, "an equal list on the same transport and distro is the same probe");
    await resolveDenyMasks({ ...input, entries: ["~/.aws"] });
    assert.equal(calls, 4, "another list on the same distro is another probe");
    await resolveDenyMasks({ ...input, entries: ["~/.aws"] });
    assert.equal(calls, 4, "and that one is remembered like any other");
    await resolveDenyMasks({ ...input, entries: ["~/.aws"], wslPath: "C:\\Windows\\System32\\wsl.exe" });
    assert.equal(calls, 5, "another transport is another probe");
    await resolveDenyMasks({ ...input, entries: ENTRIES });
    assert.equal(calls, 5, "and going back to the first list reuses its facts: the two lists are remembered side by side");
  } finally {
    Date.now = realNow;
  }
});

await check("a refused entry throws DenyReadError naming it, with why the mask cannot hold and the way out", async () => {
  resetDenyReadsCache();
  // `c`: another letter case of the Windows-side path names the same file.
  await assert.rejects(
    () => resolveDenyMasks({ entries: MIXED, wslPath: "wsl.exe", distro: "ubuntu", run: async () => "c 0\nf /etc/hosts\n" }),
    (error) => error instanceof DenyReadError
      && error.entry === DRIVE
      && error.message === `Invalid denyReads entry ${JSON.stringify(DRIVE)}: ${error.reason}`
      && /case-insensitive file system/u.test(error.reason)
      && /hides nothing from commands, file tools or search/u.test(error.reason)
      && /Move the path into the distro's own file system or remove the entry/u.test(error.reason)
      && /interopVisibility: masked on the wsl-shell row/u.test(error.reason),
  );
  resetDenyReadsCache();
  // `u`: the distro could not run the check. The entry is named all the same;
  // the reason lists what may be missing, since the probe reports one tag.
  await assert.rejects(
    () => resolveDenyMasks({ entries: MIXED, wslPath: "wsl.exe", distro: "ubuntu", run: async () => "u 0\nf /etc/hosts\n" }),
    (error) => error instanceof DenyReadError
      && error.entry === DRIVE
      && /could not confirm that no other letter case of the path names the same file/u.test(error.reason)
      && /stat or tr/u.test(error.reason)
      && /device and inode/u.test(error.reason)
      && /line break or leading or trailing whitespace/u.test(error.reason)
      && /Install the distro's stat and tr commands, or remove the entry/u.test(error.reason),
  );
  // The first refused entry in list order is the one named.
  resetDenyReadsCache();
  await assert.rejects(
    () => resolveDenyMasks({ entries: MIXED, wslPath: "wsl.exe", distro: "ubuntu", run: async () => "c 0\nu 1\n" }),
    (error) => error instanceof DenyReadError && error.entry === DRIVE,
  );
});

await check("a refusal is a fact: it is remembered for the TTL and probed again after it", async () => {
  resetDenyReadsCache();
  let calls = 0;
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const input = { entries: MIXED, wslPath: "wsl.exe", distro: "ubuntu", run: async () => { calls += 1; return "c 0\nf /etc/hosts\n"; } };
    const refused = (/** @type {unknown} */ error) => error instanceof DenyReadError && error.entry === DRIVE;
    await assert.rejects(() => resolveDenyMasks(input), refused);
    await assert.rejects(() => resolveDenyMasks(input), refused);
    assert.equal(calls, 1, "a misconfigured list does not probe the distro on every call");
    now += DENY_FACTS_TTL_MS;
    await assert.rejects(() => resolveDenyMasks(input), refused);
    assert.equal(calls, 2, "and the next resolution after the TTL probes again, so a repaired path is picked up");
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

await check("one caller aborting an in-flight probe rejects immediately without cancelling concurrent callers", async () => {
  resetDenyReadsCache();
  let calls = 0;
  /** @type {(value: string) => void} */
  let finish = () => {};
  /** @type {() => Promise<string>} */
  const run = () => {
    calls += 1;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const controller = new AbortController();
  const reason = new Error("caller cancelled");
  const aborted = resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run, signal: controller.signal });
  const peer = resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run });
  controller.abort(reason);
  await assert.rejects(
    () => aborted,
    (error) => error === reason && !(error instanceof DenyReadsProbeError),
  );
  assert.equal(calls, 1, "both concurrent callers share one probe");
  finish(FACTS);
  assert.deepEqual((await peer).masks, { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] });
  await resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run });
  assert.equal(calls, 1, "the settled probe remains cached for later callers");
});

await check("a cached resolution rejects an already-aborted caller promptly without re-probing", async () => {
  resetDenyReadsCache();
  let calls = 0;
  const run = async () => {
    calls += 1;
    return FACTS;
  };
  await resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run });
  const controller = new AbortController();
  const reason = new Error("caller already cancelled");
  controller.abort(reason);
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run, signal: controller.signal }),
    (error) => error === reason && !(error instanceof DenyReadsProbeError),
  );
  assert.equal(calls, 1, "the cached branch still honors the waiting caller's own cancellation");
});

await check("masks.dirs with trailing slashes normalize and still match", () => {
  const parsed = parseDenyReadsFacts("d /home/u/.ssh/\nf /home/u/.netrc\n", ["~/.ssh/", "~/.netrc"]);
  assert.deepEqual(parsed.masks, { dirs: ["/home/u/.ssh"], files: ["/home/u/.netrc"] });
  assert.equal(isDeniedReadPath("/home/u/.ssh", { dirs: ["/home/u/.ssh/"], files: [] }), true);
  assert.equal(isDeniedReadPath("/home/u/.ssh/id_ed25519", { dirs: ["/home/u/.ssh/"], files: [] }), true);
  assert.equal(denyReadsConflict({ dirs: ["/home/u/.ssh/"], files: [] }, ["/home/u/.ssh"]), "/home/u/.ssh");
});

// --- the probe body, under the local sh --------------------------------------

await check("the probe body refuses a path another letter case of which names the same object (c)", async () => {
  needPosix();
  needStandIn();
  const scratch = scratchDir();
  try {
    const bin = join(scratch, "bin");
    linkReal(bin, "tr");
    linkReal(bin, "readlink");
    const PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    const dir = join(scratch, "dir with letters");
    const numeric = join(scratch, "123");
    mkdirSync(dir);
    mkdirSync(numeric);
    // A stand-in `stat` answering one device:inode for every path: as far as
    // the body can tell, every case variant names the same file.
    standIn(bin, "stat", "echo 7:7\n");
    const folded = probeLocally([dir, numeric], { PATH });
    assert.equal(folded.status, 0, folded.stderr);
    assert.equal(folded.stdout, "c 0\nc 1\n", "an existing entry is refused by index, one line each, naming no path");
    // A Windows drive does not fold as a whole: its mount point (`/mnt/c`) is
    // a directory on the distro's own, case-sensitive file system, and only
    // what lies below it folds. This stand-in folds the NAME alone, under a
    // directory spelled exactly — the body has to look past every ancestor
    // that does not fold and still try the last segment.
    standIn(bin, "stat", 'b=${4##*/}; d=${4%/*}\nlb=$(printf \'%s\' "$b" | tr \'[:upper:]\' \'[:lower:]\')\n[ "$d" = "$FOLD_DIR" ] && [ "$lb" = "$FOLD_BASE" ] && echo 7:7 || echo 7:8\n');
    const real = realpathSync(scratch);
    const nameOnly = { PATH, FOLD_DIR: real, FOLD_BASE: "dir with letters" };
    const lastName = probeLocally([dir], nameOnly);
    assert.equal(lastName.status, 0, lastName.stderr);
    assert.equal(lastName.stdout, "c 0\n", "the fold is found on the last segment although no ancestor folds");
    assert.equal(probeLocally([numeric], { PATH, FOLD_DIR: real, FOLD_BASE: "123" }).stdout, `d ${realpathSync(numeric)}\n`, "a name without letters has no other case to be reached under");
    // Control: nothing folds — the stand-in answers another identity for
    // every path but the entry itself — and the directory stays masked. The
    // body compares identities; it does not merely see two answers.
    standIn(bin, "stat", '[ "$4" = "$SAME" ] && echo 7:7 || echo 7:8\n');
    const control = probeLocally([dir], { PATH, SAME: dir });
    assert.equal(control.status, 0, control.stderr);
    assert.equal(control.stdout, `d ${realpathSync(dir)}\n`);
    // The retry with the OTHER case is load-bearing on its own. An entry
    // already spelled in upper case yields no candidate from the first fold
    // (upper leaves it unchanged), so only the second try — lower — can find
    // the hit. A stat that answers the entry and its lower-cased spelling
    // alike is therefore refused; with the retry gone the body would find no
    // candidate at all and report the entry masked.
    const upper = join(scratch, "DIR WITH LETTERS");
    mkdirSync(upper);
    standIn(bin, "stat", '[ "$4" = "$SAME1" ] || [ "$4" = "$SAME2" ] && echo 7:7 || echo 7:8\n');
    const retried = probeLocally([upper], { PATH, SAME1: join(real, "DIR WITH LETTERS"), SAME2: join(real, "dir with letters") });
    assert.equal(retried.status, 0, retried.stderr);
    assert.equal(retried.stdout, "c 0\n", "a hit found only on the second fold direction still refuses the entry");
    // The carried remainder is load-bearing too. A list whose leaf has no
    // letters of its own (`Keys/123`) can only fold at the ancestor, and the
    // candidate there must carry the leaf (`KEYS/123`): a candidate that
    // stops at the folded ancestor names a different object, so without the
    // remainder the fold finds nothing and the leaf stays masked.
    const carried = join(scratch, "Keys", "123");
    mkdirSync(join(scratch, "Keys"));
    mkdirSync(carried);
    standIn(bin, "stat", '[ "$4" = "$KEEP1" ] || [ "$4" = "$KEEP2" ] && echo 7:7 || echo 7:8\n');
    const withRest = probeLocally([carried], { PATH, KEEP1: join(real, "Keys", "123"), KEEP2: join(real, "KEYS", "123") });
    assert.equal(withRest.status, 0, withRest.stderr);
    assert.equal(withRest.stdout, "c 0\n", "a hit at a folded ancestor carrying the rest of the path still refuses the entry");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await check("the probe body reports a directory as d and a file as f on a case-sensitive file system", async () => {
  needPosix();
  const scratch = scratchDir();
  try {
    const weird = join(scratch, "weird 'q' $HOME * [a]");
    for (const dir of [join(scratch, "plain dir"), join(scratch, "123"), weird]) mkdirSync(dir);
    writeFileSync(join(weird, "key file"), "x");
    symlinkSync(join(scratch, "plain dir"), join(scratch, "link"));
    const real = realpathSync(scratch);
    const result = probeLocally([join(scratch, "plain dir"), join(scratch, "123"), weird, join(scratch, "link"), join(weird, "key file"), join(scratch, "absent"), "/dev/null"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, [
      `d ${real}/plain dir`,
      `d ${real}/123`,
      `d ${real}/weird 'q' $HOME * [a]`,
      `d ${real}/plain dir`,
      `f ${real}/weird 'q' $HOME * [a]/key file`,
      "m 5",
      "o 6",
      "",
    ].join("\n"), "one fact per entry; spaces, quotes, $ and globs in an entry arrive verbatim; a symlink resolves to its target");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await check("the probe refuses to verify a path with non-ASCII letters as unicode (n)", async () => {
  needPosix();
  needStandIn();
  const scratch = scratchDir();
  try {
    const dir = join(scratch, "café");
    mkdirSync(dir);
    const result = probeLocally([dir]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "n 0\n", "ASCII-only case folding cannot prove a non-ASCII segment has no case alias");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await check("the probe body refuses a physical path that cannot be reported on one line (u)", async () => {
  needPosix();
  const scratch = mkdtempSync(join(tmpdir(), "wsl-deny-reads-"));
  try {
    const trailing = join(scratch, "trailing ");
    const tricky = [
      trailing,
      join(scratch, "line\nbreak"),
      join(scratch, "carriage\rreturn"),
      join(scratch, "vertical\vtab"),
      join(scratch, "form\ffeed"),
      join(scratch, "bell\x07"),
      join(scratch, "delete\x7f"),
      join(scratch, "inner space ok"),
    ];
    for (const dir of tricky) mkdirSync(dir);
    // The entry is clean; what it resolves to is not.
    symlinkSync(trailing, join(scratch, "link"));
    const result = probeLocally([...tricky.slice(0, -1), join(scratch, "link"), join(scratch, "inner space ok")]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.split("\n"), [
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((index) => `u ${index}`),
      `d ${realpathSync(scratch)}/inner space ok`,
      "",
    ], "each unreportable entry (including VT/FF and other control characters) is one index line — no control byte can split or alter the output");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await check("the probe refuses an existing path readlink cannot canonicalize (u), but still reports a provably absent path as missing (m)", async () => {
  needPosix();
  needStandIn();
  const scratch = scratchDir();
  try {
    const dir = join(scratch, "dir with letters");
    const absent = join(scratch, "no-such-parent", "leaf");
    const dangling = join(scratch, "dangling");
    mkdirSync(dir);
    symlinkSync(join(scratch, "missing-target"), dangling);
    const bin = join(scratch, "bin");
    linkReal(bin, "stat");
    linkReal(bin, "tr");
    standIn(bin, "readlink", "exit 1\n");
    const PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    const result = probeLocally([dir, absent, dangling], { PATH });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "u 0\nm 1\nu 2\n", "an existing path that cannot be resolved is refused, never masked under its raw spelling");
    // Control: with the real readlink the same directory is masked normally.
    assert.equal(probeLocally([dir]).stdout, `d ${realpathSync(dir)}\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await check("the probe body refuses an existing entry when its case check cannot run (u)", async () => {
  needPosix();
  needStandIn();
  const scratch = scratchDir();
  try {
    const dir = join(scratch, "dir with letters");
    mkdirSync(dir);
    // Each stand-in directory below IS the PATH: the tools the case check
    // needs are exactly the ones linked into it.
    // No stat, no tr — and no readlink either, so the body also has to get by
    // without resolving the path.
    const nothing = join(scratch, "nothing");
    mkdirSync(nothing);
    const missing = probeLocally([dir], { PATH: nothing });
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout, "u 0\n", "a distro without the tools cannot use the list, and says so");
    // stat but no tr.
    const noTr = join(scratch, "no-tr");
    linkReal(noTr, "stat");
    linkReal(noTr, "readlink");
    assert.equal(probeLocally([dir], { PATH: noTr }).stdout, "u 0\n", "one missing tool is enough");
    // A tr built without the character classes: it still deletes the
    // characters it is given, so the identity validates, but it passes a
    // class through as text — the fold would then look for a path spelled
    // `[:lower:]`, find nothing, and report the entry masked. The body's
    // self-test is what must refuse here.
    const classless = join(scratch, "classless-tr");
    linkReal(classless, "stat");
    linkReal(classless, "readlink");
    const realTr = pathOf("tr");
    assert.ok(realTr !== undefined, "precondition: the host has tr");
    standIn(classless, "tr", `[ "$1" = "-d" ] && exec ${realTr} "$@"\nprintf '%s' "$1"\n`);
    const unverified = probeLocally([dir], { PATH: classless });
    assert.equal(unverified.status, 0, unverified.stderr);
    assert.equal(unverified.stdout, "u 0\n", "a check that cannot run is never reported as nothing found");
    // A stat that answers nothing usable.
    const badStat = join(scratch, "bad-stat");
    standIn(badStat, "stat", "echo not-an-identity\n");
    linkReal(badStat, "tr");
    linkReal(badStat, "readlink");
    assert.equal(probeLocally([dir], { PATH: badStat }).stdout, "u 0\n");
    // Each half of the self-test is load-bearing on its own, so a `tr` that
    // translates only one direction must still be caught. This one works only
    // lower→upper: with the upper→lower half of the self-test gone, the body
    // would run the fold with it and — the entry being lower-case — find no
    // hit on this case-sensitive file system and report the entry masked.
    // The rest of the PATH stays behind the stand-ins, for the passthrough.
    const oneWayUp = join(scratch, "one-way-up");
    linkReal(oneWayUp, "stat");
    linkReal(oneWayUp, "readlink");
    standIn(oneWayUp, "tr", `[ "$1" = "-d" ] && exec ${realTr} "$@"\n[ "$1" = "[:lower:]" ] && [ "$2" = "[:upper:]" ] && exec ${realTr} a-z A-Z\nexec cat\n`);
    const withUp = probeLocally([dir], { PATH: `${oneWayUp}${delimiter}${process.env.PATH ?? ""}` });
    assert.equal(withUp.status, 0, withUp.stderr);
    assert.equal(withUp.stdout, "u 0\n", "a tr that cannot translate upper→lower cannot check, whatever its working direction");
    // And the mirror image: a `tr` that works only upper→lower, against an
    // entry already spelled in upper case — the first fold finds no candidate
    // there, so only the lower→upper half of the self-test catches it; gone,
    // the second fold would try the other-case spelling, miss, and report the
    // entry masked.
    const oneWayDown = join(scratch, "one-way-down");
    linkReal(oneWayDown, "stat");
    linkReal(oneWayDown, "readlink");
    standIn(oneWayDown, "tr", `[ "$1" = "-d" ] && exec ${realTr} "$@"\n[ "$1" = "[:upper:]" ] && [ "$2" = "[:lower:]" ] && exec ${realTr} A-Z a-z\nexec cat\n`);
    const upperEntry = join(scratch, "DIR WITH LETTERS");
    mkdirSync(upperEntry);
    const withDown = probeLocally([upperEntry], { PATH: `${oneWayDown}${delimiter}${process.env.PATH ?? ""}` });
    assert.equal(withDown.status, 0, withDown.stderr);
    assert.equal(withDown.stdout, "u 0\n", "a tr that cannot translate lower→upper cannot check, whatever its working direction");
    // A `tr` that passes the self-test and dies afterwards must be read as
    // cannot-check too, not as masked. The self-test's two calls go through;
    // every later call fails. The calls are counted in a file — each `tr` is
    // a fresh process, so nothing in memory survives between them — and `-d`
    // (the identity check) is delegated before the counting, so the fold's
    // own call is the first one that dies.
    const diesLater = join(scratch, "dies-later");
    linkReal(diesLater, "stat");
    linkReal(diesLater, "readlink");
    standIn(diesLater, "tr", `[ "$1" = "-d" ] && exec ${realTr} "$@"\nn=$(cat "$TRCALLS" 2>/dev/null || echo 0)\necho $((n+1)) > "$TRCALLS"\n[ "$n" -ge 2 ] && exit 9\nexec ${realTr} "$@"\n`);
    // Both entries in one run: the lower-case one dies on the first fold's
    // `tr`, the upper-case one only reaches the retry's `tr` — either guard
    // dropped must turn its entry into a masked verdict and fail here.
    const dying = probeLocally([dir, upperEntry], { PATH: `${diesLater}${delimiter}${process.env.PATH ?? ""}`, TRCALLS: join(scratch, "tr-calls") });
    assert.equal(dying.status, 0, dying.stderr);
    assert.equal(dying.stdout, "u 0\nu 1\n", "a tr that breaks after the self-test cannot check, and is never read as masked");
    // And the retry's own guard: a `tr` that fails only the upper→lower calls
    // after the self-test dies at the fold's second direction. The entry is
    // spelled in upper case, so the first fold finds no candidate there
    // (upper leaves it unchanged) and the retry's `tr` is the only one whose
    // death decides — the count starts past the two self-test calls, and
    // `-d`, the identity check, is delegated before counting.
    const diesOnRetry = join(scratch, "dies-on-retry");
    linkReal(diesOnRetry, "stat");
    linkReal(diesOnRetry, "readlink");
    standIn(diesOnRetry, "tr", `[ "$1" = "-d" ] && exec ${realTr} "$@"\nn=$(cat "$TRCALLS" 2>/dev/null || echo 0)\necho $((n+1)) > "$TRCALLS"\n[ "$2" = "[:lower:]" ] && [ "$n" -ge 2 ] && exit 9\nexec ${realTr} "$@"\n`);
    const retryDeath = probeLocally([upperEntry], { PATH: `${diesOnRetry}${delimiter}${process.env.PATH ?? ""}`, TRCALLS: join(scratch, "tr-retry-calls") });
    assert.equal(retryDeath.status, 0, retryDeath.stderr);
    assert.equal(retryDeath.stdout, "u 0\n", "a tr whose retry direction breaks after the self-test cannot check, and is never read as masked");
    // Control: the real tools on a case-sensitive file system report the same
    // directory as masked.
    assert.equal(probeLocally([dir]).stdout, `d ${realpathSync(dir)}\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

await check("the probe body reports every ~ entry as h when HOME is empty", async () => {
  needPosix();
  // `~/x` must not be expanded onto `/x` and probed there: with no home there
  // is no path to hide, and the entry is skipped by name.
  const result = probeLocally(["~", "~/x", "/etc"], { HOME: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "h 0\nh 1\nd /etc\n");
});

for (const [name, fn] of checks) await runCheck(name, fn, tally);
console.log(`\n${summaryLine(tally, "deny-reads")}`);
