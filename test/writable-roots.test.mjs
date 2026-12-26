/**
 * Assertion checks for the writable-root resolver and its one-time physical
 * check. Pure module plus an injected runner, so this runs everywhere.
 *
 *   node test/writable-roots.test.mjs
 */
import assert from "node:assert/strict";
import { WritableRootError, ensureWritableRoots, resetWritableRootsChecks, resolveWritableRoots, validateWritableRootsByDistroConfig, validateWritableRootsConfig, writableRootsCheckArgv, writableRootsForDistro } from "../lib/writable-roots.js";

const HOME = "/home/andy";
const WORKSPACE = "/home/andy/proj";
let passed = 0;
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

/**
 * Assert one resolver call throws a WritableRootError with the given reason.
 * @param {() => unknown} fn - the call.
 * @param {string} reason - the expected reason fragment.
 */
const rejects = (fn, reason) => {
  assert.throws(fn, (error) => error instanceof WritableRootError && error.reason.includes(reason));
};

await check("~ and ~/... expand against the distro home", () => {
  assert.deepEqual(
    resolveWritableRoots({ configured: ["~/.npm", "~/cache"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    ["/home/andy/.npm", "/home/andy/cache"],
  );
  assert.deepEqual(resolveWritableRoots({ configured: ["~"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), ["/home/andy"]);
});

await check("~ and ~/... refuse empty, relative, or UNC distro homes", () => {
  for (const badHome of ["", "relative/home", "\\\\wsl.localhost\\ubuntu\\home\\andy"]) {
    rejects(() => resolveWritableRoots({ configured: ["~/.npm"], home: badHome, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "distro home");
    rejects(() => resolveWritableRoots({ configured: ["~"], home: badHome, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "distro home");
  }
});

await check("absolute Linux entries pass through and are normalized", () => {
  assert.deepEqual(
    resolveWritableRoots({ configured: ["/var/cache//x/", "/opt/../srv/cache"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    ["/srv/cache", "/var/cache/x"],
  );
});

await check("a same-distro UNC policy entry becomes its Linux path", () => {
  assert.deepEqual(
    resolveWritableRoots({ policy: ["\\\\wsl.localhost\\Ubuntu\\home\\andy\\.npm"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    ["/home/andy/.npm"],
  );
});

await check("another distro's UNC and a drive path fail closed", () => {
  rejects(() => resolveWritableRoots({ policy: ["\\\\wsl.localhost\\Debian\\home\\x"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "Windows-path extra directory");
  rejects(() => resolveWritableRoots({ policy: ["C:\\extra"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "Windows-path extra directory");
});

await check("relative and ~user config entries are refused", () => {
  rejects(() => resolveWritableRoots({ configured: ["relative/cache"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "absolute Linux path");
  rejects(() => resolveWritableRoots({ configured: ["~other/.cache"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "~user");
});

await check("entries already writable under the workspace or temp areas are dropped", () => {
  assert.deepEqual(
    resolveWritableRoots({ configured: ["/home/andy/proj/cache", "/tmp/x", "/dev/shm/y"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    [],
  );
});

await check("/var/tmp is a temp area: grants below it are already writable and are dropped", () => {
  // The profile mounts /var/tmp exactly like /tmp, so a grant there adds no
  // permission and would only add a redirectable bind.
  assert.deepEqual(
    resolveWritableRoots({ configured: ["/var/tmp/x", "/var/tmp"], policy: ["\\\\wsl.localhost\\Ubuntu\\var\\tmp\\y"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    [],
  );
});

await check("the distro root is never a writable root, in any spelling", () => {
  // `--bind / /` after `--ro-bind / /` would make the whole distro writable.
  for (const spelling of ["/", "/.", "/./", "/tmp/..", "~/.npm/../../.."]) {
    rejects(() => resolveWritableRoots({ configured: [spelling], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "root");
  }
  for (const spelling of ["/", "/.", "\\\\wsl.localhost\\Ubuntu", "\\\\wsl.localhost\\Ubuntu\\"]) {
    rejects(() => resolveWritableRoots({ policy: [spelling], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "root");
  }
  // `//` is refused as not a single-slash absolute path, before it can be read as the root.
  for (const spelling of ["//", "//./"]) {
    rejects(() => resolveWritableRoots({ configured: [spelling], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "absolute Linux path");
    rejects(() => resolveWritableRoots({ policy: [spelling], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), "cannot be granted");
  }
  // `~` expands to the distro home, which is a directory — unless home IS the root.
  assert.deepEqual(resolveWritableRoots({ configured: ["~"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }), [HOME]);
  rejects(() => resolveWritableRoots({ configured: ["~"], home: "/", distro: "Ubuntu", workspaceRoot: WORKSPACE }), "root");
});

await check("entries nested inside another grant are dropped", () => {
  assert.deepEqual(
    resolveWritableRoots({ configured: ["~/.cache", "~/.cache/npm"], home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    ["/home/andy/.cache"],
  );
});

await check("the same root from both sources appears once", () => {
  assert.deepEqual(
    resolveWritableRoots({
      configured: ["/home/andy/.npm"],
      policy: ["\\\\wsl.localhost\\Ubuntu\\home\\andy\\.npm"],
      home: HOME,
      distro: "Ubuntu",
      workspaceRoot: WORKSPACE,
    }),
    ["/home/andy/.npm"],
  );
});

await check("the check argv carries the script and the roots", () => {
  const argv = writableRootsCheckArgv("wsl.exe", "Ubuntu", ["/home/andy/.npm"]);
  assert.deepEqual(argv.slice(0, 6), ["wsl.exe", "-d", "Ubuntu", "--exec", "sh", "-c"]);
  assert.match(argv[6] ?? "", /pwd -P/u);
  assert.equal(argv[7], "wsl-writable-roots");
  assert.deepEqual(argv.slice(8), ["/home/andy/.npm"]);
});

await check("the check argv normalizes trailing slashes", () => {
  const argv = writableRootsCheckArgv("wsl.exe", "Ubuntu", ["/tmp/", "/home/andy/proj//"]);
  assert.deepEqual(argv.slice(8), ["/tmp", "/home/andy/proj"]);
});

await check("a successful check is remembered; a failure is retried", async () => {
  resetWritableRootsChecks();
  let calls = 0;
  const root = "/home/andy/.npm";
  await ensureWritableRoots({ wslPath: "wsl.exe", distro: "Ubuntu", roots: [root], run: async () => { calls += 1; return ""; } });
  await ensureWritableRoots({ wslPath: "wsl.exe", distro: "Ubuntu", roots: [root], run: async () => { calls += 1; return ""; } });
  assert.equal(calls, 1, "a success must not be re-probed");
  await assert.rejects(
    () => ensureWritableRoots({ wslPath: "wsl.exe", distro: "Ubuntu", roots: ["/home/andy/.cargo"], run: async () => { throw new Error("wsl.exe failed: 0|missing"); } }),
    (error) => error instanceof WritableRootError && error.root === "/home/andy/.cargo",
  );
  let retry = 0;
  await assert.rejects(
    () => ensureWritableRoots({ wslPath: "wsl.exe", distro: "Ubuntu", roots: ["/home/andy/.cargo"], run: async () => { retry += 1; throw new Error("wsl.exe failed: 0|missing"); } }),
    (error) => error instanceof WritableRootError,
  );
  assert.equal(retry, 1, "a failed check must be retried");
});

await check("an empty root list performs no check", async () => {
  resetWritableRootsChecks();
  let calls = 0;
  await ensureWritableRoots({ wslPath: "wsl.exe", distro: "Ubuntu", roots: [], run: async () => { calls += 1; return ""; } });
  assert.equal(calls, 0);
});

await check("a runner that throws synchronously is not remembered as a failure: every call re-probes", async () => {
  resetWritableRootsChecks();
  let calls = 0;
  const root = "/home/andy/.npm";
  // Not an async function: it throws before returning a promise, so the
  // rejection exists before the check has been recorded.
  const input = { wslPath: "wsl.exe", distro: "Ubuntu", roots: [root], run: () => { calls += 1; throw new Error("wsl.exe failed: 0|missing"); } };
  const refused = (/** @type {unknown} */ error) => error instanceof WritableRootError && error.root === root;
  await assert.rejects(() => ensureWritableRoots(input), refused);
  await assert.rejects(() => ensureWritableRoots(input), refused);
  assert.equal(calls, 2, "both calls reached the distro instead of the second one being refused from a remembered rejection");
});

await check("forgetting a failed check keeps the record a later caller has put in its place", async () => {
  resetWritableRootsChecks();
  const root = "/home/andy/.npm";
  // The failed check is forgotten by a rejection handler, which runs on a
  // later microtask. Nothing is awaited in between: the cache is cleared and
  // a second caller records a fresh, succeeding check under the same key
  // while that handler is still queued.
  const first = ensureWritableRoots({ wslPath: "wsl.exe", distro: "Ubuntu", roots: [root], run: () => { throw new Error("wsl.exe failed: 0|missing"); } });
  resetWritableRootsChecks();
  let probes = 0;
  const succeeding = { wslPath: "wsl.exe", distro: "Ubuntu", roots: [root], run: async () => { probes += 1; return ""; } };
  const second = ensureWritableRoots(succeeding);
  await assert.rejects(first, (error) => error instanceof WritableRootError);
  await second;
  await ensureWritableRoots(succeeding);
  assert.equal(probes, 1, "the earlier failure's cleanup did not evict the later caller's success");
});

await check("the constructor check accepts distro spelling and rejects host spelling", () => {
  validateWritableRootsConfig([]);
  validateWritableRootsConfig(["/home/andy/.npm", "~/.cache", "~"]);
  assert.throws(() => validateWritableRootsConfig(["/"]), /root/u);
  assert.throws(() => validateWritableRootsConfig(["/home/andy/.npm", "/./"]), /root/u);
  assert.throws(() => validateWritableRootsConfig(["C:\\cache"]), /absolute Linux path/);
  assert.throws(() => validateWritableRootsConfig(["relative"]), /absolute Linux path/);
  assert.throws(() => validateWritableRootsConfig(["~other/.cache"]), /~/);
  assert.throws(() => validateWritableRootsConfig([""]), /non-empty/u);
});

console.log(`\n${passed} checks passed`);

await check("a distro with its own list grants it verbatim, and an empty list grants nothing", () => {
  const input = {
    configured: ["~/.npm"],
    configuredByDistro: { ubuntu: ["~/.npm", "~/.cache"], Debian: [] },
    home: HOME,
    distro: "ubuntu",
    workspaceRoot: WORKSPACE,
  };
  assert.deepEqual(resolveWritableRoots(input), ["/home/andy/.npm", "/home/andy/.cache"]);
  assert.deepEqual(resolveWritableRoots({ ...input, distro: "Debian" }), []);
  // A distro without an override still sees the shared list.
  assert.deepEqual(resolveWritableRoots({ ...input, distro: "FedoraLinux-44" }), ["/home/andy/.npm"]);
  // Names match case-insensitively, because `wsl.exe` and a hand-written
  // config do not agree on spelling.
  assert.deepEqual(writableRootsForDistro({ configured: ["~/.npm"], configuredByDistro: { Ubuntu: ["~/.cache"] } }, "ubuntu"), ["~/.cache"]);
});

await check("writableRootsByDistro validates keys and entries at boot", () => {
  validateWritableRootsByDistroConfig(undefined);
  validateWritableRootsByDistroConfig({ ubuntu: ["~/.npm"], "Debian-12": [] });
  assert.throws(() => validateWritableRootsByDistroConfig({ "bad name": ["~/.npm"] }), /distro name/u);
  assert.throws(() => validateWritableRootsByDistroConfig({ ubuntu: ["relative"] }), /absolute Linux path/u);
});
