/**
 * The shared fixture behind the doctor's CLI tests: the fake `wsl.exe`,
 * `cmd.exe` and `git.exe`, the scratch home and state directory they answer
 * from, and the `doctor()` runner that puts them first on PATH.
 *
 * This lives in its own module so a CLI test file can import the fixture
 * without inheriting every case, and therefore run in its own
 * `node --test` worker beside the others instead of behind them.
 *
 * The fixture is a module singleton: every importer in one process shares the
 * same scratch tree, and {@link disposeDoctorFixture} removes it. That is the
 * right granularity because `node --test` runs each test FILE in its own
 * process — two files never share this module instance, so their state
 * markers stay apart. A single file that needs two isolated scratch trees at
 * once is not a shape this module supports; give the case its own
 * `FAKE_STATE_DIR` under the scratch root instead of adding a factory here.
 *
 * `ROOT` is resolved here rather than imported: the fixture is the only
 * place that needs it, and importing it from a test file would couple the
 * fixture to that file's own path arithmetic.
 *
 * @module test/doctor-fixture
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The package root, resolved from this module's own location. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** The declared peer set size: the doctor counts its findings against it. */
export const PEER_COUNT = Object.keys(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).peerDependencies).length;
/** The digest the agent script self-reports; the fake HELLO carries it. */
export const AGENT_DIGEST = createHash("sha256").update(readFileSync(join(ROOT, "agent", "wsl-agent.sh"))).digest("hex");
/** The content-addressed cache entry the fake native binary lives under. */
export const CACHE_DIGEST = "a".repeat(64);


export const scratch = mkdtempSync(join(tmpdir(), "dsh-doctor-"));
export const bin = join(scratch, "bin");
export const home = join(scratch, "dsh-home");
export const stateDir = join(scratch, "state");
mkdirSync(bin);
mkdirSync(home);
mkdirSync(stateDir);

/**
 * The fake `wsl.exe` as a Node script, handed to the doctor with `--wsl`. A
 * script rather than a shell one because Windows resolves the real
 * `System32\wsl.exe` before PATH — the cross-platform fake rides the
 * doctor's `.mjs` seam. The canned answers read the same FAKE_* knobs the
 * single-probe branches used to, so the fault injections carry over; the
 * composed probe batches (the `DSHBATCH` markers) answer with whole blocks
 * built from those knobs.
 */
const FAKE_WSL = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The whole fake is one function, so a branch can return out of a hanging or
// answering shape without falling into a later one.
const main = () => {
const argv = process.argv.slice(2);
const all = argv.join(" ");
const env = process.env;
const state = env.FAKE_STATE_DIR ?? "/nonexistent";
const out = (text) => process.stdout.write(text);
const err = (text) => process.stderr.write(text);
if (all.includes("$(id -u)") && all.includes("$(id -un)")) {
  out("0\\nroot\\n");
  process.exit(0);
}
// The distro's HOME is a POSIX path even when the host's is not: the fake
// answers what a Linux distro answers, so a Windows runner's C:\Users\...
// never leaks into identity or cache paths.
const rawHome = env.HOME ?? env.USERPROFILE ?? "";
const home = /^[A-Za-z]:/.test(rawHome) ? "/home/tester" : rawHome;
const FLAKE = "connection attempt failed because the connected party did not properly respond Wsl/Service/WSAETIMEDOUT\\n";

if (all === "-l -q" || all === "--list -q") {
  out((env.FAKE_DISTROS ?? "ubuntu").split(" ").join("\\n") + "\\n");
  process.exit(0);
}
if (all === "-l -v") {
  out("  NAME            STATE           VERSION\\n");
  out("  ubuntu*         Running         " + (env.FAKE_WSL1 === "yes" ? "1" : "2") + "\\n");
  if ((env.FAKE_DISTROS ?? "ubuntu").includes("debian")) out("  debian          Stopped         2\\n");
  if ((env.FAKE_DISTROS ?? "").includes("docker-desktop-data")) out("  docker-desktop-data Stopped     2\\n");
  if ((env.FAKE_DISTROS ?? "").split(" ").includes("docker-desktop")) out("  docker-desktop  Stopped         2\\n");
  process.exit(0);
}
if (all === "--list --running") { out("hdr\\nubuntu\\n"); process.exit(0); }
if (all === "--version") { out("WSL version: 2.0.0\\nKernel version: 6.6.87.2\\n"); process.exit(0); }
if (all.includes("-d ubuntu") && env.FAKE_STOPPED === "yes") { err("WSL_E_DISTRO_NOT_FOUND\\n"); process.exit(1); }
if (all.includes("-d debian") && env.FAKE_STOP_DEBIAN === "yes") { err("WSL_E_DISTRO_NOT_FOUND\\n"); process.exit(1); }

// A package install as root: the args are recorded, and FAKE_INSTALL_FAIL
// turns the first attempts into the fresh-Debian refusal.
if (all.includes("-u root")) {
  writeFileSync(join(state, "install-args"), all + "\\n");
  if (env.FAKE_INSTALL_FAIL === "yes") {
    const runs = Number((existsSync(join(state, "install-runs")) ? readFileSync(join(state, "install-runs"), "utf8") : "0").trim()) || 0;
    writeFileSync(join(state, "install-runs"), String(runs + 1));
    err("Reading package lists... 0%\\n");
    err("E: Unable to locate package bubblewrap\\n");
    process.exit(100);
  }
  writeFileSync(join(state, "installed-bwrap"), "");
  process.exit(0);
}

// The frame protocol one fake resident answers, shared by the smoke legs and
// the handshake: ACK before RES, SHUTDOWN exits, PING pongs.
const serveFrames = () => {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\\n")) !== -1) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (frame === "SHUTDOWN") process.exit(0);
      if (frame === "PING") { out("PONG\\n"); continue; }
      if (/^(EXEC|FS|FSB)\\|/.test(frame)) {
        const id = frame.split("|")[1] ?? "";
        out("ACK|" + id + "\\n");
        const payload = frame.startsWith("FSB|")
          ? Buffer.from("OK 1|eA==\\nOK 2|eA==\\n").toString("base64")
          : Buffer.from("x86_64").toString("base64");
        out("RES|" + id + "|0|" + payload + "||0|0\\n");
      }
    }
  });
};

// The fence smoke runs bwrap directly: the inside write answers, the /etc
// write is refused.
if (all.includes("--exec bwrap")) {
  if (all.includes("dsh-doctor-smoke-refuse")) process.exit(1);
  if (all.includes("inside")) out("ok");
  process.exit(0);
}

// One smoke session against a fake NATIVE binary (the cache entry).
if (all.includes("--exec /")) {
  out("HELLO|wsl-agent|7|${CACHE_DIGEST}|5150|conc,batch\\n");
  if (env.FAKE_NATIVE === "bad") process.exit(0);
  serveFrames();
  setInterval(() => {}, 60_000); // stay up for SHUTDOWN
} else if (all.includes("--exec sh /")) {
  try { appendFileSync(join(state, "handshake-spawns"), "x\\n"); } catch { } // a missing state dir must not kill the fake
  const mode = env.FAKE_HANDSHAKE ?? "ok";
  if (mode === "flake-once" && !existsSync(join(state, "handshake-flaked"))) {
    writeFileSync(join(state, "handshake-flaked"), "");
    err(FLAKE);
    process.exit(1);
  }
  if (mode === "flake-always") { err(FLAKE); process.exit(1); }
  if (mode === "garbage") { out("not a hello\\n"); process.exit(0); }
  if (mode === "fail" && !existsSync(join(state, "cache-purged"))) process.exit(0);
  if (mode === "hanging") {
    setInterval(() => {}, 60_000); // stays up, prints NO HELLO: the deadline decides
  } else {
    out("HELLO|wsl-agent|7|" + (env.FAKE_AGENT_DIGEST === "bad" ? "deadbeef" : "${AGENT_DIGEST}") + "|4242|batch\\n");
    if (env.FAKE_RESIDENT_DIES === "yes") process.exit(0);
    const busyboxFsb = () => {
      const inner = Buffer.from("find: unrecognized: -printf\\nBusyBox v1.37.0").toString("base64");
      return Buffer.from("BAD 1|io|" + inner).toString("base64");
    };
    let buffer = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\\n")) !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (frame === "SHUTDOWN") process.exit(0);
        if (frame === "PING") { out("PONG\\n"); continue; }
        if (/^(EXEC|FS|FSB)\\|/.test(frame)) {
          const id = frame.split("|")[1] ?? "";
          out("ACK|" + id + "\\n");
          const payload = frame.startsWith("FSB|")
            ? (env.FAKE_FSB === "busybox" ? busyboxFsb() : Buffer.from("OK 1|eA==\\nOK 2|eA==\\n").toString("base64"))
            : Buffer.from("x86_64").toString("base64");
          out("RES|" + id + "|0|" + payload + "||0|0\\n");
        }
      }
    });
    setInterval(() => {}, 60_000); // stay up for SHUTDOWN
  }
}

// Every in-distro read that is not a resident session rides 'sh -c'.
else if (all.includes("--exec sh -c")) {
  // One line per spawn (batch scripts flattened), so a test can count and
  // inspect invocations. A missing state dir must not kill the fake: the
  // counter is diagnostics, the canned answer below is the contract.
  try { appendFileSync(join(state, "sh-c-spawns"), all.split("\\n").join("|") + "\\n"); } catch { };

  // The composed pure-read batch, answered from the same knobs.
  if (all.includes("DSHBATCH=ok")) {
    if (env.FAKE_FLAKE === "always") { err(FLAKE); process.exit(1); }
    if (env.FAKE_FLAKE === "once" && !existsSync(join(state, "flake-once"))) {
      writeFileSync(join(state, "flake-once"), "");
      err(FLAKE);
      process.exit(1);
    }
    // Hang with NO output: the probe deadline must be what ends the spawn.
    if (env.FAKE_BATCH_HANG === "yes") {
      setInterval(() => {}, 60_000);
      return;
    }
    const b64 = (text) => Buffer.from(text, "utf8").toString("base64").replace(/\\n/g, "");
    out("DSHBATCH=ok\\n");
    if (env.FAKE_IDENTITY === "bad") out("SH=\\nHM=\\n");
    else out("SH=/bin/bash\\nHM=" + (env.FAKE_DISTRO_HOME ?? home) + "\\n");
    out("FAMILY=" + (env.FAKE_FAMILY ?? "apt-get") + "\\n");
    out("DF=" + "/dev/sdc 262030 151898 110132 " + (env.FAKE_DISK ?? "42") + "% /\\n");
    out("DATE=" + (env.FAKE_CLOCK ?? String(Math.floor(Date.now() / 1000))) + "\\n");
    out("CONF_B64=" + b64(env.FAKE_WSLCONF ?? "") + "\\n");
    if (existsSync(join(state, "installed-bwrap")) || env.FAKE_BWRAP !== "no") out("BWRAP=/usr/bin/bwrap\\n");
    out("BWTEST=" + (env.FAKE_BWTEST === "no" ? "no" : "ok") + "\\n");
    // The userns knobs only explain a failed BWTEST; the fake answers the
    // healthy shape unless a test injects one of the blockers.
    out("USERNS=" + (env.FAKE_USERNS ?? "63000") + "\\n");
    out("USERNS_CLONE=" + (env.FAKE_USERNS_CLONE ?? "1") + "\\n");
    out("USERNS_APPARMOR=" + (env.FAKE_USERNS_APPARMOR ?? "0") + "\\n");
    out("SOCK_B64=" + b64("R /run/user/1000\\nU /run/user/1000/bus\\nU /run/user/1000/systemd/private\\nS /run/dbus/system_bus_socket\\n") + "\\n");
    out((env.FAKE_SYSTEMD === "no" ? "PID1=none init\\n" : "PID1=systemd systemd\\n"));
    out("SYSTEMD_RUN=/usr/bin/systemd-run\\n");
    if (env.FAKE_BINFMT !== "no") out("BINFMT=yes\\n");
    out("RESOLV=" + (env.FAKE_RESOLV ?? "365") + "\\n");
    if (env.FAKE_DNS !== "no") out("DNS=1.2.3.4 deb.debian.org\\n");
    // The first-run names ride only when the probe name answered, like the batch;
    // "no" is a name that stays silent (an empty fact), as it is for FAKE_DNS.
    if (env.FAKE_DNS !== "no") out("DNS_GITHUB=" + (env.FAKE_DNS_GITHUB === "no" ? "" : env.FAKE_DNS_GITHUB ?? "20.27.177.113 github.com") + "\\n");
    if (env.FAKE_DNS !== "no") out("DNS_NODE=" + (env.FAKE_DNS_NODE === "no" ? "" : env.FAKE_DNS_NODE ?? "104.106.104.77 nodejs.org") + "\\n");
    const tools = (env.FAKE_RG === "no" ? "missing rg\\n" : "found rg /usr/bin/rg" + (env.FAKE_RG_VERSION ? "\\t" + env.FAKE_RG_VERSION : "") + "\\n")
      + (env.FAKE_GIT_TOOL === "no" ? "missing git\\n" : "found git /usr/bin/git\\n")
      + "found inotifywait /usr/bin/inotifywait\\n";
    out("TOOLS_B64=" + b64(tools) + "\\n");
    out("NODE_VER=" + (env.FAKE_NODE_VER ?? "") + "\\n");
    out("ARCH=x86_64\\n");
    let cache;
    if (env.FAKE_CACHE === "noexec" && !existsSync(join(state, "cache-purged"))) cache = "noexec " + home + "/.local/lib/dsh-wsl/agent/${CACHE_DIGEST}/dsh-wsl-agent";
    else if (env.FAKE_CACHE === "noexec") cache = "none";
    else cache = "exec " + home + "/.local/lib/dsh-wsl/agent/${CACHE_DIGEST}/dsh-wsl-agent";
    out("CACHE_B64=" + b64(cache) + "\\n");
    out("HOMEEXEC=" + (env.FAKE_HOME_PROBE ?? "ok") + "\\n");
    process.exit(0);
  }

  // The systemd-class batch.
  if (all.includes("DSHBATCHB=ok")) {
    if (env.FAKE_BATCH_HANG === "yes") {
      setInterval(() => {}, 60_000);
      return;
    }
    out("DSHBATCHB=ok\\n");
    out("USER=running\\n");
    const lingerEnabled = existsSync(join(state, "linger-enabled")) || env.FAKE_LINGER !== "no";
    out("LINGER=" + (lingerEnabled ? "Linger=yes" : "Linger=no") + "\\n");
    const scope = existsSync(join(state, "swept-scopes")) || env.FAKE_STALE !== "yes" ? "" : "dsh-wsl-ubuntu-x.scope stale";
    out("SCOPES_B64=" + Buffer.from(scope, "utf8").toString("base64").replace(/\\n/g, "") + "\\n");
    const readable = env.FAKE_SCRIPT_READABLE ?? "yes";
    if (readable === "debian") out((all.includes("-d debian") ? "AGENT_READ=no\\n" : "AGENT_READ=yes\\n"));
    else out((readable === "no" ? "AGENT_READ=no\\n" : "AGENT_READ=yes\\n"));
    process.exit(0);
  }

  // The standalone reads that survive the batches: the fix loop's rechecks,
  // the writable-roots check and the human-only surveys.
  if (all.includes("wsl-writable-roots")) {
    const shape = env.FAKE_GRANTS ?? "ok";
    if (shape === "missing") { out("0|missing\\n"); process.exit(3); }
    if (shape === "unreadable") { out("0|unreadable\\n"); process.exit(4); }
    if (shape === "symlink") { out("0|symlink -> /real/path\\n"); process.exit(5); }
    process.exit(0);
  }
  if (all.includes("wsl-deny-reads")) {
    const marker = argv.indexOf("wsl-deny-reads");
    const entries = marker >= 0 ? argv.slice(marker + 1) : [];
    const baseHome = env.FAKE_DISTRO_HOME ?? home;
    const expand = (entry) => (entry === "~" ? baseHome : entry.startsWith("~/") ? baseHome + "/" + entry.slice(2) : entry);
    const shape = env.FAKE_DENY ?? "ok";
    if (shape === "fail") { err("probe failed\\n"); process.exit(1); }
    if (shape === "short") { process.exit(0); }
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index] ?? "";
      if (index === 0 && shape === "case") out("c " + index + "\\n");
      else if (index === 0 && shape === "unverified") out("u " + index + "\\n");
      else if (index === 0 && shape === "unicode") out("n " + index + "\\n");
      else if (index === 0 && shape === "missing") out("m " + index + "\\n");
      else out("d " + expand(entry) + "\\n");
    }
    process.exit(0);
  }
  if (all.includes("command -v bwrap")) {
    if (existsSync(join(state, "installed-bwrap"))) out("/usr/bin/bwrap");
    else if (env.FAKE_BWRAP !== "no") out("/usr/bin/bwrap");
    process.exit(0);
  }
  if (all.includes("bwrap --ro-bind")) {
    if (all.includes("dsh-doctor-smoke-refuse")) process.exit(1);
    if (all.includes("inside")) out("ok");
    process.exit(0);
  }
  if (all.includes("systemctl --user stop")) { writeFileSync(join(state, "swept-scopes"), ""); process.exit(0); }
  if (all.includes("loginctl enable-linger")) { writeFileSync(join(state, "linger-enabled"), ""); process.exit(0); }
  if (all.includes("loginctl show-user")) {
    const lingerEnabled = existsSync(join(state, "linger-enabled")) || env.FAKE_LINGER !== "no";
    out((lingerEnabled ? "Linger=yes" : "Linger=no") + "\\n");
    process.exit(0);
  }
  if (all.includes('echo "$unit')) {
    if (existsSync(join(state, "swept-scopes")) && env.FAKE_RECHECK === "scopes") { err(FLAKE); process.exit(1); }
    if (!existsSync(join(state, "swept-scopes")) && env.FAKE_STALE === "yes") out("dsh-wsl-ubuntu-x.scope stale");
    process.exit(0);
  }
  if (all.includes("[ -f")) {
    const readable = env.FAKE_SCRIPT_READABLE ?? "yes";
    if (readable === "debian") out(all.includes("-d debian") ? "no" : "yes");
    else out(readable === "no" ? "no" : "yes");
    process.exit(0);
  }
  if (all.includes("dsh-agent-cache-purge")) {
    if (env.FAKE_CACHE_SYMLINK === "parent") {
      err("dsh-agent-cache-purge: refusing symlink path: " + home + "/.local/lib/dsh-wsl");
      process.exit(1);
    }
    writeFileSync(join(state, "cache-purged"), "");
    process.exit(0);
  }
  if (all.includes(".local/lib/dsh-wsl/agent")) {
    if (existsSync(join(state, "cache-purged")) && env.FAKE_RECHECK === "cache") { err(FLAKE); process.exit(1); }
    if (env.FAKE_CACHE === "noexec") {
      out(existsSync(join(state, "cache-purged")) ? "none" : "noexec " + home + "/.local/lib/dsh-wsl/agent/${CACHE_DIGEST}/dsh-wsl-agent");
    } else out("exec " + home + "/.local/lib/dsh-wsl/agent/${CACHE_DIGEST}/dsh-wsl-agent");
    process.exit(0);
  }
  if (all.includes("mktemp -d")) { out("/tmp/dsh-doctor-smoke-fixed"); process.exit(0); }
  if (all.includes("cat /proc/net/tcp")) {
    out("  sl  local_address rem_address   st tx_queue rx_queue\\n   0: 00000000:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 0 1\\n");
    process.exit(0);
  }
  if (all.includes("hostname -I")) { out("172.20.0.5 "); process.exit(0); }
  if (all.startsWith("rm -rf") || all.includes("rm -rf")) process.exit(0);
  process.exit(0);
}
// A resident session never reaches this exit: it stays up for SHUTDOWN.
if (!(all.includes("--exec /") || all.includes("--exec sh /"))) process.exit(0);
};
main();
`;
/**
 * The fake `cmd.exe` as a Node script, handed to the doctor with `--cmd` —
 * the same `.mjs` seam, so the build-number, registry-locale and .wslconfig
 * reads are faked on every platform.
 */
const FAKE_CMD = `const argv = process.argv.slice(2).join(" ");
const env = process.env;
// cmd.exe reached through WSL interop: a double quote embedded in one argv
// word arrives backslash-escaped and cmd.exe then fails the command. A path
// handed over as its own word is quoted by the spawner and reads fine.
if (process.argv.slice(2).some((word) => word.includes('"'))) { process.stderr.write("CMD.EXE was started with a UNC path as the current directory.\\r\\nThe filename, directory name, or volume label syntax is incorrect.\\r\\n"); process.exit(1); }
if (argv.includes("echo %USERPROFILE%")) { process.stdout.write("C:\\\\\\\\Users\\\\\\\\andy\\n"); process.exit(0); }
// The registry locale the human run detects; FAKE_LOCALE="" is a registry that names none.
if (argv.includes("reg query")) { if (env.FAKE_LOCALE !== "") process.stdout.write("\\r\\nHKEY_CURRENT_USER\\Control Panel\\International\\r\\n    LocaleName    REG_SZ    " + (env.FAKE_LOCALE ?? "en-US") + "\\r\\n\\r\\n"); process.exit(0); }
if (argv.includes("type")) { if (env.FAKE_CMD_TYPE === "fail") { process.stderr.write("Access is denied.\\r\\n"); process.exit(1); } process.stdout.write(env.FAKE_WSLCONFIG ?? ""); process.exit(0); }
process.stdout.write("Microsoft Windows [Version 10.0." + (env.FAKE_WINBUILD ?? "26300.9711") + "]\\n");
process.exit(0);
`;
const FAKE_GIT_EXE = `#!/bin/sh
case "$*" in
  "--version") printf 'git version 2.54.0.windows.1\n' ;;
  *"--get-all safe.directory"*) [ -f "\${FAKE_STATE_DIR:-/nonexistent}/git-whitelisted" ] && printf '//wsl.localhost/*\n'; exit 0 ;;
  *"--add safe.directory"*) : > "\${FAKE_STATE_DIR:-/nonexistent}/git-whitelisted"; exit 0 ;;
  *) exit 0 ;;
esac
`;
writeFileSync(join(bin, "fake-wsl.mjs"), FAKE_WSL);
writeFileSync(join(bin, "fake-cmd.mjs"), FAKE_CMD);
// The git fake is a POSIX sh script; Windows cannot execute it, so staging it
// there would only shadow the real git with an unspawnable file. Leave Windows
// to the real git (the git-trust checks skip accordingly).
if (process.platform !== "win32") {
  writeFileSync(join(bin, "git.exe"), FAKE_GIT_EXE);
  chmodSync(join(bin, "git.exe"), 0o755);
}

/**
 * Run the doctor with the fakes first on PATH.
 * @param {string[]} args - doctor arguments.
 * @param {Record<string, string>} [env] - extra environment.
 * @returns {{ status: number | null, stdout: string, stderr: string }} the run.
 */
export const doctor = (args, env = {}) => spawnSync(process.execPath, ["scripts/doctor.mjs", "--wsl", join(bin, "fake-wsl.mjs"), "--cmd", join(bin, "fake-cmd.mjs"), ...args], {
  cwd: ROOT,
  encoding: "utf8",
  // The retry settle is a wall-clock wait for a wedged transport; the fakes
  // answer instantly, so waiting it out measures nothing. The seam is the
  // doctor's own, and a case that cares about the delay can override it.
  env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, DSH_HOME: home, FAKE_STATE_DIR: stateDir, DSH_WSL_DOCTOR_SETTLE_MS: "0", DSH_WSL_DOCTOR_SEAM: "1", ...env },
});

/**
 * Remove the shared scratch tree. A test file calls this exactly once, in its
 * own `finally`, so a crash mid-suite still cleans up.
 *
 * @returns {void}
 */
export function disposeDoctorFixture() {
  rmSync(scratch, { recursive: true, force: true });
}
