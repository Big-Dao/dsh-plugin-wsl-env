/**
 * Tests for native binary selection in the confined resident factory
 * (`lib/agent-confined.js`):
 *
 * - `agentBackend` `shell` / `auto` / `native` semantics per start;
 * - native spawn checklist dropping `base64` / `sha256sum` while still guarding
 *   the workspace root against symlinks and recreating a missing root;
 * - native binary visibility under `maskWindowsDrive` and `denyMasks`;
 * - `maskWindowsDrive` shell-entry binding into the private run dir;
 * - native start verdict (suspect / demote / recover) in `auto` vs `native`;
 * - real Linux `bwrap` + real Rust binary end-to-end confinement, NUL stdin,
 *   outside-workspace refusal, and runtime backend switching.
 *
 *   node --test test/agent-confined-native.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as confined from "../lib/agent-confined.js";
import { AGENT_PRIVATE_RUN_DIR, AGENT_READONLY_PRIVATE_RUN_DIR } from "../lib/bwrap.js";
import { NATIVE_AGENT_ENV, clearNativeBackendCache, configureAgentBackend, configuredAgentBackend } from "../lib/native-agent.js";

const { confinedAgent, resetConfinedAgents, runSpawnChecklist, spawnChecklistScript } = confined;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NATIVE_X64 = join(ROOT, "agent", "native", "linux-x86_64", "dsh-wsl-agent");
const NATIVE_DIGEST = createHash("sha256").update(readFileSync(NATIVE_X64)).digest("hex");
const CAN_RUN_NATIVE = process.platform === "linux" && process.arch === "x64" && existsSync(NATIVE_X64);

const BWRAP_PROBE = process.platform === "linux" && existsSync("/usr/bin/bwrap")
  ? spawnSync("/usr/bin/bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "true"], { encoding: "utf8" })
  : { status: 1 };
const CAN_RUN_BWRAP = BWRAP_PROBE.status === 0;

/** @param {string} value */
const shQuote = (value) => `'${value.replace(/'/gu, `'\\''`)}'`;

/**
 * A local stand-in for `wsl.exe` that strips `-d <distro> --exec` and executes
 * the remaining command directly, with a sandboxed `HOME` and system `PATH`.
 * @param {string} dir
 * @param {{ homeDir: string, logPath?: string, arch?: string | null }} options
 */
function makeFakeWsl(dir, { homeDir, logPath, arch = null }) {
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dir, { recursive: true });
  const fakePath = join(dir, "wsl");
  const lines = [
    "#!/bin/sh",
    'if [ "$1" = "-d" ]; then shift 2; fi',
    'if [ "$1" = "--exec" ]; then shift; fi',
    `export HOME=${shQuote(homeDir)}`,
    "export PATH=/usr/local/bin:/usr/bin:/bin",
  ];
  if (arch !== null) {
    lines.push(`if [ "$1" = "uname" ]; then printf '%s\\n' ${shQuote(arch)}; exit 0; fi`);
  }
  if (logPath !== undefined) {
    lines.push(`{ printf '%s\\n' "$@"; printf '@@@\\n'; } >> ${shQuote(logPath)}`);
  }
  lines.push('exec "$@"', "");
  writeFileSync(fakePath, lines.join("\n"), { mode: 0o755 });
  chmodSync(fakePath, 0o755);
  return fakePath;
}

/** @param {string} logPath */
function readWslCalls(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").split("\n@@@\n").filter((entry) => entry.trim().length > 0);
}

/**
 * Run `fn` with a pinned `agentBackend` and optional `DSH_WSL_AGENT_NATIVE`,
 * restoring process-wide state and clearing caches afterwards.
 * @param {"auto" | "native" | "shell"} mode
 * @param {Record<string, string | undefined>} vars
 * @param {() => Promise<void>} fn
 */
async function withBackend(mode, vars, fn) {
  const savedBackend = configuredAgentBackend();
  const savedSource = process.env[NATIVE_AGENT_ENV];
  configureAgentBackend(mode);
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  clearNativeBackendCache();
  resetConfinedAgents();
  try {
    await fn();
  } finally {
    configureAgentBackend(savedBackend);
    if (savedSource === undefined) delete process.env[NATIVE_AGENT_ENV];
    else process.env[NATIVE_AGENT_ENV] = savedSource;
    clearNativeBackendCache();
    resetConfinedAgents();
  }
}

test("native spawn checklist keeps root/symlink guards and omits base64 and sha256sum", async () => {
  const shellScript = spawnChecklistScript("/home/u/ws");
  assert.match(shellScript, /echo base64 >&2/u);
  assert.match(shellScript, /echo sha256sum >&2/u);
  assert.match(shellScript, /echo interpreter >&2/u);

  const nativeScript = spawnChecklistScript("/home/u/ws", true);
  assert.doesNotMatch(nativeScript, /base64|sha256sum|interpreter/u);
  assert.ok(nativeScript.indexOf('[ ! -L "$1" ]') < nativeScript.indexOf('mkdir -p -- "$1"'));
  assert.match(nativeScript, /pwd -P/u);

  /** @type {string[][]} */
  const calls = [];
  await runSpawnChecklist({
    wslPath: "wsl.exe",
    distro: "Ubuntu",
    root: "/home/u/ws",
    native: true,
    runFn: async (argv) => { calls.push(argv); },
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]?.slice(0, 3), ["--exec", "sh", "-c"]);
  assert.equal(calls[0]?.at(-2), "sh");
  assert.equal(calls[0]?.at(-1), "/home/u/ws");
  assert.doesNotMatch(calls[0]?.[3] ?? "", /base64|sha256sum/u);

  await assert.rejects(
    () => runSpawnChecklist({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      root: "/home/u/link",
      native: true,
      runFn: async () => { throw new Error("workspace-symlink"); },
    }),
    /the workspace root in Ubuntu is a symlink/u,
  );
  await assert.rejects(
    () => runSpawnChecklist({
      wslPath: "wsl.exe",
      distro: "Ubuntu",
      root: "/x",
      native: true,
      runFn: async () => { throw new Error("workspace-root"); },
    }),
    /checklist step 'workspace-root' failed in Ubuntu/u,
  );

  // Default runFn round trip (no injected runFn) through the fake transport.
  if (process.platform !== "win32") {
    const root = mkdtempSync(join(tmpdir(), "dsh-confined-checklist-"));
    try {
      const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir: join(root, "home") });
      const ws = join(root, "fresh-ws");
      await runSpawnChecklist({ wslPath: fakeWsl, distro: "Ubuntu", root: ws, native: true });
      assert.equal(existsSync(ws), true, "native checklist creates a missing workspace root");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("agentBackend: shell forces the shell entry, keeps shell checklist, and runs no read-only checklist", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-shell-"));
  try {
    await withBackend("shell", { [NATIVE_AGENT_ENV]: NATIVE_X64 }, async () => {
      if (process.platform !== "win32") {
        const logPath = join(root, "wsl.log");
        const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir: join(root, "home"), logPath });
        const agent = confinedAgent({
          distro: "Ubuntu",
          wslPath: fakeWsl,
          policy: { mode: "workspace-write", workspaceRoot: join(root, "ws") },
        });
        assert.equal(agent.scriptPath.endsWith("wsl-agent.sh"), true);
        assert.equal(agent.signalable, true);
        assert.equal(agent.serialRequests, true);
        assert.equal(await agent.prepare?.(), undefined);
        const calls = readWslCalls(logPath);
        assert.equal(calls.length, 1, "shell workspace-write runs one checklist round trip");
        assert.match(calls[0] ?? "", /base64/u);
        assert.match(calls[0] ?? "", /sha256sum/u);
        await agent.close();
      }

      // read-only under shell backend never invokes wslPath at all (default wsl.exe is not spawned).
      const readOnly = confinedAgent({
        distro: "Ubuntu",
        policy: { mode: "read-only", workspaceRoot: "/" },
      });
      assert.equal(await readOnly.prepare?.(), undefined);
      assert.equal(readOnly.argvPrefix.includes("--tmpfs"), false);
      assert.equal(readOnly.defaultScriptPath.endsWith("wsl-agent.sh"), true);
      await readOnly.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agentBackend: auto selects the native prepared entry with direct-exec transport and slim checklist", { skip: CAN_RUN_NATIVE ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-auto-"));
  try {
    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const logPath = join(root, "wsl.log");
      const homeDir = join(root, "home");
      const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir, logPath });
      const agent = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: join(root, "ws") },
      });
      const entry = await agent.prepare?.();
      assert.ok(entry !== undefined, "auto returns the prepared native entry");
      assert.equal(entry.scriptPath.startsWith(`${homeDir}/.local/lib/dsh-wsl/agent/`), true);
      assert.equal(entry.scriptPath.endsWith("/dsh-wsl-agent"), true);
      assert.equal(entry.expectedDigest, NATIVE_DIGEST);
      assert.equal(entry.signalable, false, "native reads KILL frames; USR1 would kill it");
      assert.equal(entry.serialRequests, false);
      assert.equal(typeof entry.spawnTransport, "function");

      const checklists = readWslCalls(logPath).filter((call) => call.includes("echo workspace-symlink"));
      assert.equal(checklists.length, 1);
      assert.doesNotMatch(checklists[0] ?? "", /base64|sha256sum/u, "native checklist does not require base64 or sha256sum");

      // Direct invocation of the prepared transport spawns the binary itself, not `sh <script>`.
      assert.ok(entry.spawnTransport !== undefined);
      const child = entry.spawnTransport({ wslPath: fakeWsl, distro: "Ubuntu", scriptPath: entry.scriptPath, argvPrefix: [], leaseMs: 0 });
      const hello = await new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("native HELLO timed out")), 5000);
        child.stdout?.on("data", (chunk) => {
          buf += String(chunk);
          const nl = buf.indexOf("\n");
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(buf.slice(0, nl));
            child.stdin?.end("SHUTDOWN\n");
          }
        });
        child.on("error", reject);
        child.on("exit", (code) => {
          if (buf.length === 0) reject(new Error(`native exited before HELLO: ${code}`));
        });
      });
      assert.match(String(hello), new RegExp(`^HELLO\\|wsl-agent\\|.*\\|${NATIVE_DIGEST}\\|`, "u"));
      await new Promise((resolve) => child.on("close", resolve));
      await agent.close();

      // read-only in auto also selects native without running a workspace checklist.
      const before = readWslCalls(logPath).length;
      const readOnly = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "read-only", workspaceRoot: "/" },
      });
      const roEntry = await readOnly.prepare?.();
      assert.equal(roEntry?.expectedDigest, NATIVE_DIGEST);
      assert.equal(readWslCalls(logPath).slice(before).some((call) => call.includes("workspace-symlink")), false);
      await readOnly.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("agentBackend: auto falls back to shell on native prepare failure; native refuses explicitly", { skip: CAN_RUN_NATIVE ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-fallback-"));
  try {
    const missingSource = join(root, "missing-native");
    await withBackend("auto", { [NATIVE_AGENT_ENV]: missingSource }, async () => {
      const logPath = join(root, "wsl-auto.log");
      const fakeWsl = makeFakeWsl(join(root, "bin-auto"), { homeDir: join(root, "home-auto"), logPath });
      const agent = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: join(root, "ws") },
      });
      assert.equal(await agent.prepare?.(), undefined, "auto falls back to the shell default entry");
      const checklists = readWslCalls(logPath).filter((call) => call.includes("workspace-symlink"));
      assert.ok(checklists.some((call) => call.includes("sha256sum")), "shell fallback still verifies shell tool floor");
    });

    await withBackend("native", { [NATIVE_AGENT_ENV]: missingSource }, async () => {
      const fakeWsl = makeFakeWsl(join(root, "bin-native"), { homeDir: join(root, "home-native") });
      const agent = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: join(root, "ws") },
      });
      await assert.rejects(() => agent.prepare?.() ?? Promise.resolve(), (error) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /agentBackend: "native"/u);
        assert.match(message, /missing-native|ENOENT/u);
        return true;
      });
      await agent.close();
    });

    // Unsupported architecture branch.
    const archWsl = makeFakeWsl(join(root, "bin-arch"), { homeDir: join(root, "home-arch"), arch: "riscv64" });
    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const agent = confinedAgent({ distro: "Ubuntu", wslPath: archWsl, policy: { mode: "read-only", workspaceRoot: "/" } });
      assert.equal(await agent.prepare?.(), undefined);
      await agent.close();
    });
    await withBackend("native", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const agent = confinedAgent({ distro: "Ubuntu", wslPath: archWsl, policy: { mode: "read-only", workspaceRoot: "/" } });
      await assert.rejects(() => agent.prepare?.() ?? Promise.resolve(), /agentBackend: "native".*riscv64/u);
      await agent.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nativeBinaryHiddenReason checks /mnt, directory masks and file masks precisely", () => {
  const fn = confined.nativeBinaryHiddenReason;
  assert.equal(typeof fn, "function");
  const bin = "/home/u/.local/lib/dsh-wsl/agent/abc/dsh-wsl-agent";
  assert.equal(fn(bin, {}), undefined);
  assert.equal(fn(bin, { maskWindowsDrive: false }), undefined);
  assert.equal(fn("/mnt", { maskWindowsDrive: true }) !== undefined, true);
  assert.equal(fn("/mnt/c/cache/dsh-wsl-agent", { maskWindowsDrive: true }) !== undefined, true);
  assert.equal(fn("/mnt2/cache/dsh-wsl-agent", { maskWindowsDrive: true }), undefined);
  assert.equal(fn("/mnt/c/cache/dsh-wsl-agent", { maskWindowsDrive: false }), undefined);

  assert.equal(fn(bin, { denyMasks: { dirs: ["/home/u/.local/lib"], files: [] } }) !== undefined, true);
  assert.equal(fn(bin, { denyMasks: { dirs: ["/home/u/.local/lib/"], files: [] } }) !== undefined, true, "trailing slash normalized");
  assert.equal(fn(bin, { denyMasks: { dirs: ["/home/u/.local"], files: [] } }) !== undefined, true);
  assert.equal(fn("/opt/bin", { denyMasks: { dirs: ["/opt/bin"], files: [] } }) !== undefined, true, "exact dir equality covered");
  assert.equal(fn(bin, { denyMasks: { dirs: ["/"], files: [] } }) !== undefined, true, "root dir covers everything");
  assert.equal(fn(bin, { denyMasks: { dirs: ["/home/u/.locality"], files: [] } }), undefined, "sibling prefix is not a child");
  assert.equal(fn(bin, { denyMasks: { dirs: [], files: [bin] } }) !== undefined, true);
  assert.equal(fn(bin, { denyMasks: { dirs: [], files: ["/home/u/.local"] } }), undefined, "file mask does not cover subtree");
});

test("confinedAgent declines profile-hidden native in auto and refuses in native", { skip: CAN_RUN_NATIVE ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-hidden-"));
  try {
    const homeDir = join(root, "home");
    const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir });
    let nativePath = "";
    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const first = confinedAgent({ distro: "Ubuntu", wslPath: fakeWsl, policy: { mode: "read-only", workspaceRoot: "/" } });
      const entry = await first.prepare?.();
      assert.ok(entry !== undefined);
      nativePath = entry.scriptPath;
      await first.close();
    });
    assert.ok(nativePath.length > 0);

    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const dirMasked = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: join(root, "ws") },
        denyMasks: { dirs: [join(homeDir, ".local", "lib")], files: [] },
      });
      assert.equal(await dirMasked.prepare?.(), undefined, "dir mask over native cache declines native in auto");

      const fileMasked = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "read-only", workspaceRoot: "/" },
        denyMasks: { dirs: [], files: [nativePath] },
      });
      assert.equal(await fileMasked.prepare?.(), undefined, "file mask over native binary declines native in auto");

      const unrelatedMask = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "read-only", workspaceRoot: "/" },
        denyMasks: { dirs: ["/etc/secret"], files: ["/etc/secret.key"] },
      });
      assert.notEqual(await unrelatedMask.prepare?.(), undefined, "unrelated masks leave native visible");
      await dirMasked.close();
      await fileMasked.close();
      await unrelatedMask.close();
    });

    await withBackend("native", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const dirMasked = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "read-only", workspaceRoot: "/" },
        denyMasks: { dirs: [join(homeDir, ".local", "lib")], files: [] },
      });
      await assert.rejects(() => dirMasked.prepare?.() ?? Promise.resolve(), /agentBackend: "native"[^\n]*masked|hidden|denyReads/iu);
      await dirMasked.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native verdict: auto falls back after native failure and demotes on shell success; native refuses until recovery", { skip: CAN_RUN_NATIVE ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-verdict-"));
  try {
    const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir: join(root, "home") });
    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const agent = confinedAgent({ distro: "Ubuntu", wslPath: fakeWsl, policy: { mode: "read-only", workspaceRoot: "/" } });
      assert.notEqual(await agent.prepare?.(), undefined);

      // Native start fails -> suspicion: next auto start uses shell.
      agent.onStart?.({ ok: false, native: true });
      assert.equal(await agent.prepare?.(), undefined, "suspect native is skipped on next start");

      // Shell also fails -> environmental outage, suspicion clears without demotion.
      agent.onStart?.({ ok: false, native: false });
      assert.notEqual(await agent.prepare?.(), undefined, "environmental failure does not demote native");

      // Native fails, then shell succeeds -> demotion window.
      agent.onStart?.({ ok: false, native: true });
      agent.onStart?.({ ok: true, native: false });
      assert.equal(await agent.prepare?.(), undefined, "shell success after native failure demotes native");

      // Strict native refuses while demoted.
      configureAgentBackend("native");
      await assert.rejects(() => agent.prepare?.() ?? Promise.resolve(), /agentBackend: "native"/u);

      // Native works again -> clears demotion and serves native in strict mode.
      agent.onStart?.({ ok: true, native: true });
      assert.notEqual(await agent.prepare?.(), undefined);

      // Strict native also refuses during bare suspicion (not yet demoted).
      agent.onStart?.({ ok: false, native: true });
      await assert.rejects(() => agent.prepare?.() ?? Promise.resolve(), /agentBackend: "native"/u);
      await agent.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a workspace-symlink checklist rejection is not counted against the native binary", { skip: CAN_RUN_NATIVE ? false : "Linux x86_64 native binary required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-symlink-"));
  try {
    const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir: join(root, "home") });
    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const realDir = join(root, "real-ws");
      const linkPath = join(root, "link-ws");
      mkdirSync(realDir);
      symlinkSync(realDir, linkPath);
      const agent = confinedAgent({
        distro: "Ubuntu",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: linkPath },
      });
      await assert.rejects(() => agent.prepare?.() ?? Promise.resolve(), /symlink/u);

      // Replace symlink with a real physical directory: native is still eligible.
      rmSync(linkPath);
      mkdirSync(linkPath);
      const entry = await agent.prepare?.();
      assert.notEqual(entry, undefined, "workspace checklist failure did not demote or suspect native");
      await agent.close();
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maskWindowsDrive binds the shell script directory into the private run dir before hiding /mnt", () => {
  resetConfinedAgents();
  try {
    const write = confinedAgent({
      distro: "ubuntu",
      policy: { mode: "workspace-write", workspaceRoot: "/home/u/ws" },
      maskWindowsDrive: true,
    });
    assert.equal(write.defaultScriptPath, `${AGENT_PRIVATE_RUN_DIR}/entry/wsl-agent.sh`);
    const writePrefix = write.argvPrefix;
    const destRoBind = writePrefix.indexOf(`${AGENT_PRIVATE_RUN_DIR}/entry`);
    assert.ok(destRoBind > 0 && writePrefix[destRoBind - 1] === "--dir");
    const roBindSrc = writePrefix.lastIndexOf("--ro-bind");
    assert.ok(roBindSrc > destRoBind, "entry directory is ro-bound after its tmpfs and --dir");
    assert.ok(writePrefix[roBindSrc + 2] === `${AGENT_PRIVATE_RUN_DIR}/entry`);
    const mntAt = writePrefix.indexOf("/mnt");
    assert.ok(mntAt > roBindSrc && writePrefix[mntAt - 1] === "--tmpfs", "/mnt tmpfs comes after the entry bind and shadows /mnt");

    const readOnly = confinedAgent({
      distro: "ubuntu",
      policy: { mode: "read-only", workspaceRoot: "/" },
      maskWindowsDrive: true,
    });
    assert.equal(readOnly.defaultScriptPath, `${AGENT_READONLY_PRIVATE_RUN_DIR}/entry/wsl-agent.sh`);
    assert.ok(readOnly.argvPrefix.includes(AGENT_READONLY_PRIVATE_RUN_DIR));

    const visible = confinedAgent({
      distro: "ubuntu",
      policy: { mode: "read-only", workspaceRoot: "/" },
      maskWindowsDrive: false,
    });
    assert.equal(visible.defaultScriptPath.endsWith("wsl-agent.sh"), true);
    assert.equal(visible.defaultScriptPath.startsWith(AGENT_PRIVATE_RUN_DIR), false);
  } finally {
    resetConfinedAgents();
  }
});

test("real bwrap: confined native resident enforces mount table, keeps NUL stdin, and switches per start", { skip: CAN_RUN_NATIVE && CAN_RUN_BWRAP ? false : "Linux x86_64 native binary and working bwrap required" }, async () => {
  // Place `outsideDir` OUTSIDE /tmp and /dev/shm (which workspace-write grants
  // writable) so its refusal inside bwrap proves the kernel mount fence, not a
  // temp-area coincidence. The repo root itself is read-only inside bwrap.
  const root = mkdtempSync(join(ROOT, ".tmp-agent-confined-e2e-"));
  try {
    const homeDir = join(root, "home");
    const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir });
    const wsDir = join(root, "ws-fresh"); // intentionally absent: checklist must create it
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir);
    const tmpMarker = join("/tmp", `dsh-confined-native-e2e-${process.pid}-${Date.now()}.txt`);
    rmSync(tmpMarker, { force: true });

    await withBackend("auto", { [NATIVE_AGENT_ENV]: "" }, async () => {
      const agent = confinedAgent({
        distro: "ubuntu-e2e",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: wsDir },
      });
      try {
        // 1. Native start inside real bwrap, with workspace root created by checklist.
        const stdinRes = await agent.exec({ cwd: wsDir, argv: ["cat"], timeoutMs: 5_000, stdin: Buffer.from([0x61, 0x00, 0x62, 0x0a]) });
        assert.equal(stdinRes.exitCode, 0, `native cat failed: ${stdinRes.stderr.toString("utf8")}`);
        assert.deepEqual([...stdinRes.stdout], [0x61, 0x00, 0x62, 0x0a], "native keeps NUL and trailing newline inside bwrap");
        assert.equal(existsSync(wsDir), true, "native checklist created missing workspace root");
        assert.equal(agent.scriptPath.startsWith(`${homeDir}/.local/lib/dsh-wsl/agent/`), true, "agent is on native entry");
        assert.equal(agent.signalable, false);
        assert.equal(agent.serialRequests, false);
        assert.ok(agent.agentPid !== undefined);
        assert.equal(readlinkSync(`/proc/${agent.agentPid}/exe`), agent.scriptPath, "confined process is the native ELF itself");

        // 2. FS write/read inside workspace works; write outside workspace is kernel-refused.
        const inside = join(wsDir, "inside.txt");
        const wrote = await agent.fs({ op: "write", args: [inside, "644", "no-replace", "-", "confined-body"], timeoutMs: 5_000 });
        assert.equal(wrote.exitCode, 0, `inside write failed: ${wrote.stderr.toString("utf8")}`);
        assert.equal(readFileSync(inside, "utf8"), "confined-body");

        const escapedTarget = join(outsideDir, "escape.txt");
        const escaped = await agent.fs({ op: "write", args: [escapedTarget, "644", "no-replace", "-", "nope"], timeoutMs: 5_000 });
        assert.notEqual(escaped.exitCode, 0, "outside-workspace write must fail inside bwrap");
        assert.equal(existsSync(escapedTarget), false, "kernel refused write outside workspace");

        // 3. realTmp: write to /tmp is visible on the distro's real /tmp.
        const tmpWrite = await agent.fs({ op: "write", args: [tmpMarker, "644", "no-replace", "-", "tmp-ok"], timeoutMs: 5_000 });
        assert.equal(tmpWrite.exitCode, 0, `tmp write failed: ${tmpWrite.stderr.toString("utf8")}`);
        assert.equal(readFileSync(tmpMarker, "utf8"), "tmp-ok", "/tmp write lands in the real /tmp");

        // 4. Switching backend to shell on the SAME agent instance takes effect on next start.
        await agent.close();
        configureAgentBackend("shell");
        const shellOut = await agent.exec({ cwd: wsDir, argv: ["sh", "-c", "printf shell-mode-ok"], timeoutMs: 5_000 });
        assert.equal(shellOut.exitCode, 0);
        assert.equal(shellOut.stdout.toString("utf8"), "shell-mode-ok");
        assert.equal(agent.scriptPath.endsWith("wsl-agent.sh"), true, "shell mode restores shell script path");
        assert.equal(agent.signalable, true, "shell mode restores USR1 signalability");

        // 5. And switching back to auto restores native.
        await agent.close();
        configureAgentBackend("auto");
        const backNative = await agent.exec({ cwd: wsDir, argv: ["cat"], timeoutMs: 5_000, stdin: Buffer.from("z\0w") });
        assert.deepEqual([...backNative.stdout], [0x7a, 0x00, 0x77]);
        assert.equal(agent.scriptPath.startsWith(`${homeDir}/.local/lib/dsh-wsl/agent/`), true);
      } finally {
        await agent.close();
        rmSync(tmpMarker, { force: true });
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real bwrap: a native binary that fails HELLO falls back to shell in auto and fails explicitly in native", { skip: CAN_RUN_NATIVE && CAN_RUN_BWRAP ? false : "Linux x86_64 native binary and working bwrap required" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-confined-hellobad-"));
  try {
    const homeDir = join(root, "home");
    const fakeWsl = makeFakeWsl(join(root, "bin"), { homeDir });
    // Passes nativeCacheScript's trial run (exit 0 on empty stdin) but never speaks HELLO.
    const fakeNative = join(root, "not-a-resident");
    writeFileSync(fakeNative, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(fakeNative, 0o755);
    const wsDir = join(root, "ws");
    mkdirSync(wsDir);

    await withBackend("auto", { [NATIVE_AGENT_ENV]: fakeNative }, async () => {
      const agent = confinedAgent({
        distro: "ubuntu-hellobad",
        wslPath: fakeWsl,
        policy: { mode: "workspace-write", workspaceRoot: wsDir },
      });
      try {
        await assert.rejects(() => agent.exec({ cwd: wsDir, argv: ["true"], timeoutMs: 3_000 }), /handshake|agent/iu);
        assert.equal(agent.status().state, "idle", "first failed handshake leaves agent idle for bounded retry, not permanently dead");
        // Next start sees verdict.suspect and runs shell inside the same bwrap profile.
        const viaShell = await agent.exec({ cwd: wsDir, argv: ["sh", "-c", "printf fallback-ok"], timeoutMs: 5_000 });
        assert.equal(viaShell.exitCode, 0);
        assert.equal(viaShell.stdout.toString("utf8"), "fallback-ok");
        assert.equal(agent.scriptPath.endsWith("wsl-agent.sh"), true);

        // Strict native refuses instead of silently serving from shell.
        await agent.close();
        configureAgentBackend("native");
        await assert.rejects(
          () => agent.exec({ cwd: wsDir, argv: ["true"], timeoutMs: 3_000 }),
          /agentBackend: "native"/u,
        );
      } finally {
        await agent.close();
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
