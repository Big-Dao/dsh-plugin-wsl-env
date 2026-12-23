/**
 * The denyReads guard's wiring at the subprocess row: what a real
 * `WslSubprocessRuntime.spawn` does with the file-search tool's rg launch
 * when the row has a list configured — and when it has none.
 *
 * `test/search-deny.test.mjs` checks the guard's verdicts against scripted
 * collaborators, and `test/search-exec.test.mjs` checks the handle against a
 * scripted guard; neither mounts the row, so the seam the whole search
 * surface lives or dies by — `lib/subprocess.js`'s search branch building the
 * guard from the row's config, the probe, the resident's path answers and the
 * guarded fallback argv — had no in-repo coverage. This file mounts the real
 * row and replaces only the seams that would ask the distro: the resident's
 * `exec` and `fs` (prototype-level, never started), the denyReads probe
 * (`denyReadsProbe`) and the shipped one-shot spawn.
 *
 *   node test/search-wiring.test.mjs
 */
import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { LocalSubprocessRuntime } from "@deepseek-ai/dsh-subprocess-local";
import { WslAgent } from "../lib/agent.js";
import { AgentUnavailableError } from "../lib/agent-errors.js";
import { DenyReadError, resetDenyReadsCache, resolveDenyMasks } from "../lib/deny-reads.js";
import { t } from "../lib/messages.js";
import { searchSpawnRewrite } from "../lib/search-route.js";
import { WslSubprocessRuntime } from "../lib/subprocess.js";
import { exitCodeFor, newTally, summaryLine } from "./skip.mjs";

/** The distro workspace the search tool searches from. */
const DISTRO = "ubuntu";
/** The workspace as the session's cwd names it. */
const UNC = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
/** The same directory, distro-side. */
const LINUX_CWD = "/home/andy/proj";
/** The listed path, inside the target `src`. */
const SECRETS = "/home/andy/proj/src/secrets";
/** The guarded argv check two pins: the exclude sits after the tool's own arguments, before `--`. */
const GUARDED_SRC = ["rg", "--no-config", "--json", "--regexp=hole", "--glob=!/src/secrets/**", "--", "src"];

/** The specs the shipped one-shot launch was handed; recorded, never run. @type {Array<import("@deepseek-ai/dsh-subprocess").SubprocessSpawnSpec>} */
const oneShotSpecs = [];
/** The resident fs frames the guard asked for (the target path resolutions). @type {Array<{op: string, args: string[]}>} */
const fsFrames = [];
/** The resident exec requests (the search itself). @type {import("../lib/agent-exec.js").AgentExecRequest[]} */
const execRequests = [];
/** The denyReads probes this row ran. @type {string[][]} */
const probeArgvs = [];
/** The scripted fs answer; undefined fails any fs frame. @type {undefined | ((request: { op: string, args: string[] }) => { exitCode: number, stdout: Buffer, stderr: Buffer, reason?: string })} */
let fsAnswer;
/** The scripted exec outcome; undefined fails any exec. The result shape is the agent's own (`truncated` required). @type {undefined | ((request: import("../lib/agent-exec.js").AgentExecRequest) => Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer, truncated: { stdout: boolean, stderr: boolean } }>)} */
let execAnswer;
/** The scripted probe output. */
let probeOutput = "";

// The override calls `super.spawn`, so the shipped prototype is the fallback
// seam; the search handle consults it only through the guarded argv.
LocalSubprocessRuntime.prototype.spawn = (/** @type {import("@deepseek-ai/dsh-subprocess").SubprocessSpawnSpec} */ spec) => {
  oneShotSpecs.push(spec);
  return /** @type {any} */ (fakeOneShot());
};
// The resident is never started: the prototypes answer from the scripts, so a
// check that records a call nobody scripted fails loudly instead of hanging.
WslAgent.prototype.fs = async (/** @type {{ op: string, args: string[] }} */ request) => {
  fsFrames.push({ op: request.op, args: request.args });
  if (fsAnswer === undefined) throw new Error(`unexpected resident fs frame: ${request.op} ${request.args.join(" ")}`);
  return fsAnswer(request);
};
WslAgent.prototype.exec = async (/** @type {import("../lib/agent-exec.js").AgentExecRequest} */ options) => {
  execRequests.push(options);
  if (execAnswer === undefined) throw new Error(`unexpected resident exec: ${options.argv.join(" ")}`);
  return execAnswer(options);
};

/**
 * The one-shot handle the fallback delegate gets; empty streams, exit 0.
 * @returns {object} the handle slice the search facade reads.
 */
function fakeOneShot() {
  return {
    done: Promise.resolve({ exitCode: 0, signal: null }),
    collected: {
      stdout: { readFrom: () => ({ text: "", lossy: false, nextOffset: 0 }) },
      stderr: { readFrom: () => ({ text: "", lossy: false, nextOffset: 0 }) },
    },
    kill: () => true,
  };
}

/** Clear every recorder and script; each check states its own scenario. */
const reset = () => {
  oneShotSpecs.length = 0;
  fsFrames.length = 0;
  execRequests.length = 0;
  probeArgvs.length = 0;
  fsAnswer = undefined;
  execAnswer = undefined;
  probeOutput = "";
};

/** @type {Context[]} */
const mounted = [];
/**
 * Mount the real subprocess row with one denyReads list; the caller's check
 * owns the context's disposal through `mounted`.
 * @param {{denyReads?: string[]}} [config] - the row config overrides.
 * @returns {Promise<WslSubprocessRuntime>} the mounted row.
 */
async function mount(config = {}) {
  // The probe facts cache is keyed per (transport, distro, list): without the
  // reset a later check would inherit an earlier check's probe, and its
  // "the probe ran once" assertion would silently read zero.
  resetDenyReadsCache();
  const ctx = new Context();
  const fiber = ctx.plugin(WslSubprocessRuntime, { ...config });
  await fiber.await();
  mounted.push(ctx);
  const row = /** @type {WslSubprocessRuntime} */ (ctx.get("subprocess"));
  row.denyReadsProbe = (/** @type {string[]} */ argv) => {
    probeArgvs.push(argv);
    return Promise.resolve(probeOutput);
  };
  return row;
}

/**
 * The stderr text a search handle collected.
 * @param {import("@deepseek-ai/dsh-subprocess").SubprocessHandle} handle - the search handle.
 * @returns {string} the text.
 */
const stderrOf = (handle) => {
  const collected = /** @type {Required<import("@deepseek-ai/dsh-subprocess").SubprocessCollectedOutputs>} */ (handle.collected);
  return collected.stderr.readFrom(0).text;
};

/** The suite's totals. */
const tally = newTally();
/** @type {Array<[string, () => Promise<void>]>} */
const checks = [];
/**
 * Defers one check.
 * @param {string} name - the check's name.
 * @param {() => Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);
/**
 * Runs one check now, disposing the contexts it mounted.
 * @param {string} name - the check's name.
 * @param {() => Promise<void>} fn - the check's assertions.
 */
const runNow = async (name, fn) => {
  reset();
  try {
    await fn();
    tally.passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  } finally {
    while (mounted.length > 0) await /** @type {Context} */ (mounted.pop()).fiber.dispose();
  }
};

/**
 * The resolver's own refusal of one entry — the text the command and file
 * planes carry too — read off the resolver instead of being spelled here.
 * @param {string} entry - the configured entry the probe output refuses.
 * @returns {Promise<string>} the refusal's message.
 */
const refusalOf = async (entry) => {
  try {
    // Another transport key, so the row's own probe facts stay untouched.
    await resolveDenyMasks({ entries: [entry], wslPath: "refusal-only-wsl.exe", distro: DISTRO, run: async () => probeOutput });
  } catch (error) {
    if (error instanceof DenyReadError) return error.message;
    throw error;
  }
  throw new Error("the resolver did not refuse the entry");
};

check("a `..` target under denyReads refuses with rg's error exit, and nothing starts", async () => {
  // The resident answers normally: a search that was NOT refused would run
  // and settle with an empty stderr, so the refusal is told apart from a
  // pass by what settled — not by an exec nobody scripted.
  execAnswer = async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } });
  const row = await mount({ denyReads: [SECRETS] });
  const handle = row.spawn(/** @type {any} */ ({
    argv: ["rg", "--json", "--regexp=hole", "--", ".."],
    cwd: UNC,
    env: {},
    stdio: { stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
  }));
  assert.deepEqual(await handle.done, { exitCode: 2, signal: null }, "the refusal is rg's own error dialect, never the no-matches 1 — or the exit 0 of a search that ran");
  const stderr = stderrOf(handle);
  assert.equal(stderr, t("searchPathUnenforceable", { path: ".." }), "exactly the unenforceable-spelling refusal for `..`: the denial refusal and a pass's empty stderr are both ruled out");
  assert.equal(probeArgvs.length, 0, "the letters alone refuse: the distro was asked nothing");
  assert.equal(fsFrames.length, 0, "no path resolution round trip either");
  assert.equal(execRequests.length, 0, "the resident never ran the search");
  assert.equal(oneShotSpecs.length, 0, "and the one-shot launch never started");
});

check("a listed path inside the target excludes on both transports, after the tool's arguments and before `--`", async () => {
  probeOutput = `d ${SECRETS}\n`;
  // The guard's resolvePath: the distro's realpath answers with the path itself.
  fsAnswer = (/** @type {{ args: string[] }} */ request) => ({ exitCode: 0, stdout: Buffer.from(request.args[0] ?? ""), stderr: Buffer.alloc(0) });
  // The resident is out AFTER the guard ran — the fallback cue, not an error.
  execAnswer = async () => { throw new AgentUnavailableError("the resident is out"); };
  const row = await mount({ denyReads: [SECRETS] });
  const handle = row.spawn(/** @type {any} */ ({
    argv: ["rg", "--json", "--regexp=hole", "--", "src"],
    cwd: UNC,
    env: {},
    stdio: { stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
  }));
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  // The resident attempt ran the guarded argv too: the agent being out widens nothing.
  assert.equal(execRequests.length, 1, "one guarded attempt before the fallback");
  assert.equal(execRequests[0]?.cwd, LINUX_CWD);
  assert.deepEqual(execRequests[0]?.argv, GUARDED_SRC);
  assert.equal(probeArgvs.length, 1, "the list was probed once");
  assert.equal(probeArgvs[0]?.at(-1), SECRETS, "the probe named the configured entry");
  assert.deepEqual(fsFrames[0], { op: "realpath", args: [`${LINUX_CWD}/src`] }, "the target was resolved where the symlinks live");
  assert.equal(oneShotSpecs.length, 1, "the fallback one-shot was built");
  const argv = oneShotSpecs[0]?.argv ?? [];
  assert.deepEqual(argv, ["wsl.exe", "-d", DISTRO, "--cd", LINUX_CWD, "--exec", ...GUARDED_SRC], "the fallback runs the guarded argv, not the original");
  const globAt = argv.indexOf("--glob=!/src/secrets/**");
  assert.ok(globAt > 0, "the exclude rides the launch");
  assert.equal(argv[globAt - 1], "--regexp=hole", "after the tool's own arguments");
  assert.equal(argv[globAt + 1], "--", "before the `--` that starts the paths");
  assert.equal(argv[globAt + 2], "src");
});

check("an empty denyReads leaves the resident argv exactly as the route wrote it, and pays no check round trip", async () => {
  execAnswer = async () => ({ exitCode: 0, stdout: Buffer.from("hit\n"), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } });
  const row = await mount();
  const argv = ["rg", "--json", "--regexp=hole", "--", "src"];
  const handle = row.spawn(/** @type {any} */ ({
    argv,
    cwd: UNC,
    env: {},
    stdio: { stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
  }));
  assert.deepEqual(await handle.done, { exitCode: 0, signal: null });
  assert.equal(execRequests.length, 1, "the search ran once, on the resident");
  assert.equal(execRequests[0]?.cwd, LINUX_CWD);
  assert.deepEqual(execRequests[0]?.argv, ["rg", "--no-config", ...argv.slice(1)], "the tool's arguments are untouched, behind the config opt-out");
  // The no-feature equivalence: exactly what the pure route decision produces.
  const rewrite = searchSpawnRewrite({ argv, cwd: UNC, wslPath: "wsl.exe" });
  assert.deepEqual(execRequests[0]?.argv, rewrite?.rgArgv, "byte-identical to the pre-denyReads rewrite");
  assert.equal(probeArgvs.length, 0, "no denyReads probe without a list");
  assert.equal(fsFrames.length, 0, "and no path-resolution round trip");
  assert.equal(oneShotSpecs.length, 0, "the resident served the search; no fallback launch");
});

check("a target whose physical path is listed refuses through the real wiring, named by its spelling", async () => {
  probeOutput = `d ${SECRETS}\n`;
  // `alias` is a symlink into the listed path: the distro's realpath sees through it.
  fsAnswer = (/** @type {{ args: string[] }} */ request) => ({
    exitCode: 0,
    stdout: Buffer.from(String(request.args[0]).endsWith("/alias") ? SECRETS : String(request.args[0])),
    stderr: Buffer.alloc(0),
  });
  const row = await mount({ denyReads: [SECRETS] });
  const handle = row.spawn(/** @type {any} */ ({
    argv: ["rg", "--files", "--", "alias"],
    cwd: UNC,
    env: {},
    stdio: { stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
  }));
  assert.deepEqual(await handle.done, { exitCode: 2, signal: null });
  const stderr = stderrOf(handle);
  assert.match(stderr, /hidden from this session by denyReads/, "the denied-target refusal, not the spelling one");
  assert.match(stderr, /"alias"/u, "named by the spelling the model gave, not the physical path");
  assert.equal(probeArgvs.length, 1, "the list was probed");
  assert.equal(fsFrames.length, 1, "one path resolution judged the target");
  assert.equal(execRequests.length, 0, "nothing ran");
  assert.equal(oneShotSpecs.length, 0, "and the fallback never started");
});

check("a refused denyReads entry refuses the search through the real wiring, carrying the entry's refusal", async () => {
  // `~/.ssh` is a symlink to the Windows side: another letter case of its
  // physical path names the same file, so the probe refuses the list.
  const entry = "/mnt/c/Users/me/.ssh";
  probeOutput = "c 0\n";
  execAnswer = async () => ({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), truncated: { stdout: false, stderr: false } });
  const row = await mount({ denyReads: [entry] });
  const handle = row.spawn(/** @type {any} */ ({
    argv: ["rg", "--json", "--regexp=hole", "--", "src"],
    cwd: UNC,
    env: {},
    stdio: { stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
  }));
  assert.deepEqual(await handle.done, { exitCode: 2, signal: null }, "the refusal is rg's own error dialect");
  assert.equal(
    stderrOf(handle),
    t("searchDenyUnresolved", { distro: DISTRO, detail: await refusalOf(entry) }),
    "the unchecked-list refusal, localized like every search refusal, with the resolver's own text for the entry inside it",
  );
  assert.equal(probeArgvs.length, 1, "the list was probed once");
  assert.equal(fsFrames.length, 0, "no target was resolved: the list is refused before any target is judged");
  assert.equal(execRequests.length, 0, "nothing ran");
  assert.equal(oneShotSpecs.length, 0, "and the fallback never started");
});

for (const [name, fn] of checks) await runNow(name, fn);

console.log(`\n${summaryLine(tally, "search guard wiring")}`);
process.exitCode = exitCodeFor(tally, checks.length);
