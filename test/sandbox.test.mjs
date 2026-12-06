/**
 * Assertion checks for the sandbox provider's probe and its caching policy.
 *
 * The behaviour that matters here is a recovery path: a failed probe must not be
 * remembered, or installing `bubblewrap` while the app runs changes nothing until
 * the next restart — while the error tells the user to install it.
 *
 * The checks run against the peer-free core (`lib/sandbox-core.js`) with a
 * stand-in for the peer's `SandboxUnavailableError` whose contract is the one
 * consumers match — `code: "SANDBOX_UNAVAILABLE"` — so what CI exercises here
 * is the code that ships, not a copy of it. The shipped binding to the peer's
 * own class is one line in `lib/sandbox.js`, left to `npm run probe:sandbox`
 * against a real distro. The fakes are Node scripts riding the core's `.mjs`
 * seam, so the suite runs on Windows too.
 *
 *   node test/sandbox.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bwrapArgvPrefix, bwrapProfileArgs } from "../lib/bwrap.js";
import { bwrapFailure, bwrapUsable, createSandboxCore, withBwrapHint } from "../lib/sandbox-core.js";
import { configureMessagesLocale, resetMessagesLocaleForTests } from "../lib/messages.js";

/** Mirrors the peer error's documented contract; see the core module's doc. */
class SandboxUnavailableError extends Error {
  /**
   * @param {string} mode - the mode that is unavailable.
   * @param {string} [detail] - the operator-facing reason.
   */
  constructor(mode, detail) {
    super(`sandbox mode "${mode}" is unavailable: ${detail}`);
    this.name = "SandboxUnavailableError";
    this.code = "SANDBOX_UNAVAILABLE";
  }
}

const WslSandbox = createSandboxCore({ SandboxUnavailableError });

const dir = await mkdtemp(join(tmpdir(), "dsh-wsl-sandbox-"));
const marker = join(dir, "usable");
/**
 * A fake `wsl.exe` that reports a working `bwrap` only once the marker exists.
 * A Node script rather than a shell one: Windows resolves the real
 * `System32\wsl.exe` before PATH, so the core's `.mjs` seam is what lets this
 * suite run there too.
 * @param {string} name - the fake's file name under the scratch dir.
 * @param {string} [markerPath] - the marker the fake answers on; defaults to the shared one.
 * @returns {Promise<string>} the fake's path.
 */
const fakeWsl = async (name, markerPath = marker) => {
  const path = join(dir, name);
  // The marker stands for bwrap's presence; the writable-roots check is a
  // different fact (the workspace directory), so it answers independently.
  await writeFile(path, `import { existsSync } from "node:fs";\nprocess.exitCode = process.argv.includes("wsl-writable-roots") || existsSync(${JSON.stringify(markerPath)}) ? 0 : 1;\n`);
  return path;
};
/** @type {{mode: "workspace-write", workspaceRoot: string}} */
const policy = { mode: "workspace-write", workspaceRoot: "/tmp" };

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

const flipping = new WslSandbox({ wslPath: await fakeWsl("wsl-flipping.mjs") });

await check("a failed probe fails closed", async () => {
  assert.equal(await flipping.usable("ubuntu"), false);
  await assert.rejects(
    () => flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu" }),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_UNAVAILABLE",
    "an unusable backend must refuse to run unconfined",
  );
});

await check("a failure is not cached: the remedy works without a restart", async () => {
  await writeFile(marker, "");
  assert.equal(await flipping.usable("ubuntu"), true, "installing bubblewrap must be believed");
});

await check("a success is cached for the process lifetime", async () => {
  await rm(marker, { force: true });
  assert.equal(await flipping.usable("ubuntu"), true, "a positive verdict is stable");
});

await check("a usable backend wraps the distro argv", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu" });
  assert.equal(confined.argv[0], "bwrap");
  assert.ok(confined.argv.includes("--ro-bind"), "reads the whole distro read-only");
  assert.ok(confined.argv.includes("--bind"), "grants the workspace under workspace-write");
  assert.equal(confined.enforcement, "partial");
  assert.deepEqual(confined.denialSignatures, ["read-only file system"]);
});

await check("socket masks shadow the configured paths", async () => {
  const masks = ["/run/user/1000/bus", "/run/dbus/system_bus_socket"];
  const confined = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu", socketMasks: masks });
  for (const socket of masks) {
    const index = confined.argv.indexOf(socket);
    assert.ok(index > 0, `${socket} is in the profile`);
    assert.deepEqual(confined.argv.slice(index - 2, index + 1), ["--ro-bind", "/dev/null", socket]);
  }
});

await check("maskInterop shadows the WSL interop transport", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu", maskInterop: true });
  const index = confined.argv.indexOf("/run/WSL");
  assert.ok(index > 0, "the interop transport is in the profile");
  assert.deepEqual(confined.argv.slice(index - 1, index + 1), ["--tmpfs", "/run/WSL"]);
});

await check("deny masks shadow directories read-only and files with /dev/null", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, {
    distro: "ubuntu",
    denyMasks: { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] },
  });
  const dir = confined.argv.indexOf("/home/u/.ssh");
  assert.ok(dir > 0, "the denied directory is in the profile");
  assert.deepEqual(confined.argv.slice(dir - 1, dir + 2), ["--tmpfs", "/home/u/.ssh", "--remount-ro"]);
  const file = confined.argv.indexOf("/home/u/.git-credentials");
  assert.deepEqual(confined.argv.slice(file - 2, file + 1), ["--ro-bind", "/dev/null", "/home/u/.git-credentials"]);
});

await check("deny masks land after the writable binds they must survive", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, {
    distro: "ubuntu",
    writableRoots: ["/home/u"],
    denyMasks: { dirs: ["/home/u/.ssh"], files: [] },
  });
  const grant = confined.argv.indexOf("/home/u");
  assert.ok(grant > 0, "the ancestor grant is bound");
  assert.ok(confined.argv.indexOf("/home/u/.ssh") > grant, "a grant covering the denied path must not re-expose it");
});

await check("empty deny masks add no arguments", async () => {
  const plain = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu" });
  const empty = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu", denyMasks: { dirs: [], files: [] } });
  assert.deepEqual(empty.argv, plain.argv);
});

await check("socket masks land after the writable binds they must survive", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, {
    distro: "ubuntu",
    writableRoots: ["/run"],
    socketMasks: ["/run/dbus/system_bus_socket"],
  });
  const grant = confined.argv.indexOf("/run");
  const mask = confined.argv.indexOf("/run/dbus/system_bus_socket");
  assert.ok(grant > 0, "the ancestor grant is bound");
  assert.ok(mask > grant, "a grant covering the socket's ancestor must not re-expose the masked socket");
});

await check("workspace-write mounts a writable /dev/shm", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu" });
  const index = confined.argv.indexOf("/dev/shm");
  assert.ok(index > 0, "the temp area the write fence grants must exist writable in the profile");
  assert.deepEqual(confined.argv.slice(index - 1, index + 1), ["--tmpfs", "/dev/shm"]);
});

await check("a symlinked workspace is refused before binding", async () => {
  const wslPath = join(dir, "wsl-symlink-root.mjs");
  await writeFile(wslPath, [
    'const argv = process.argv.slice(2).join(" ");',
    'if (argv.includes("wsl-writable-roots")) { console.log("0|symlink -> /real"); process.exit(5); }',
    "process.exit(0);",
    "",
  ].join("\n"));
  const sandbox = new WslSandbox({ wslPath });
  await assert.rejects(
    () => sandbox.confine(["sh", "-c", "true"], { mode: "workspace-write", workspaceRoot: "/home/u/link" }, { distro: "ubuntu" }),
    /physical directory path/,
    "a workspace that is a symlink would bind its target read-write",
  );
});

await check("read-only mode grants no workspace bind", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], { ...policy, mode: "read-only" }, { distro: "ubuntu" });
  assert.ok(!confined.argv.includes("--bind"), "read-only must not bind a writable root");
  assert.ok(!confined.argv.includes("--tmpfs"), "read-only must not mount a writable /tmp");
});

/**
 * A fake `wsl.exe` whose answers depend on what it was asked: the bwrap probe
 * gets a scripted failure, the package-family probe gets a scripted manager.
 * Mirrors the two calls `composeBwrapFailure` makes on a failed probe.
 * @param {string} name - the fake's file name under the scratch dir.
 * @param {string} probeOutput - what the bwrap probe prints before exiting 1.
 * @param {string} familyManager - the package manager the family probe reports, empty for none.
 * @returns {Promise<string>} the fake's path.
 */
const shapedFake = async (name, probeOutput, familyManager) => {
  const path = join(dir, name);
  await writeFile(
    path,
    [
      "const argv = process.argv.slice(2).join(\" \");",
      `if (argv.includes(\"command\")${familyManager ? "" : " && false"}) { console.log(${JSON.stringify(familyManager ? `/usr/bin/${familyManager}` : "")}); process.exit(0); }`,
      `console.log(${JSON.stringify(probeOutput)});`,
      "process.exit(1);",
      "",
    ].join("\n"),
  );
  return path;
};

await check("a missing bwrap names the detected family's install command", async () => {
  const wslPath = await shapedFake(
    "wsl-missing-dnf.mjs",
    "wsl.exe failed: <3>WSL (1) ERROR: CreateProcessCommon: execv bwrap failed: No such file or directory",
    "dnf",
  );
  assert.equal(await bwrapUsable({ wslPath, distro: "fedora" }), false);
  const remedy = bwrapFailure(wslPath, "fedora") ?? "";
  assert.match(remedy, /scripts\/bootstrap\.sh fedora --install/, "the bootstrap path stays the first-choice remedy");
  assert.match(remedy, /dnf install -y bubblewrap/, "the direct command follows the distro's family");
  assert.doesNotMatch(remedy, /apt-get/, "an apt line on a dnf distro is the bug this fixes");
});

await check("an apt distro gets the index refresh, quoted for a Windows shell", async () => {
  const wslPath = await shapedFake(
    "wsl-missing-apt.mjs",
    "wsl.exe failed: <3>WSL (1) ERROR: CreateProcessCommon: execv bwrap failed: No such file or directory",
    "apt-get",
  );
  await bwrapUsable({ wslPath, distro: "ubuntu" });
  assert.match(
    bwrapFailure(wslPath, "ubuntu") ?? "",
    /wsl\.exe -d ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap"$/,
    "a fresh Debian or Ubuntu has no package index, and the quotes keep the operator out of the host shell",
  );
});

await check("a present-but-broken bwrap is not told to reinstall", async () => {
  const wslPath = await shapedFake("wsl-broken.mjs", "wsl.exe failed: bwrap: setting up uid map: Operation not permitted", "");
  assert.equal(await bwrapUsable({ wslPath, distro: "arch" }), false);
  const remedy = bwrapFailure(wslPath, "arch") ?? "";
  assert.match(remedy, /bwrap is installed inside distro "arch" but failed the usability probe/, "the broken cause is named");
  assert.match(remedy, /Operation not permitted/, "the probe's own output is quoted");
  assert.match(remedy, /reinstalling will not help/, "the misleading remedy is explicitly retired");
  assert.doesNotMatch(remedy, /bootstrap\.sh/, "an install command for a present binary is wrong");
});

await check("an unclassified failure quotes the output beside the install remedy", async () => {
  const wslPath = await shapedFake("wsl-silent.mjs", "", "");
  assert.equal(await bwrapUsable({ wslPath, distro: "suse" }), false);
  const remedy = bwrapFailure(wslPath, "suse") ?? "";
  assert.match(remedy, /scripts\/bootstrap\.sh suse --install/, "unclassified falls back to the install remedy");
  assert.match(remedy, /"bubblewrap" package with the distro's package manager/, "no family means no fabricated direct command");
});

await check("the run-time hint rides only details that name bwrap", () => {
  const bwrapDetail = withBwrapHint("bwrap: setting up uid map: Operation not permitted", "ubuntu");
  assert.match(bwrapDetail, /— bwrap failed at run time inside distro "ubuntu"/, "the bwrap detail gains the remedy");
  assert.match(bwrapDetail, /bootstrap\.sh ubuntu --install/, "the remedy names the bootstrap path");
  const foreign = withBwrapHint("setsid: failed to execute rg: No such file or directory", "ubuntu");
  assert.equal(foreign, "setsid: failed to execute rg: No such file or directory", "a foreign detail passes through untouched");
});

await check("the other package families get their own direct commands", async () => {
  const pacmanWsl = await shapedFake("wsl-missing-pacman.mjs", "wsl.exe failed: execv bwrap failed: No such file or directory", "pacman");
  await bwrapUsable({ wslPath: pacmanWsl, distro: "arch" });
  assert.match(bwrapFailure(pacmanWsl, "arch") ?? "", /pacman -S --noconfirm --needed bubblewrap/, "pacman's spelling, without the partial-upgrade index refresh");
  const zypperWsl = await shapedFake("wsl-missing-zypper.mjs", "wsl.exe failed: execv bwrap failed: No such file or directory", "zypper");
  await bwrapUsable({ wslPath: zypperWsl, distro: "sles" });
  assert.match(bwrapFailure(zypperWsl, "sles") ?? "", /zypper --non-interactive install bubblewrap/, "zypper's spelling");
});

await check("the family remedy keeps the direct command verbatim in the configured language", async () => {
  // The probe composes its remedy at probe time, so the language must be
  // switched BEFORE the probe — matching a session that opens in the
  // configured language.
  configureMessagesLocale("zh");
  try {
    const wslPath = await shapedFake("wsl-missing-dnf-zh.mjs", "wsl.exe failed: execv bwrap failed: No such file or directory", "dnf");
    await bwrapUsable({ wslPath, distro: "fedora" });
    const remedy = bwrapFailure(wslPath, "fedora") ?? "";
    assert.match(remedy, /不可用/, "the wrapper sentence is the zh one");
    assert.match(remedy, /wsl\.exe -d fedora -u root -- dnf install -y bubblewrap/, "the direct command is untouched by translation");
  } finally {
    resetMessagesLocaleForTests();
  }
});

await check("the package-family probe is remembered across failed bwrap probes", async () => {
  const log = join(dir, "family-calls.log");
  const path = join(dir, "wsl-family-count.mjs");
  await writeFile(path, [
    'import { appendFileSync } from "node:fs";',
    'const argv = process.argv.slice(2).join(" ");',
    `appendFileSync(${JSON.stringify(log)}, argv + "\\n");`,
    'if (argv.includes("command")) { console.log("/usr/bin/apt-get"); process.exit(0); }',
    'console.log("wsl.exe failed: execv bwrap failed: No such file or directory");',
    "process.exit(1);",
    "",
  ].join("\n"));
  assert.equal(await bwrapUsable({ wslPath: path, distro: "family-cache" }), false);
  assert.equal(await bwrapUsable({ wslPath: path, distro: "family-cache" }), false);
  const lines = (await readFile(log, "utf8")).split("\n").filter(Boolean);
  assert.equal(lines.filter((line) => line.includes("command")).length, 1, "the family probe runs once");
  assert.equal(lines.filter((line) => !line.includes("command")).length, 2, "the bwrap probe still re-runs so a fix is believed");
});

await check("a remembered failure clears on the key's next success", async () => {
  const wslPath = await shapedFake("wsl-clearing.mjs", "wsl.exe failed: execv bwrap failed: No such file or directory", "apt-get");
  const distro = "clears";
  assert.equal(await bwrapUsable({ wslPath, distro }), false);
  assert.notEqual(bwrapFailure(wslPath, distro), undefined, "the failure is readable right after the failed probe");
  const marker2 = join(dir, "clears-ok");
  await fakeWsl("wsl-clearing.mjs", marker2);
  await writeFile(marker2, "");
  assert.equal(await bwrapUsable({ wslPath, distro }), true, "the fix is believed without a restart");
  assert.equal(bwrapFailure(wslPath, distro), undefined, "a stale remedy must not outlive its failure");
});

await check("unshareNet adds --unshare-net only when requested, and readonlySubpaths bind only under workspace-write", async () => {
  const defaultArgs = bwrapProfileArgs({ mode: "workspace-write", workspaceRoot: "/ws" });
  assert.equal(defaultArgs.includes("--unshare-net"), false, "default leaves networking shared");
  const netNone = bwrapProfileArgs({ mode: "workspace-write", workspaceRoot: "/ws" }, {
    unshareNet: true,
    writableRoots: ["/cache"],
    readonlySubpaths: ["/ws/.git/hooks", "/ws/.env"],
    socketMasks: ["/run/user/1000/bus"],
  });
  const devIdx = netNone.indexOf("--dev");
  assert.equal(netNone[devIdx + 2], "--unshare-net", "--unshare-net follows --dev /dev");
  const cacheIdx = netNone.indexOf("/cache");
  const hooksIdx = netNone.indexOf("/ws/.git/hooks");
  const envIdx = netNone.indexOf("/ws/.env");
  const socketIdx = netNone.indexOf("/run/user/1000/bus");
  assert.ok(cacheIdx > 0 && hooksIdx > cacheIdx && envIdx > hooksIdx && socketIdx > envIdx);
  assert.deepEqual(netNone.slice(hooksIdx - 1, hooksIdx + 2), ["--ro-bind", "/ws/.git/hooks", "/ws/.git/hooks"]);
  assert.deepEqual(netNone.slice(envIdx - 1, envIdx + 2), ["--ro-bind", "/ws/.env", "/ws/.env"]);

  const readOnly = bwrapArgvPrefix({ mode: "read-only", workspaceRoot: "/ws" }, {
    unshareNet: true,
    readonlySubpaths: ["/ws/.git/hooks"],
  });
  assert.equal(readOnly.includes("--unshare-net"), true, "unshareNet applies under read-only too");
  assert.equal(readOnly.includes("/ws/.git/hooks"), false, "readonlySubpaths is inert under read-only");

  const confined = await flipping.confine(["sh", "-c", "true"], policy, {
    distro: "ubuntu",
    unshareNet: true,
    readonlySubpaths: ["/tmp/protected"],
  });
  assert.equal(confined.argv.includes("--unshare-net"), true);
  const subIdx = confined.argv.indexOf("/tmp/protected");
  assert.ok(subIdx > 0);
  assert.deepEqual(confined.argv.slice(subIdx - 1, subIdx + 2), ["--ro-bind", "/tmp/protected", "/tmp/protected"]);
});

await rm(dir, { recursive: true, force: true });
console.log(`\n${passed} checks passed`);
