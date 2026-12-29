/**
 * The two-world `ctx.sandbox` row: a distro UNC workspace is confined by
 * `bwrap` in the distro, every other workspace by the shipped platform chain.
 *
 * The behaviour this pins is the fix for a composition-level failure: the forge
 * panel's Git status, the worktree service, the terminal controller's agent
 * launches and `ptc-runtime` resolve `ctx.sandboxPolicy` from the session and
 * call `ctx.sandbox.confine`. On a distro session that root is a
 * `\\wsl.localhost\<distro>\...` identity, and the win32 chain's windows-acl
 * rung failed the workspace grant there (`GetNamedSecurityInfoW` → Win32 1,
 * `ERROR_INVALID_FUNCTION`) — an ACL error for a filesystem that has no Windows
 * security descriptors. The row answers with the distro-side `bwrap` profile
 * instead, and the root subprocess provider (`lib/sandbox-route.js`) launches
 * it.
 *
 * The checks run against the real `lib/sandbox-provider.js` — the peer-bound
 * class — with a `.mjs` fake for `wsl.exe` (a Node script, because Windows
 * resolves the real `System32\wsl.exe` before PATH) and `internals` replacing
 * the host chain. Nothing spawns a distro.
 *
 *   node test/sandbox-provider.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { SandboxInvalidRootError, SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import { WslSandboxProvider } from "../lib/index.js";
import sandboxProviderRow from "../lib/sandbox-provider.js";
import { sandboxSpawnRewrite } from "../lib/sandbox-route.js";
import { resetAllowedDevicesCache } from "../lib/allowed-devices.js";
import { exitCodeFor, newTally, runCheck, summaryLine } from "./skip.mjs";

const dir = await mkdtemp(join(tmpdir(), "dsh-wsl-sandbox-provider-"));
/** The distro workspace every distro-side check uses. */
const UNC = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
/** Its Linux spelling. */
const LINUX = "/home/andy/proj";
/** The profile's closing separator. */
const SEPARATOR = "--";
/** The suite's totals. */
const tally = newTally();

/**
 * A fake `wsl.exe` that answers both the bwrap probe and the workspace bind's
 * physical check.
 * @param {string} name - the fake's file name under the scratch dir.
 * @returns {Promise<string>} the fake's path.
 */
const fakeWsl = async (name) => {
  const path = join(dir, name);
  await writeFile(path, "process.exitCode = 0;\n");
  return path;
};

/** The defaults the row schema would supply. */
const DEFAULTS = {
  runnerCommand: [],
  runnerFailureSignatures: [],
  probeTimeoutMs: 5_000,
  wslPath: "wsl.exe",
  writableRoots: [],
};

/**
 * Build a provider on a fresh context.
 * @param {Partial<import("../lib/sandbox-provider.js").SandboxProviderConfig>} [overrides] - config fields to replace.
 * @returns {Promise<{ ctx: Context, provider: WslSandboxProvider }>} the pair.
 */
const makeProvider = async (overrides = {}) => {
  const ctx = new Context();
  const provider = new WslSandboxProvider(ctx, { ...DEFAULTS, ...overrides });
  return { ctx, provider };
};

/** @type {Array<[string, () => Promise<void>]>} */
const checks = [];
/**
 * Defers one check; the loop at the bottom runs each through `runCheck`.
 * @param {string} name - the check's name.
 * @param {() => Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);

check("a host workspace delegates to the shipped chain", async () => {
  const { provider } = await makeProvider();
  // A sole candidate is selected without a functional probe, so this needs no
  // spawn: the Linux bwrap rung is what a host path must reach.
  provider.internals = { platform: "linux", chain: ["bwrap"], probeBwrap: () => true };
  const confined = await provider.confine(["bash", "-c", "true"], { mode: "workspace-write", workspaceRoot: "/tmp" });
  assert.equal(confined.argv[0], "bwrap", "the host root keeps the platform chain's runner");
  assert.equal(confined.enforcement, "full", "the Linux bwrap rung reports full enforcement");
});

check("describe reports no single backend across the two worlds", async () => {
  const { provider } = await makeProvider();
  assert.equal(
    await provider.describe(),
    undefined,
    "a policy-less description cannot choose between the host chain and distro bwrap",
  );
  const reason = new Error("cancelled");
  await assert.rejects(() => provider.describe(AbortSignal.abort(reason)), (error) => error === reason);
});

check("a distro workspace is confined inside the distro, with the git program normalized", async () => {
  const wslPath = await fakeWsl("wsl-ok.mjs");
  const { provider } = await makeProvider({ wslPath });
  // The forge panel resolves host git; the distro spelling is `git`.
  const confined = await provider.confine(["C:\\Program Files\\Git\\cmd\\git.exe", "rev-parse", "--show-toplevel"], {
    mode: "workspace-write",
    workspaceRoot: UNC,
  });
  assert.equal(confined.argv[0], "bwrap", "the distro root gets bwrap, not the windows-acl runner");
  assert.equal(confined.enforcement, "partial", "WSL interop keeps the honest partial boundary");
  assert.deepEqual(confined.denialSignatures, ["read-only file system"], "bwrap's denial dialect is carried through");
  assert.equal(confined.runnerFailureRules[0]?.fatalSignatures?.[0], "bwrap: ", "bwrap's runner-failure signature is carried through");
  const separator = confined.argv.lastIndexOf(SEPARATOR);
  assert.equal(confined.argv[separator + 1], "git", "the caller's program is replaced by the distro's git");
  assert.deepEqual(confined.argv.slice(separator + 2), ["rev-parse", "--show-toplevel"], "the caller's arguments are preserved");
  assert.ok(confined.argv.includes(LINUX), "the profile binds the workspace's Linux spelling");
});

check("an absolute Linux program passes through unchanged", async () => {
  const wslPath = await fakeWsl("wsl-posix.mjs");
  const { provider } = await makeProvider({ wslPath });
  const confined = await provider.confine(["/usr/bin/python3", "script.py"], { mode: "read-only", workspaceRoot: UNC });
  const separator = confined.argv.lastIndexOf(SEPARATOR);
  assert.equal(confined.argv[separator + 1], "/usr/bin/python3", "a distro program is not rewritten");
  assert.equal(confined.enforcement, "partial");
});

check("a host-only program is refused with the real limitation", async () => {
  const wslPath = await fakeWsl("wsl-hostprog.mjs");
  const { provider } = await makeProvider({ wslPath });
  await assert.rejects(
    () => provider.confine(["powershell.exe", "-NoLogo"], { mode: "workspace-write", workspaceRoot: UNC }),
    (error) => {
      assert.ok(error instanceof SandboxUnavailableError, "the peer's error class is thrown");
      assert.equal(error.code, "SANDBOX_UNAVAILABLE", "callers can route on the documented code");
      const message = String(error.message);
      assert.match(message, /powershell\.exe/, "the message names the program");
      assert.match(message, /ubuntu/, "the message names the distro");
      assert.match(message, /danger-full-access/, "the message names the way out");
      assert.doesNotMatch(message, /GetNamedSecurityInfoW/, "the Win32 internals the user saw are gone");
      return true;
    },
  );
});

check("a distro without a usable bwrap fails closed", async () => {
  const wslPath = join(dir, "wsl-broken.mjs");
  await writeFile(wslPath, "process.exitCode = 1;\n");
  const { provider } = await makeProvider({ wslPath });
  await assert.rejects(
    () => provider.confine(["/usr/bin/git", "status"], { mode: "workspace-write", workspaceRoot: UNC }),
    (error) => error instanceof SandboxUnavailableError && error.code === "SANDBOX_UNAVAILABLE",
    "a requested confinement never degrades into an unconfined run",
  );
});

check("the row mounts this provider under the sandbox name", async () => {
  const ctx = new Context();
  new sandboxProviderRow(ctx, { ...DEFAULTS });
  assert.equal(ctx.get("sandbox") instanceof WslSandboxProvider, true, "the row registers the two-world provider");
  await ctx.fiber.dispose();
});

check("sandbox-wsl enforces interopVisibility, socketIsolation, and denyReads and pairs with sandboxSpawnRewrite", async () => {
  const wslPath = join(dir, "wsl-security.mjs");
  await writeFile(wslPath, [
    "const args = process.argv.slice(2);",
    "const script = args[args.indexOf('-c') + 1] ?? '';",
    "if (args.includes('wsl-deny-reads')) {",
    "  process.stdout.write('d /home/andy/.ssh\\nf /home/andy/.npmrc\\n');",
    "} else if (script.includes('XDG_RUNTIME_DIR')) {",
    "  process.stdout.write('R /run/user/1000\\nU /run/user/1000/bus\\nS /run/dbus/system_bus_socket\\nI /run/WSL\\n');",
    "}",
  ].join("\n"));
  const { provider } = await makeProvider({
    wslPath,
    socketIsolation: "strict",
    interopVisibility: "masked",
    denyReads: ["~/.ssh", "~/.npmrc"],
  });
  const confined = await provider.confine(["/usr/bin/git", "status"], {
    mode: "workspace-write",
    workspaceRoot: UNC,
  });
  assert.ok(confined.argv.includes("/mnt"), "interopVisibility masked shadows /mnt");
  assert.ok(confined.argv.includes("/run/WSL"), "strict socket isolation shadows /run/WSL");
  assert.ok(confined.argv.includes("/run/user/1000/bus"), "strict socket isolation masks user bus socket");
  assert.ok(confined.argv.includes("/run/dbus/system_bus_socket"), "strict socket isolation masks system bus");
  assert.ok(confined.argv.includes("/home/andy/.ssh"), "denyReads masks hidden dir");
  assert.ok(confined.argv.includes("/home/andy/.npmrc"), "denyReads masks hidden file");

  const routed = sandboxSpawnRewrite({
    argv: confined.argv,
    cwd: UNC,
    wslPath,
    env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index" },
  });
  assert.ok(routed);
  const scratchIdx = routed.argv.indexOf("/mnt/c/Users/you/Temp/idx");
  assert.ok(scratchIdx > 0, "scratch bind added");
  for (const maskPath of ["/mnt", "/run/WSL", "/run/user/1000/bus", "/run/dbus/system_bus_socket", "/home/andy/.ssh", "/home/andy/.npmrc"]) {
    assert.ok(routed.argv.indexOf(maskPath) > scratchIdx, `${maskPath} must sit after scratch bind`);
  }

  // Conflicting denyReads covering workspace fails closed with SandboxInvalidRootError.
  const conflicting = await makeProvider({
    wslPath: join(dir, "wsl-conflict.mjs"),
    denyReads: ["/home/andy/proj"],
  });
  await writeFile(join(dir, "wsl-conflict.mjs"), [
    "const args = process.argv.slice(2);",
    "if (args.includes('wsl-deny-reads')) process.stdout.write('d /home/andy/proj\\n');",
  ].join("\n"));
  await assert.rejects(
    () => conflicting.provider.confine(["git", "status"], { mode: "workspace-write", workspaceRoot: UNC }),
    (error) => error instanceof SandboxInvalidRootError,
  );
});

check("Layer B placeholder confines bare wsl.exe shell launch while refusing host binaries and wsl --exec", async () => {
  const { isWslTerminalShellLaunch } = await import("../lib/sandbox-provider.js");
  assert.equal(isWslTerminalShellLaunch([]), false, "an empty argv names no program");
  assert.equal(isWslTerminalShellLaunch([""]), false, "an empty program name is not wsl.exe");
  assert.equal(isWslTerminalShellLaunch(["wsl.exe"]), true);
  assert.equal(isWslTerminalShellLaunch(["C:\\Windows\\System32\\wsl.exe", "-i"]), true);
  assert.equal(isWslTerminalShellLaunch(["powershell.exe", "-NoLogo"]), false);
  assert.equal(isWslTerminalShellLaunch(["wsl.exe", "--exec", "id"]), false);

  const store = join(dir, "remote-workspaces");
  const placeholder = join(store, "0123456789abcdef", "proj");
  const { mkdir, writeFile: writeFileAsync } = await import("node:fs/promises");
  await mkdir(placeholder, { recursive: true });
  await writeFileAsync(
    join(store, "0123456789abcdef.json"),
    JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/andy/proj", directory: "proj" }),
  );
  const wslPath = await fakeWsl("wsl-term.mjs");
  const { provider } = await makeProvider({ wslPath, remoteWorkspaceStore: store });
  const confined = await provider.confine(["wsl.exe"], { mode: "workspace-write", workspaceRoot: placeholder });
  assert.equal(confined.argv[0], "bwrap");
  assert.equal(confined.enforcement, "partial");
  assert.ok(confined.argv.includes("/home/andy/proj"), "placeholder maps to its Linux workspace root inside bwrap");
  const sep = confined.argv.lastIndexOf(SEPARATOR);
  assert.equal(confined.argv[sep + 1], "/bin/sh");
  assert.equal(confined.argv[sep + 2], "-c");

  const uncConfined = await provider.confine(["wsl.exe", "-i"], { mode: "workspace-write", workspaceRoot: UNC });
  assert.equal(uncConfined.argv[0], "bwrap");
  assert.equal(uncConfined.argv[uncConfined.argv.lastIndexOf(SEPARATOR) + 1], "/bin/sh");

  await assert.rejects(
    () => provider.confine(["powershell.exe", "-NoLogo"], { mode: "workspace-write", workspaceRoot: placeholder }),
    (error) => error instanceof SandboxUnavailableError && error.code === "SANDBOX_UNAVAILABLE",
  );
  await assert.rejects(
    () => provider.confine(["wsl.exe", "--exec", "id"], { mode: "workspace-write", workspaceRoot: placeholder }),
    (error) => error instanceof SandboxUnavailableError && error.code === "SANDBOX_UNAVAILABLE",
  );
});

check("sandbox-wsl passes through verified /dev/kvm and skips missing nodes with a warning", async () => {
  resetAllowedDevicesCache();
  const wslPath = join(dir, "wsl-kvm.mjs");
  await writeFile(wslPath, [
    "const args = process.argv.slice(2);",
    "if (args.includes('wsl-allow-devices')) {",
    "  process.stdout.write('/dev/kvm|character-device\\n');",
    "}",
  ].join("\n"));
  const { provider } = await makeProvider({ wslPath, allowDevices: ["kvm"] });
  for (const mode of /** @type {const} */ (["workspace-write", "read-only"])) {
    const confined = await provider.confine(["/usr/bin/true"], { mode, workspaceRoot: UNC });
    const at = confined.argv.indexOf("--dev-bind");
    assert.ok(at > 0, `${mode} includes --dev-bind`);
    assert.deepEqual(confined.argv.slice(at, at + 3), ["--dev-bind", "/dev/kvm", "/dev/kvm"]);
    assert.equal(at, confined.argv.indexOf("/dev") + 1, "device bind follows --dev /dev");
    if (mode === "read-only") {
      const routed = sandboxSpawnRewrite({
        argv: confined.argv,
        cwd: UNC,
        wslPath,
        env: { GIT_INDEX_FILE: "C:\\Users\\you\\Temp\\idx\\index" },
      });
      assert.ok(routed);
      assert.deepEqual(routed.binds, [], "read-only with /dev/kvm grants no scratch bind");
    }
  }

  resetAllowedDevicesCache();
  const missingWsl = join(dir, "wsl-kvm-missing.mjs");
  await writeFile(missingWsl, [
    "const args = process.argv.slice(2);",
    "if (args.includes('wsl-allow-devices')) {",
    "  process.stdout.write('/dev/kvm|missing\\n');",
    "}",
  ].join("\n"));
  /** @type {string[]} */
  const warnings = [];
  const ctx = new Context();
  ctx.logger = /** @type {typeof ctx.logger} */ (/** @type {unknown} */ ({ warn: (/** @type {string} */ msg) => warnings.push(msg), debug: () => {} }));
  const missingProvider = new WslSandboxProvider(ctx, { ...DEFAULTS, wslPath: missingWsl, allowDevices: ["kvm"] });
  const confined = await missingProvider.confine(["/usr/bin/true"], { mode: "workspace-write", workspaceRoot: UNC });
  assert.equal(confined.argv.includes("--dev-bind"), false, "missing /dev/kvm is omitted");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? "", /allowDevices entry "kvm" skipped: \/dev\/kvm is missing/u);
  resetAllowedDevicesCache();
});

try {
  for (const [name, fn] of checks) await runCheck(name, fn, tally);
  console.log(`\n${summaryLine(tally, "sandbox provider")}`);
  if (tally.skipped > 0) {
    for (const { name, reason } of tally.skipReasons) console.log(`SKIP  ${name}: ${reason}`);
  }
  process.exitCode = exitCodeFor(tally, checks.length);
} finally {
  await rm(dir, { recursive: true, force: true });
}
