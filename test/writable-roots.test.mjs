/**
 * Assertion checks for the writable-root resolver and its one-time physical
 * check. Pure module plus an injected runner, so this runs everywhere.
 *
 *   node test/writable-roots.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxInvalidRootError } from "@deepseek-ai/dsh-sandbox";
import { effectiveWritableRoots, normalizePolicyWritableRoots } from "../lib/provider-common.js";
import { WritableRootError, deNestExternalRoots, ensureWritableRoots, filterPhysicalWritableDirs, filterPhysicalWritableDirsArgv, resetWritableRootsChecks, resolveWritableRoots, validateWritableRootsByDistroConfig, validateWritableRootsConfig, writableRootsCheckArgv, writableRootsForDistro } from "../lib/writable-roots.js";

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

await check("a same-distro Layer B Windows placeholder grant normalizes to its Linux path", () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const options = {
    distro: "Ubuntu",
    resolveHostDistro: () => "ubuntu",
    mapPlaceholder: (/** @type {string} */ root) => root === placeholder ? { host: "wsl-ubuntu", remotePath: WORKSPACE } : undefined,
  };
  assert.deepEqual(normalizePolicyWritableRoots([placeholder], options), [WORKSPACE], "same-distro placeholder uses its Linux remote path");
  assert.deepEqual(
    resolveWritableRoots({ policy: normalizePolicyWritableRoots([placeholder], options), home: HOME, distro: "Ubuntu", workspaceRoot: WORKSPACE }),
    [],
    "the normalized path equals the workspace and adds no second bind",
  );
});

await check("other-world, unmapped and broken markers stay unchanged and fail closed", () => {
  const windows = "C:\\Users\\you\\proj";
  const foreign = "C:\\Users\\you\\store\\fedcba0987654321\\proj";
  const broken = "C:\\Users\\you\\store\\0000000000000000\\proj";
  const options = {
    distro: "ubuntu",
    resolveHostDistro: (/** @type {string} */ host) => host === "wsl-debian" ? "debian" : "ubuntu",
    mapPlaceholder: (/** @type {string} */ root) => {
      if (root === foreign) return { host: "wsl-debian", remotePath: WORKSPACE };
      if (root === broken) throw new Error("remote workspace marker is missing");
      return undefined;
    },
  };
  const normalized = normalizePolicyWritableRoots([windows, foreign, broken], options);
  assert.deepEqual(normalized, [windows, foreign, broken], "only an authoritative same-distro mapping replaces the raw spelling");
  for (const policy of normalized) {
    assert.throws(
      () => resolveWritableRoots({ policy: [policy], home: HOME, distro: "ubuntu", workspaceRoot: WORKSPACE }),
      (error) => error instanceof WritableRootError && error.reason.includes("Windows-path extra directory"),
    );
  }
});

await check("effectiveWritableRoots normalizes before resolving and still refuses an extra drive path", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
  const base = {
    distro: "ubuntu",
    home: HOME,
    wslPath: "wsl.exe",
    check: false,
    resolveHostDistro: () => "ubuntu",
    mapRemotePlaceholder: (/** @type {string} */ root) => root === placeholder ? { host: "wsl-ubuntu", remotePath: WORKSPACE } : undefined,
  };
  assert.deepEqual(
    await effectiveWritableRoots({
      ...base,
      policy: { mode: "workspace-write", workspaceRoot: WORKSPACE, additionalWritableRoots: [placeholder] },
    }),
    [],
    "the same-workspace placeholder disappears after normalization and de-duplication",
  );
  await assert.rejects(
    () => effectiveWritableRoots({
      ...base,
      policy: { mode: "workspace-write", workspaceRoot: WORKSPACE, additionalWritableRoots: [placeholder, "C:\\extra"] },
    }),
    (error) => error instanceof SandboxInvalidRootError,
    "an ordinary Windows path is not normalized and remains fail-closed",
  );
});

await check("real remote-workspace markers map placeholder policy roots through the configured store", async () => {
  const store = mkdtempSync(join(tmpdir(), "dsh-writable-roots-store-"));
  try {
    const placeholder = join(store, "0123456789abcdef", "proj");
    const cachePlaceholder = join(store, "fedcba0987654321", "cache");
    mkdirSync(placeholder, { recursive: true });
    mkdirSync(cachePlaceholder, { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: WORKSPACE, directory: "proj" }));
    writeFileSync(join(store, "fedcba0987654321.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/cache", directory: "cache" }));
    /** @type {Parameters<typeof effectiveWritableRoots>[0]} */
    const input = {
      distro: "ubuntu",
      home: HOME,
      wslPath: "wsl.exe",
      check: false,
      remoteWorkspaceStore: store,
      policy: {
        mode: "workspace-write",
        workspaceRoot: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj",
        additionalWritableRoots: [placeholder, cachePlaceholder],
      },
    };
    assert.deepEqual(
      await effectiveWritableRoots(input),
      ["/home/andy/cache"],
      "the same-workspace placeholder is dropped while another same-distro placeholder becomes its Linux extra root",
    );
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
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

await check("deNestExternalRoots and filterPhysicalWritableDirs handle non-fatal filtering, cancellation, and real sh execution (#189)", async () => {
  assert.deepEqual(
    deNestExternalRoots(
      ["/home/andy/proj", "/tmp/x", "/", "relative", "/opt/repo", "/opt/repo/sub", "/srv/app", "/opt/repo"],
      ["/home/andy", "/tmp", "/var/tmp", "/dev/shm"],
    ),
    ["/srv/app", "/opt/repo"],
  );
  const noDistro = filterPhysicalWritableDirsArgv("wsl.exe", "", ["/opt/repo"]);
  assert.deepEqual(noDistro.slice(0, 4), ["wsl.exe", "--exec", "sh", "-c"]);
  assert.equal(noDistro.includes("-d"), false);

  /** @type {Array<{ root: string, reason: string, target?: string }>} */
  const skipped = [];
  const ok = await filterPhysicalWritableDirs({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    roots: ["/opt/ok", "/opt/miss", "/opt/link", "/opt/unreadable", "/opt/omitted"],
    run: async () => "0|ok\n1|missing\n2|symlink|/real/target\n3|unreadable\n",
    onSkipped: (entry) => {
      skipped.push(entry);
      throw new Error("logger boom");
    },
  });
  assert.deepEqual(ok, ["/opt/ok"]);
  assert.deepEqual(skipped, [
    { root: "/opt/miss", reason: "missing" },
    { root: "/opt/link", reason: "symlink", target: "/real/target" },
    { root: "/opt/unreadable", reason: "unreadable" },
    { root: "/opt/omitted", reason: "missing" },
  ]);

  /** @type {string[]} */
  const failedReasons = [];
  assert.deepEqual(
    await filterPhysicalWritableDirs({
      wslPath: "wsl.exe",
      distro: "ubuntu",
      roots: ["/opt/a"],
      run: async () => { throw new Error("wsl boom"); },
      onSkipped: (entry) => failedReasons.push(entry.reason),
    }),
    [],
  );
  assert.deepEqual(failedReasons, ["probe-failed"]);

  const aborted = new AbortController();
  aborted.abort(new Error("cancelled"));
  await assert.rejects(
    () => filterPhysicalWritableDirs({ wslPath: "wsl.exe", distro: "ubuntu", roots: ["/opt/a"], signal: aborted.signal }),
    /cancelled/u,
  );

  if (process.platform === "linux") {
    const dir = mkdtempSync(join(tmpdir(), "dsh-auto-ws-filter-"));
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    const missingDir = join(dir, "missing");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);
    try {
      const realArgv = filterPhysicalWritableDirsArgv("wsl.exe", "ubuntu", [realDir, linkDir, missingDir]);
      const res = spawnSync("/bin/sh", ["-c", realArgv[6] ?? "", realArgv[7] ?? "", ...realArgv.slice(8)], { encoding: "utf8" });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /^0\|ok$/mu);
      assert.match(res.stdout, /^1\|symlink\|/mu);
      assert.match(res.stdout, /^2\|missing$/mu);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
