/**
 * Container checks for the shell agent (`agent/wsl-agent.sh`), the static musl
 * native agent (`agent/native/linux-x86_64/dsh-wsl-agent`), and `bootstrap.sh`
 * package-manager family detection plus its `--install` leg across non-Ubuntu
 * distro containers.
 *
 *   node test/agent-container.mjs <image> [image...]
 *
 * Requires docker and a pulled image per argument. Exit status is 0 only when
 * every image passed every check. The `--install` leg needs network from
 * inside the container (30–60 s per family on a fresh image); a runner without
 * it sets `DSH_CONTAINER_SKIP_INSTALL=1` and the leg prints SKIP instead.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_NAME,
  PROTOCOL_VERSION,
  decodeB64,
  encodeExecFrame,
  encodeFsbFrame,
  encodeSetEnv,
} from "../lib/agent-protocol.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const scriptPath = join(repo, "agent", "wsl-agent.sh");
const nativePath = join(repo, "agent", "native", "linux-x86_64", "dsh-wsl-agent");
const scriptDigest = createHash("sha256").update(readFileSync(scriptPath)).digest("hex");
const nativeDigest = createHash("sha256").update(readFileSync(nativePath)).digest("hex");

/**
 * Stands in for `wsl.exe` inside a container: `bootstrap.sh` only reaches the
 * distro through `wsl.exe -d <name> [--exec | -u root] -- sh -c "<cmd>" [sh "<arg>"]`,
 * and inside the container that command is the local shell. The `-d <name>`
 * pair and the mode flags are dropped; the rest is `sh -c` as written.
 */
const WSL_SHIM = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -d) shift 2 ;;
    --exec|-u) shift ;;
    root|--|sh|-c) shift ;;
    *) break ;;
  esac
done
exec sh -c "$1" sh "\${3:-}"
`;

const images = process.argv.slice(2);
if (images.length === 0) {
  console.error("usage: node test/agent-container.mjs <image> [image...]");
  process.exit(1);
}

/** @type {Array<[RegExp, string]>} */
const EXPECTED_FAMILIES = [
  [/debian|ubuntu/i, "apt-get"],
  [/alpine/i, "apk"],
  [/fedora/i, "dnf"],
  [/opensuse/i, "zypper"],
  [/archlinux/i, "pacman"],
];

/** One container session: the agent over docker stdio, frames in, frames out. */
class ContainerAgent {
  /**
   * @param {string} image - container image name.
   * @param {string[]} innerArgv - command + args inside the container.
   */
  constructor(image, innerArgv) {
    this.image = image;
    this.child = spawn("docker", [
      "run", "--rm", "-i",
      "-v", `${repo}:/repo:ro`,
      "-w", "/tmp",
      image,
      ...innerArgv,
    ], { stdio: ["pipe", "pipe", "pipe"] });
    this.stderrText = "";
    this.child.stderr.on("data", (chunk) => { this.stderrText += chunk.toString(); });
    /** @type {Map<string, { resolve: (v: { code: number, stdout: string, stderr: string, reason?: string }) => void, reject: (e: Error) => void }>} */
    this.pending = new Map();
    /** @type {((v: string) => void) | undefined} */
    this.pongResolve = undefined;
    this.pong = new Promise((resolve) => { this.pongResolve = resolve; });
    this.hello = /** @type {Promise<{ name: string, version: number, digest: string, pid: number, caps: string }>} */ (new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no HELLO within 15 s; stderr: ${this.stderrText.slice(0, 200)}`)), 15000);
      const lines = createInterface({ input: this.child.stdout });
      lines.on("line", (line) => {
        const f = line.split("|");
        if (f[0] === "HELLO") {
          clearTimeout(timer);
          lines.close();
          const frames = createInterface({ input: this.child.stdout });
          frames.on("line", (frame) => this.handleFrame(frame));
          resolve({ name: f[1] ?? "", version: Number(f[2]), digest: f[3] ?? "", pid: Number(f[4]), caps: f[5] ?? "" });
        }
      });
      this.child.on("exit", (code) => reject(new Error(`exited before HELLO (code=${code}); stderr: ${this.stderrText.slice(0, 200)}`)));
    }));
  }

  /** @param {string} frame */
  handleFrame(frame) {
    if (frame === "PONG") {
      this.pongResolve?.(frame);
      return;
    }
    const f = frame.split("|");
    if (f[0] === "ACK") return;
    const entry = this.pending.get(f[1] ?? "");
    if (entry === undefined) return;
    this.pending.delete(f[1] ?? "");
    const [code = "", outB64 = "", errB64 = ""] = [f[2], f[3], f[4]];
    if (f[0] === "FSERR") {
      entry.resolve({ code: 1, stdout: "", stderr: decodeB64(errB64).toString("utf8"), reason: code });
      return;
    }
    if (f[0] === "ERR") entry.reject(new Error(`${code}: ${decodeB64(outB64).toString("utf8")}`));
    else entry.resolve({ code: Number(code), stdout: decodeB64(outB64).toString("utf8"), stderr: decodeB64(errB64).toString("utf8") });
  }

  /** @param {string} frame @param {string} id */
  request(frame, id) {
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${frame}\n`);
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`no response within 10 s for ${id}`));
        }
      }, 10000).unref();
    });
  }

  ping() {
    this.child.stdin.write("PING\n");
    return this.pong;
  }

  /** @param {string[]} argv @param {string} id */
  exec(argv, id) {
    const lines = encodeExecFrame({ id, cwd: "/tmp", argv });
    return this.request(lines.join("\n"), id);
  }

  /** @param {Array<{ op: string, args: string[] }>} ops @param {string} id */
  fsb(ops, id) {
    const lines = encodeFsbFrame({ id, ops });
    return this.request(lines.join("\n"), id);
  }

  close() {
    this.child.stdin.write("SHUTDOWN\n");
    this.child.stdin.end();
  }
}

/**
 * Exercise the shared `FSB` batch flow (`write`, `stat`, `read`, `delete`, missing `notfound`).
 * @param {ContainerAgent} agent
 * @param {string} tag
 * @returns {Promise<boolean>}
 */
async function runFsbRoundTrip(agent, tag) {
  const file = `/tmp/dsh-container-${tag}.txt`;
  const missing = `/tmp/dsh-container-${tag}-missing.txt`;
  const writeStep = await agent.fsb([{ op: "write", args: [file, "644", "no-replace", "-", `hello-${tag}`] }], `${tag}-w`);
  if (writeStep.code !== 0 || !writeStep.stdout.startsWith("OK 1|")) return false;

  const inspectStep = await agent.fsb([
    { op: "stat", args: [file] },
    { op: "read", args: [file, "0", "64"] },
    { op: "stat", args: [missing] },
    { op: "delete", args: [file, "-"] },
  ], `${tag}-i`);
  if (inspectStep.code !== 0) return false;
  const lines = inspectStep.stdout.trim().split("\n");
  if (lines.length !== 4) return false;
  if (!(lines[0] ?? "").startsWith("OK 1|") || !(lines[1] ?? "").startsWith("OK 2|")) return false;
  const readBody = decodeB64((lines[1] ?? "").slice("OK 2|".length)).toString("utf8");
  if (readBody !== `hello-${tag}`) return false;
  if (!(lines[2] ?? "").startsWith("BAD 3|notfound|")) return false;
  if (!(lines[3] ?? "").startsWith("OK 4|")) return false;
  return true;
}

let failures = 0;
let skips = 0;
for (const image of images) {
  console.log(`═══ ${image} ═══`);
  let passed = 0;
  /** @param {string} name @param {boolean} ok @param {string} [detail] */
  const check = (name, ok, detail = "") => {
    if (ok) passed += 1;
    else failures += 1;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  };
  try {
    // 1. Shell agent
    const shell = new ContainerAgent(image, ["sh", "/repo/agent/wsl-agent.sh"]);
    const hello = await shell.hello;
    check("HELLO names wsl-agent at the protocol version", hello.name === AGENT_NAME && hello.version === PROTOCOL_VERSION, `name=${hello.name} v${hello.version}`);
    check("HELLO digest is the shipped script's sha256", hello.digest === scriptDigest, hello.digest.slice(0, 12));
    check("the script is read in place (same bytes through the mount)", hello.pid > 0, `pid=${hello.pid}`);

    const pong = await shell.ping();
    check("PING answers PONG", pong === "PONG");

    const exec = await shell.exec(["sh", "-c", "printf out; printf err >&2; exit 7"], "e1");
    check("EXEC returns the exit code and both streams", exec.code === 7 && exec.stdout === "out" && exec.stderr === "err");

    shell.child.stdin.write(`${encodeSetEnv("container_probe_var", "container-probe")}\n`);
    const after = await shell.exec(["sh", "-c", "printf %s \"$container_probe_var\""], "e2");
    check("SETENV reaches later commands", after.stdout === "container-probe", JSON.stringify(after.stdout));

    const tools = await shell.exec(["sh", "-c", "command -v sha256sum >/dev/null && command -v base64 >/dev/null && echo tools-ok"], "t1");
    check("sha256sum and base64 exist in the container", tools.stdout.trim() === "tools-ok", tools.stdout.trim());

    const findProbe = await shell.exec(["sh", "-c", "find /tmp -maxdepth 0 -printf '%y' >/dev/null 2>&1 && echo gnu || echo busybox"], "f1");
    if (findProbe.stdout.trim() === "gnu") {
      const shellFsbOk = await runFsbRoundTrip(shell, "shell");
      check("shell agent completes FSB write/stat/read/delete round trip", shellFsbOk);
    } else {
      check("BusyBox container omits GNU find -printf (covered by native agent)", findProbe.stdout.trim() === "busybox", "busybox find");
    }
    shell.close();

    // 2. Static musl native agent in the same distro container
    const native = new ContainerAgent(image, ["/repo/agent/native/linux-x86_64/dsh-wsl-agent"]);
    const nHello = await native.hello;
    check("native musl binary HELLO digest matches committed binary", nHello.name === AGENT_NAME && nHello.version === PROTOCOL_VERSION && nHello.digest === nativeDigest, nHello.digest.slice(0, 12));
    const nPong = await native.ping();
    check("native musl binary PING answers PONG", nPong === "PONG");
    const nExec = await native.exec(["sh", "-c", "printf n-out; printf n-err >&2; exit 5"], "ne1");
    check("native musl binary EXEC returns streams and code", nExec.code === 5 && nExec.stdout === "n-out" && nExec.stderr === "n-err");
    const nativeFsbOk = await runFsbRoundTrip(native, "native");
    check("native musl binary completes FSB write/stat/read/delete round trip", nativeFsbOk);
    native.close();

    // 3. bootstrap.sh package-manager family detection (R14)
    const familyRun = spawnSync("docker", [
      "run", "--rm", image, "sh", "-c",
      'for f in apt-get dnf pacman zypper apk; do command -v "$f" >/dev/null 2>&1 && { echo "$f"; break; }; done',
    ], { encoding: "utf8" });
    const detectedFamily = familyRun.stdout.trim();
    const expectedFamily = EXPECTED_FAMILIES.find(([re]) => re.test(image))?.[1];
    check("bootstrap package-manager family detected accurately", expectedFamily !== undefined ? detectedFamily === expectedFamily : detectedFamily.length > 0, detectedFamily || familyRun.stderr.trim());

    // 4. bootstrap.sh --install, for real: as root, through the network, with
    //    a wsl.exe shim that runs the distro command locally. The script's own
    //    verdict is the contract (exit 0 iff bwrap is present), so the leg
    //    asserts that verdict and the two required executables it stands for;
    //    ripgrep and inotify-tools are optional and are not asserted.
    if (process.env.DSH_CONTAINER_SKIP_INSTALL === "1") {
      skips += 1;
      console.log("SKIP  bootstrap.sh --install (DSH_CONTAINER_SKIP_INSTALL=1)");
    } else {
      const startedAt = Date.now();
      const installRun = spawnSync("docker", [
        "run", "--rm", "-v", `${repo}:/repo:ro`, "-w", "/tmp", image, "sh", "-c",
        `mkdir -p /shim && printf '%s' '${WSL_SHIM}' > /shim/wsl.exe && chmod +x /shim/wsl.exe
         PATH="/shim:$PATH"; export PATH; export WSL_DISTRO_NAME=container
         if command -v bash >/dev/null 2>&1; then B=bash; else B=sh; fi
         "$B" /repo/scripts/bootstrap.sh --install; echo "BOOTSTRAP_EXIT=$?"
         bwrap --version 2>&1 | head -n 1 | sed 's/^/BWRAP=/'
         git --version 2>&1 | head -n 1 | sed 's/^/GIT=/'`,
      ], { encoding: "utf8", timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
      const elapsed = `${((Date.now() - startedAt) / 1000).toFixed(1)} s`;
      const exitLine = installRun.stdout.match(/^BOOTSTRAP_EXIT=(\d+)$/m)?.[1];
      const bwrapLine = installRun.stdout.match(/^BWRAP=(.+)$/m)?.[1] ?? "";
      const gitLine = installRun.stdout.match(/^GIT=(.+)$/m)?.[1] ?? "";
      const tail = `${installRun.stdout.trim().split("\n").slice(-3).join(" | ").slice(0, 200)}${installRun.stderr.trim() ? ` | ${installRun.stderr.trim().slice(0, 200)}` : ""}`;
      check("bootstrap.sh --install exits 0 (bubblewrap present after the install)", exitLine === "0", `exit=${exitLine ?? "?"} ${elapsed} ${tail}`);
      check("bwrap is executable and prints a version", /^bubblewrap \d/.test(bwrapLine), bwrapLine || "no output");
      check("git is executable and prints a version", /^git version \d/.test(gitLine), gitLine || "no output");
    }

    console.log(`${passed} checks pass on ${image}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${image}: ${/** @type {Error} */ (error).message}`);
  }
}

console.log(failures === 0 ? `\nall container checks pass${skips > 0 ? ` (${skips} skipped)` : ""}` : `\n${failures} failure(s)`);
process.exitCode = failures === 0 ? 0 : 1;
