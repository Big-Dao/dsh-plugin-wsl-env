/**
 * Regression tests for issue #172 items 1 and 3:
 * 1. `DistroFs.listChildren` keeps child names whole and builds canonical
 *    physical `targetKey` identities when the listed directory is reached
 *    through a symlink or spelled with trailing/double slashes, so `denyReads`
 *    filtering in `WslFileSystem.listDir` still excludes hidden entries.
 * 3. `WslFileSystem` enforces `restrictToDistro` (and `watch`'s non-distro
 *    target refusal) on every `FsTarget`-routed read and write, not only `watch`.
 *
 *   node --test test/fs-list-distro-172.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { posix } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { FsError, FsTargetKey } from "@deepseek-ai/dsh-fs";
import { AgentSubstrate } from "../lib/fs-substrate.js";
import { DistroFs } from "../lib/fsio-agent.js";
import { configureAgentBackend } from "../lib/native-agent.js";
import { posixToUnc, uncToPosix } from "../lib/paths.js";
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import { WslFileSystem } from "../lib/wsl-filesystem.js";

/** @typedef {import("../lib/agent.js").WslAgent} WslAgent */
/** @typedef {{ type: string, size: number, linkTo?: string }} VirtualNode */
/** @typedef {import("@deepseek-ai/dsh-fs").FsTarget} Target */
/** @typedef {import("@deepseek-ai/dsh-sandbox").SandboxExecutionPolicy} ExecPolicy */
/** @typedef {(fs: WslFileSystem, target: Target) => Promise<unknown>} TargetRoute */
/** @typedef {(fs: WslFileSystem, target: Target, policy: ExecPolicy) => Promise<unknown>} WriteRoute */
/**
 * @typedef {object} FakeAgentShape
 * @property {number} protocolVersion - negotiated protocol version.
 * @property {Set<string>} caps - negotiated capabilities.
 * @property {(req: { op: string, args?: string[] }) => Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer, reason?: string }>} fs - one FS frame.
 * @property {(req: { ops: Array<{ op: string, args: string[] }> }) => Promise<{ exitCode: number, stdout: Buffer, stderr: Buffer }>} fsb - one FSB batch frame.
 */

const DISTRO = "ubuntu";
const FOREIGN_DISTRO = "debian";
const CANONICAL_DIR = "/real/data";
const WORKSPACE = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";

/** @type {Record<string, VirtualNode>} */
const NODES = {
  "/": { type: "d", size: 4096 },
  "/real": { type: "d", size: 4096 },
  "/real/data": { type: "d", size: 4096 },
  "/real/data/alpha.txt": { type: "f", size: 5 },
  "/real/data/beta.txt": { type: "f", size: 7 },
  "/real/data/secrets": { type: "d", size: 4096 },
  "/real/data/alplink": { type: "l", size: 19, linkTo: "/real/data/alpha.txt" },
  "/real/data/secretlink": { type: "l", size: 18, linkTo: "/real/data/secrets" },
};

const CHILD_NAMES = ["alpha.txt", "beta.txt", "alplink", "secretlink", "secrets"];

/**
 * Canonicalize a Linux path lexically, resolving the fixture's `/lnk` symlink.
 * @param {string} input - the path in the caller's spelling.
 * @returns {string} the canonical physical path.
 */
function canonicalOf(input) {
  const lexical = posix.resolve("/", input);
  if (lexical === "/lnk") return CANONICAL_DIR;
  if (lexical.startsWith("/lnk/")) return `${CANONICAL_DIR}${lexical.slice(4)}`;
  return lexical;
}

/**
 * Resolve symlinks on one canonical path.
 * @param {string} canonical - the canonical path.
 * @returns {{ path: string, node: VirtualNode } | null} the target and its node, or null when absent.
 */
function followNode(canonical) {
  const node = NODES[canonical];
  if (node === undefined) return null;
  if (node.type === "l" && node.linkTo !== undefined) {
    const target = NODES[node.linkTo];
    return target === undefined ? null : { path: node.linkTo, node: target };
  }
  return { path: canonical, node };
}

/**
 * Format one stat record in the agent's wire dialect.
 * @param {VirtualNode} node - the node to stat.
 * @returns {Buffer} the stat record bytes.
 */
function statPayload(node) {
  return Buffer.from(`${node.type}\t755\t${node.size}\t1\t2\t3.000000000\t4.000000000`, "utf8");
}

/**
 * A successful op result carrying `stdout`.
 * @param {Buffer} stdout - the payload bytes.
 * @returns {{ exitCode: number, stdout: Buffer, stderr: Buffer }} the op result.
 */
function okResult(stdout) {
  return { exitCode: 0, stdout, stderr: Buffer.alloc(0) };
}

/**
 * A failed op result with a structured reason.
 * @param {string} reason - the protocol reason token.
 * @param {string} message - the stderr text.
 * @returns {{ exitCode: number, stdout: Buffer, stderr: Buffer, reason: string }} the failed op result.
 */
function failResult(reason, message) {
  return { exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(message, "utf8"), reason };
}

/**
 * Build the `list` payload the way both agents do: canonicalize the directory
 * first, then prefix every child's path with that canonical directory (the
 * shell agent runs `d=$(realpath -L ...)` then `find "$d"`; the native agent
 * runs `fs::canonicalize` then `entry.path()`).
 * @param {string} linuxDir - the directory argument the host sent.
 * @returns {Buffer} the NUL-delimited listing records.
 */
function listingPayload(linuxDir) {
  const dir = canonicalOf(linuxDir);
  const rows = CHILD_NAMES.map((name) => {
    const child = `${dir}/${name}`;
    const node = NODES[child];
    if (node === undefined) throw new Error(`fixture child missing: ${child}`);
    return `${node.type}\t${node.size}\t1\t2\t3.000000000\t4.000000000\t${child}`;
  });
  return Buffer.from(`${rows.join("\0")}\0`, "utf8");
}

/**
 * Run one FS op against the in-memory fixture.
 * @param {string} op - the op name.
 * @param {string[]} args - the op arguments.
 * @returns {{ exitCode: number, stdout: Buffer, stderr: Buffer, reason?: string }} the op result.
 */
function runFakeOp(op, args) {
  const input = args[0] ?? "";
  if (op === "list") return okResult(listingPayload(input));
  if (op === "stat") {
    const found = followNode(canonicalOf(input));
    if (found === null) return failResult("notfound", "no such file");
    return okResult(statPayload(found.node));
  }
  if (op === "lstat") {
    const node = NODES[canonicalOf(input)];
    if (node === undefined) return failResult("notfound", "no such file");
    return okResult(statPayload(node));
  }
  if (op === "realpath") {
    const found = followNode(canonicalOf(input));
    if (found === null) return failResult("notfound", "no such file");
    return okResult(Buffer.from(found.path, "utf8"));
  }
  if (op === "read") {
    const found = followNode(canonicalOf(input));
    if (found === null) return failResult("notfound", "no such file");
    const content = Buffer.from("x".repeat(found.node.size), "utf8");
    const offset = Number(args[1] ?? 0);
    const length = Number(args[2] ?? content.length);
    return okResult(content.subarray(offset, offset + length));
  }
  throw new Error(`unexpected fs op in fixture: ${op}`);
}

/**
 * View a scripted transport as the resident `WslAgent` the substrate takes.
 * @param {FakeAgentShape} fake - the scripted transport.
 * @returns {WslAgent} the fake, as the declared agent type.
 */
const asAgent = (fake) => /** @type {WslAgent} */ (/** @type {unknown} */ (fake));

/**
 * Build a scripted resident serving either the protocol-7 batch road or the
 * v6 serial road over the same in-memory fixture.
 * @param {boolean} batchCapable - whether the resident negotiates protocol 7 `batch`.
 * @returns {WslAgent} the resident double.
 */
function makeListingAgent(batchCapable) {
  /** @type {FakeAgentShape} */
  const fake = {
    protocolVersion: batchCapable ? 7 : 6,
    caps: new Set(batchCapable ? ["batch"] : []),
    fs: async ({ op, args }) => runFakeOp(op, args ?? []),
    fsb: async ({ ops }) => {
      const lines = ops.map((item, index) => {
        const result = runFakeOp(item.op, item.args);
        if (result.exitCode === 0) return `OK ${index + 1}|${result.stdout.toString("base64")}`;
        return `BAD ${index + 1}|${result.reason ?? "io"}|${result.stderr.toString("base64")}`;
      });
      return okResult(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
    },
  };
  return asAgent(fake);
}

/**
 * Caller spellings of the fixture directory that all resolve to `/real/data`,
 * whose lengths and prefixes differ from the canonical `/real/data` prefix
 * the agent puts on every listing record.
 */
const UNCLEAN_PARENTS = [
  { label: "symlink directory", displayPath: "/lnk", targetKey: FsTargetKey(posixToUnc(DISTRO, "/lnk")) },
  { label: "canonical path with trailing slash", displayPath: `${CANONICAL_DIR}/`, targetKey: FsTargetKey(`${posixToUnc(DISTRO, CANONICAL_DIR)}\\`) },
  { label: "symlink with trailing slash", displayPath: "/lnk/", targetKey: FsTargetKey(`${posixToUnc(DISTRO, "/lnk")}\\`) },
  { label: "double slashes", displayPath: "//lnk//", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\\\lnk\\\\`) },
];

/**
 * Capture one expected rejection; fails when the call resolves.
 * @param {() => Promise<unknown>} run - the call expected to reject.
 * @returns {Promise<unknown>} the rejection value.
 */
async function rejectionOf(run) {
  /** @type {unknown} */
  let caught;
  let rejected = false;
  try {
    await run();
  } catch (error) {
    rejected = true;
    caught = error;
  }
  assert.ok(rejected, "expected the call to refuse, but it resolved");
  return caught;
}

/**
 * Build a `WslFileSystem` with a fake sandbox policy context and no live agent.
 * @param {{ sandbox?: boolean, restrictToDistro?: boolean, distro?: string, defaultMode?: "read-only" | "workspace-write" | "danger-full-access", denyReads?: string[] }} [options] - provider options.
 * @returns {WslFileSystem} the provider.
 */
function makeWslFs({ sandbox = true, restrictToDistro = true, distro = DISTRO, defaultMode = "workspace-write", denyReads = [] } = {}) {
  configureAgentBackend("shell");
  const policy = { mode: defaultMode, workspaceRoot: WORKSPACE };
  const ctx = new Context();
  ctx.provide("sandboxPolicy", { defaultMode: policy.mode, resolve: () => policy });
  return new WslFileSystem(ctx, WslFileSystem.Config({
    distro,
    sandbox,
    restrictToDistro,
    denyReads,
  }));
}

/**
 * A fake `AgentSubstrate` that records which methods ran.
 * @returns {{ substrate: AgentSubstrate, calls: string[] }} the substrate stand-in and its call log.
 */
function makeRecordingSubstrate() {
  /** @type {string[]} */
  const calls = [];
  const substrate = /** @type {AgentSubstrate} */ (/** @type {unknown} */ ({
    resolve: async (/** @type {string} */ linuxPath) => {
      calls.push("resolve");
      return { displayPath: linuxPath, targetKey: posixToUnc(DISTRO, linuxPath) };
    },
    stat: async () => { calls.push("stat"); return { type: "file", size: 1, version: "v1" }; },
    readText: async () => { calls.push("readText"); return "text"; },
    streamText: async () => {
      calls.push("streamText");
      return (async function* () { yield "text"; })();
    },
    readBytes: async () => { calls.push("readBytes"); return new Uint8Array([1]); },
    readByteRange: async () => { calls.push("readByteRange"); return new Uint8Array([1]); },
    listDir: async () => { calls.push("listDir"); return []; },
    writeText: async () => { calls.push("writeText"); return { operation: "create", version: "v1", before: null, after: "x" }; },
    writeBytes: async () => { calls.push("writeBytes"); return { operation: "create", version: "v1", before: null, after: "x" }; },
    editText: async () => { calls.push("editText"); return { version: "v1", before: "a", after: "b" }; },
    patchText: async () => { calls.push("patchText"); return { version: "v1", before: "a", after: "b" }; },
    deleteFile: async () => { calls.push("deleteFile"); return { version: "v1", before: "a" }; },
    moveFile: async () => { calls.push("moveFile"); return { sourceBefore: "a", sourceDeleted: true, destination: { operation: "create", version: "v1", before: null, after: "a" } }; },
  }));
  return { substrate, calls };
}

for (const batchCapable of [true, false]) {
  const road = batchCapable ? "protocol-7 batch" : "v6 serial";
  test(`listChildren keeps whole names and canonical targetKeys on unclean parent spellings (${road})`, async () => {
    const agent = makeListingAgent(batchCapable);
    const distroFs = new DistroFs({ agent, distro: DISTRO });
    const expectedSorted = [...CHILD_NAMES].sort();
    for (const spelling of UNCLEAN_PARENTS) {
      const rows = await distroFs.listChildren({ displayPath: spelling.displayPath, targetKey: spelling.targetKey });
      const names = rows.map((row) => row.name);
      assert.deepEqual([...names].sort(), expectedSorted, `${road}, ${spelling.label}: every child name is complete`);
      for (const name of names) assert.ok(!name.includes("/"), `${road}, ${spelling.label}: "${name}" is a bare name, not a sheared path tail`);

      const byName = new Map(rows.map((row) => [row.name, row]));
      for (const plain of ["alpha.txt", "beta.txt", "secrets"]) {
        const row = byName.get(plain);
        assert.ok(row, `${spelling.label}: ${plain} is listed`);
        const direct = await distroFs.resolveTarget(`${CANONICAL_DIR}/${plain}`);
        assert.equal(row.target.targetKey, direct.targetKey, `${spelling.label}: ${plain} targetKey matches its direct targetKey`);
        assert.equal(row.target.displayPath, `${CANONICAL_DIR}/${plain}`, `${spelling.label}: display path uses the physical child path`);
        assert.equal(row.type, plain === "secrets" ? "directory" : "file");
      }

      const fileRow = byName.get("alpha.txt");
      assert.ok(fileRow);
      const readBack = await distroFs.readWholeBytes(fileRow.target, undefined, 1024);
      assert.equal(readBack.byteLength, 5, `${spelling.label}: stat/read round-trip through the listed targetKey reaches the child`);

      const alphaLink = byName.get("alplink");
      assert.ok(alphaLink, "the file symlink is listed");
      assert.equal(alphaLink.name, "alplink", "the symlink's own name is whole");
      assert.equal(alphaLink.type, "file");
      assert.equal(alphaLink.target.targetKey, (await distroFs.resolveTarget(`${CANONICAL_DIR}/alpha.txt`)).targetKey, "a followed link keys on its target");

      const dirLink = byName.get("secretlink");
      assert.ok(dirLink, "the directory symlink is listed");
      assert.equal(dirLink.name, "secretlink");
      assert.equal(dirLink.type, "directory");
      assert.equal(dirLink.target.targetKey, posixToUnc(DISTRO, `${CANONICAL_DIR}/secrets`), "the link's targetKey is its realpath, not the unclean parent join");
    }
  });
}

test("WslFileSystem.listDir denyReads filtering still hides canonical physical children listed through a symlink", async () => {
  for (const batchCapable of [true, false]) {
    resetDenyReadsCache();
    const agent = makeListingAgent(batchCapable);
    const wslFs = makeWslFs({
      sandbox: true,
      defaultMode: "workspace-write",
      denyReads: [`${CANONICAL_DIR}/secrets`, `${CANONICAL_DIR}/beta.txt`],
    });
    wslFs.denyReadsProbe = async () => `d ${CANONICAL_DIR}/secrets\nf ${CANONICAL_DIR}/beta.txt\n`;
    wslFs.agentSubstrateInstance = new AgentSubstrate({ agent, distro: DISTRO });

    for (const spelling of UNCLEAN_PARENTS) {
      const listed = await wslFs.listDir({ displayPath: spelling.displayPath, targetKey: spelling.targetKey });
      assert.deepEqual(
        listed.map((row) => row.name).sort(),
        ["alpha.txt", "alplink"],
        `${batchCapable ? "batch" : "serial"}, ${spelling.label}: denyReads excludes the denied directory, the denied file, and the link into it`,
      );
      for (const row of listed) {
        const linux = uncToPosix(row.target.targetKey)?.linuxPath ?? row.target.displayPath;
        assert.ok(!linux.startsWith(`${CANONICAL_DIR}/secrets`), "no surviving row carries a physical key inside a denyReads directory");
      }
    }
  }
});

test("restrictToDistro refuses foreign-distro targets with watch's exact refusal on reads and unconfined writes", async () => {
  const signal = new AbortController().signal;
  /** @type {ExecPolicy} */
  const escalated = { mode: "danger-full-access", workspaceRoot: WORKSPACE };

  /** Target-routed calls that must carry watch's foreign-distro refusal. */
  /** @type {Array<[string, TargetRoute]>} */
  const foreignRoutes = [
    ["stat", (fs, target) => fs.stat(target, signal)],
    ["readText", (fs, target) => fs.readText(target, signal)],
    ["streamText", (fs, target) => fs.streamText(target, signal)],
    ["readBytes", (fs, target) => fs.readBytes(target, signal, 64)],
    ["readByteRange", (fs, target) => fs.readByteRange(target, { offset: 0, length: 4 }, signal)],
    ["listDir", (fs, target) => fs.listDir(target, signal)],
    ["substrateForTarget", (fs, target) => fs.substrateForTarget(target)],
  ];

  /** Unconfined write routes (source or sole target is the foreign one). */
  /** @type {Array<[string, WriteRoute]>} */
  const writeRoutes = [
    ["writeText", (fs, target, policy) => fs.writeText(target, "x", undefined, signal, policy)],
    ["writeBytes", (fs, target, policy) => fs.writeBytes(target, new Uint8Array([1]), undefined, signal, policy)],
    ["editText", (fs, target, policy) => fs.editText(target, { oldString: "a", newString: "b", replaceAll: false }, undefined, signal, policy)],
    ["patchText", (fs, target, policy) => fs.patchText(target, [], undefined, signal, policy)],
    ["deleteFile", (fs, target, policy) => fs.deleteFile(target, undefined, signal, policy)],
    ["moveFile source", (fs, target, policy) => fs.moveFile(target, { displayPath: "/home/andy/b", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\b`) }, {}, signal, policy)],
  ];

  /** @type {Array<{ name: string, sandbox: boolean, defaultMode: "workspace-write" | "danger-full-access", writePolicy?: ExecPolicy, checkReads: boolean, checkWrites: boolean }>} */
  const profiles = [
    { name: "sandbox workspace-write reads", sandbox: true, defaultMode: "workspace-write", checkReads: true, checkWrites: false },
    { name: "sandbox: false reads and writes", sandbox: false, defaultMode: "workspace-write", checkReads: true, checkWrites: true },
    { name: "danger-full-access deployment reads and writes", sandbox: true, defaultMode: "danger-full-access", checkReads: true, checkWrites: true },
    { name: "per-call danger-full-access writes", sandbox: true, defaultMode: "workspace-write", writePolicy: escalated, checkReads: false, checkWrites: true },
  ];

  for (const profile of profiles) {
    resetDenyReadsCache();
    const wslFs = makeWslFs({
      sandbox: profile.sandbox,
      restrictToDistro: true,
      defaultMode: profile.defaultMode,
      denyReads: ["~/.ssh"],
    });
    const pinned = makeRecordingSubstrate();
    const foreignSub = makeRecordingSubstrate();
    wslFs.agentSubstrateInstance = pinned.substrate;
    wslFs.agentSubstrates.set(FOREIGN_DISTRO, foreignSub.substrate);
    let denyProbes = 0;
    wslFs.denyReadsProbe = async () => {
      denyProbes += 1;
      return "d /home/andy/.ssh\n";
    };

    const foreign = { displayPath: "/etc/hostname", targetKey: FsTargetKey(`\\\\wsl.localhost\\${FOREIGN_DISTRO}\\etc\\hostname`) };
    const watchError = await rejectionOf(() => wslFs.watch(foreign, () => {}, signal));
    assert.ok(watchError instanceof FsError, "watch refuses with FsError");
    assert.equal(watchError.code, "FS_OUTSIDE_DISTRO");

    /** @type {Array<[string, TargetRoute]>} */
    const toRun = profile.checkReads ? [...foreignRoutes] : [];
    if (profile.checkWrites) {
      for (const [name, run] of writeRoutes) {
        toRun.push([name, (fs, target) => run(fs, target, profile.writePolicy ?? escalated)]);
      }
    }

    for (const [routeName, run] of toRun) {
      const error = await rejectionOf(() => run(wslFs, foreign));
      assert.ok(error instanceof FsError, `${profile.name} / ${routeName}: refusal is an FsError like watch's, got ${String(error)}`);
      assert.equal(error.code, watchError.code, `${profile.name} / ${routeName}: same refusal code as watch`);
      assert.equal(String(error.code), "FS_OUTSIDE_DISTRO");
      assert.equal(error.message, watchError.message, `${profile.name} / ${routeName}: same refusal message as watch`);
    }

    // Forward-slash WSL UNC spelling of another distro refuses the same way.
    const slashForeign = { displayPath: "/etc/hostname", targetKey: FsTargetKey(`//wsl.localhost/${FOREIGN_DISTRO}/etc/hostname`) };
    for (const [routeName, run] of foreignRoutes) {
      const error = await rejectionOf(() => run(wslFs, slashForeign));
      assert.ok(error instanceof FsError && String(error.code) === "FS_OUTSIDE_DISTRO" && error.message === watchError.message, `${profile.name} / ${routeName}: forward-slash UNC also refused like watch`);
    }

    assert.equal(denyProbes, 0, `${profile.name}: a refused foreign target never probes that distro's denyReads`);
    assert.deepEqual(pinned.calls, [], `${profile.name}: the pinned substrate is never called for a foreign target`);
    assert.deepEqual(foreignSub.calls, [], `${profile.name}: the foreign distro's substrate is never reached`);
  }
});

test("non-distro targetKeys refuse like watch on target-routed methods, and moveFile still refuses foreign destinations", async () => {
  const signal = new AbortController().signal;
  resetDenyReadsCache();
  const wslFs = makeWslFs({ sandbox: false, restrictToDistro: true });
  const pinned = makeRecordingSubstrate();
  wslFs.agentSubstrateInstance = pinned.substrate;
  const nonUnc = { displayPath: "C:\\x", targetKey: FsTargetKey("C:\\x") };

  const watchError = await rejectionOf(() => wslFs.watch(nonUnc, () => {}, signal));
  assert.ok(watchError instanceof FsError && watchError.code === "FS_IO_ERROR");

  const errors = await Promise.all([
    rejectionOf(() => wslFs.stat(nonUnc, signal)),
    rejectionOf(() => wslFs.readText(nonUnc, signal)),
    rejectionOf(() => wslFs.streamText(nonUnc, signal)),
    rejectionOf(() => wslFs.readBytes(nonUnc, signal, 16)),
    rejectionOf(() => wslFs.readByteRange(nonUnc, { offset: 0, length: 4 }, signal)),
    rejectionOf(() => wslFs.listDir(nonUnc, signal)),
    rejectionOf(() => wslFs.writeText(nonUnc, "x", undefined, signal)),
    rejectionOf(() => wslFs.writeBytes(nonUnc, new Uint8Array([1]), undefined, signal)),
    rejectionOf(() => wslFs.editText(nonUnc, { oldString: "a", newString: "b", replaceAll: false }, undefined, signal)),
    rejectionOf(() => wslFs.patchText(nonUnc, [], undefined, signal)),
    rejectionOf(() => wslFs.deleteFile(nonUnc, undefined, signal)),
  ]);
  for (const error of errors) {
    assert.ok(error instanceof FsError, "non-distro targetKey refusal is an FsError like watch's");
    assert.equal(error.code, watchError.code);
    assert.match(error.message, /not a path inside the distro/);
  }
  assert.deepEqual(pinned.calls, [], "non-distro targets never reach the distro substrate");

  // moveFile keeps its own cross-distro refusal (distinct message, same FS_OUTSIDE_DISTRO code).
  const source = { displayPath: "/home/andy/a", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\a`) };
  const destination = { displayPath: "/home/andy/a", targetKey: FsTargetKey(`\\\\wsl.localhost\\${FOREIGN_DISTRO}\\home\\andy\\a`) };
  const moveError = await rejectionOf(() => wslFs.moveFile(source, destination, {}, signal, { mode: "danger-full-access", workspaceRoot: WORKSPACE }));
  assert.ok(moveError instanceof FsError && String(moveError.code) === "FS_OUTSIDE_DISTRO");
  assert.match(moveError.message, /different WSL distros/);
});

test("moveFile accepts a Windows drive source and converts it into the destination distro's /mnt spelling", async () => {
  const wslFs = makeWslFs({ sandbox: false, restrictToDistro: true });
  const recording = makeRecordingSubstrate();
  /** @type {Array<{ source: { displayPath: string, targetKey: string }, destination: { displayPath: string, targetKey: string } }>} */
  const seen = [];
  const original = recording.substrate.moveFile;
  recording.substrate.moveFile = async (source, destination) => {
    seen.push({ source, destination });
    return original(source, destination, {});
  };
  wslFs.agentSubstrateInstance = recording.substrate;
  const source = { displayPath: "C:\\work\\a.txt", targetKey: FsTargetKey("C:\\work\\a.txt") };
  const destination = { displayPath: "/home/andy/b.txt", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\home\\andy\\b.txt`) };
  await wslFs.moveFile(source, destination, {}, undefined, { mode: "danger-full-access", workspaceRoot: WORKSPACE });
  assert.equal(seen.length, 1, "the drive-letter source reaches the substrate instead of being refused");
  const call = seen[0];
  assert.ok(call);
  assert.equal(call.source.targetKey, `\\\\wsl.localhost\\${DISTRO}\\mnt\\c\\work\\a.txt`, "the source is translated into /mnt/c inside the destination's distro");
  assert.equal(call.source.displayPath, "/mnt/c/work/a.txt");
  assert.equal(call.destination.targetKey, destination.targetKey);
});

test("moveFile checks denyReads for the converted endpoint's own distro, not the pinned one", async () => {
  resetDenyReadsCache();
  const wslFs = makeWslFs({ sandbox: true, restrictToDistro: false, distro: "", defaultMode: "workspace-write" });
  wslFs.resolvedDistro = "ubuntu";
  /** @type {string[]} */
  const resolveCalls = [];
  const debianSubstrate = /** @type {any} */ ({
    resolve: async (/** @type {string} */ linuxPath) => {
      resolveCalls.push(linuxPath);
      return { displayPath: linuxPath, targetKey: posixToUnc("debian", linuxPath) };
    },
    moveFile: async () => {
      throw new Error("the deny guard must refuse before the move runs");
    },
  });
  wslFs.agentSubstrates.set("debian", debianSubstrate);
  /** @type {string[]} */
  const denyDistros = [];
  wslFs.denyMasksFor = async (/** @type {string} */ distro) => {
    denyDistros.push(distro);
    return { dirs: ["/mnt/c/secret"], files: [] };
  };
  const source = { displayPath: "/home/andy/a.txt", targetKey: FsTargetKey("\\\\wsl.localhost\\debian\\home\\andy\\a.txt") };
  const destination = { displayPath: "C:\\secret\\file.txt", targetKey: FsTargetKey("C:\\secret\\file.txt") };
  const error = await rejectionOf(() => wslFs.moveFile(source, destination, {}, undefined, { mode: "workspace-write", workspaceRoot: WORKSPACE }));
  assert.ok(error instanceof FsError && String(error.code) === "FS_READ_DENIED", `expected FS_READ_DENIED, got ${String(error)}`);
  assert.ok(denyDistros.length > 0, "the denyReads guard ran");
  assert.deepEqual([...new Set(denyDistros)], ["debian"], "both endpoints are probed in the distro that will execute the converted move");
  assert.ok(resolveCalls.includes("/mnt/c/secret/file.txt"), "the converted drive endpoint was resolved inside debian");
});

test("restrictToDistro controls: relaxed, auto and default modes match watch's routing stance", async () => {
  resetDenyReadsCache();
  const foreign = { displayPath: "/etc/hostname", targetKey: FsTargetKey(`\\\\wsl.localhost\\${FOREIGN_DISTRO}\\etc\\hostname`) };
  const signal = new AbortController().signal;

  // restrictToDistro: false serves the foreign distro through its own substrate.
  {
    const relaxed = makeWslFs({ sandbox: false, restrictToDistro: false });
    const pinned = makeRecordingSubstrate();
    const foreignSub = makeRecordingSubstrate();
    relaxed.agentSubstrateInstance = pinned.substrate;
    relaxed.agentSubstrates.set(FOREIGN_DISTRO, foreignSub.substrate);
    assert.equal((await relaxed.stat(foreign, signal))?.version, "v1", "stat reaches the foreign substrate when restrictToDistro is off");
    assert.equal(await relaxed.readText(foreign, signal), "text");
    await relaxed.writeText(foreign, "x", undefined, signal, { mode: "danger-full-access", workspaceRoot: WORKSPACE });
    assert.ok(foreignSub.calls.includes("stat") && foreignSub.calls.includes("readText") && foreignSub.calls.includes("writeText"));
    assert.deepEqual(pinned.calls, [], "the foreign target is served by its own distro's substrate");
  }

  // Auto distro mode follows the target's UNC distro, like watch (no configuredName).
  {
    const auto = makeWslFs({ distro: "", sandbox: false, restrictToDistro: true });
    const pinned = makeRecordingSubstrate();
    const foreignSub = makeRecordingSubstrate();
    auto.agentSubstrateInstance = pinned.substrate;
    auto.agentSubstrates.set(FOREIGN_DISTRO, foreignSub.substrate);
    assert.equal(await auto.distroForTarget(foreign), FOREIGN_DISTRO);
    assert.equal(await auto.readText(foreign, signal), "text");
    assert.deepEqual(foreignSub.calls, ["readText"], "auto distro mode routes a foreign UNC to its own distro");
  }

  // Explicit "default" distro mode pins WSL's default distro and refuses another one like watch.
  {
    const defaultModeFs = makeWslFs({ distro: "default", sandbox: false, restrictToDistro: true });
    defaultModeFs.resolvedDistro = DISTRO;
    const foreignSub = makeRecordingSubstrate();
    defaultModeFs.agentSubstrates.set(FOREIGN_DISTRO, foreignSub.substrate);
    const watchError = await rejectionOf(() => defaultModeFs.watch(foreign, () => {}, signal));
    assert.ok(watchError instanceof FsError && String(watchError.code) === "FS_OUTSIDE_DISTRO");
    const readError = await rejectionOf(() => defaultModeFs.readText(foreign, signal));
    assert.ok(readError instanceof FsError && String(readError.code) === "FS_OUTSIDE_DISTRO");
    assert.equal(readError.message, watchError.message);
    assert.deepEqual(foreignSub.calls, []);
  }

  // Same-distro target under the pin still reaches the pinned substrate.
  {
    const pinnedFs = makeWslFs({ sandbox: false, restrictToDistro: true });
    const pinned = makeRecordingSubstrate();
    pinnedFs.agentSubstrateInstance = pinned.substrate;
    const home = { displayPath: "/etc/hostname", targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}\\etc\\hostname`) };
    assert.equal((await pinnedFs.stat(home, signal))?.version, "v1");
    assert.deepEqual(pinned.calls, ["stat"]);
  }
});
