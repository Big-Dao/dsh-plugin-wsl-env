/**
 * Real Linux kernel `bwrap` negative security integration tests.
 *
 * Unlike unit tests that only inspect generated CLI arguments, this suite runs
 * the compiled confinement helpers (`bwrapArgvPrefix`, `parseDenyReadsFacts`,
 * `socketMaskPaths`, `wrapCommandEnv`) through the real `bwrap` binary and verifies
 * kernel-enforced boundaries: workspace confinement, `denyReads` file/dir/symlink
 * masking, socket shadowing, `writableRoots` isolation, stripped-env `--setenv` +
 * private run dir isolation, and hostile path/shell-metacharacter safety.
 *
 * When `DSH_REQUIRE_BWRAP_TESTS=1` (as in the CI `bwrap-security` job), an
 * unusable `bwrap` — or a host with no writable directory outside `/tmp` (a
 * sandbox granting only the temp area, where the workspace cannot be placed
 * off it) — fails loudly instead of skipping.
 *
 *   node --test test/bwrap-security.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_PRIVATE_RUN_DIR, AGENT_READONLY_PRIVATE_RUN_DIR, bwrapArgvPrefix, prefixPrivateRunDir } from "../lib/bwrap.js";
import { denyReadsProbeScript, parseDenyReadsFacts } from "../lib/deny-reads.js";
import { buildWslLspLaunch } from "../lib/lsp-subprocess-wsl.js";
import { socketMaskPaths } from "../lib/socket-isolation.js";

/**
 * Probe whether real unprivileged bubblewrap namespaces work on this host.
 * @returns {{ ok: boolean, reason: string }}
 */
function probeKernelBwrap() {
  if (process.platform !== "linux") {
    return { ok: false, reason: `not on Linux (${process.platform})` };
  }
  const res = spawnSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--", "true"], {
    encoding: "utf8",
  });
  if (res.status === 0) return { ok: true, reason: "" };
  const detail = res.error?.message ?? `${res.stderr || res.stdout}`.trim();
  return { ok: false, reason: `bwrap unavailable (${detail || `exit ${res.status}`})` };
}

const BWRAP = probeKernelBwrap();
if (!BWRAP.ok && process.env.DSH_REQUIRE_BWRAP_TESTS === "1") {
  assert.fail(`DSH_REQUIRE_BWRAP_TESTS=1 requires working kernel bwrap: ${BWRAP.reason}`);
}

const SKIP = BWRAP.ok ? false : BWRAP.reason;
// These tests need a writable directory OUTSIDE `/tmp`: the workspace and its
// "outside" sibling both live there, so a refused write proves the profile
// grants the workspace rather than the whole temp area. `/var/tmp` is the
// usual choice, but a sandbox running these very tests (this plugin's own, or
// a CI container) may leave it read-only while granting only `/tmp` — then the
// premise does not hold, and a test that "passed" by accident (an `outside`
// under the tmpfs failing for another reason) would be a lie. Such a host
// skips with a named reason; `DSH_REQUIRE_BWRAP_TESTS=1` (CI) refuses to.
const NON_TMP_BASE = (() => {
  const base = "/var/tmp";
  try {
    accessSync(base, constants.W_OK | constants.X_OK);
    return { path: base, skip: false };
  } catch {
    return { path: base, skip: `no writable directory outside /tmp (EROFS on ${base}): the workspace cannot be placed off the temp area` };
  }
})();
if (NON_TMP_BASE.skip && process.env.DSH_REQUIRE_BWRAP_TESTS === "1") {
  assert.fail(`DSH_REQUIRE_BWRAP_TESTS=1 requires a writable non-/tmp directory: ${NON_TMP_BASE.skip}`);
}
const SKIP_OFF_TMP = BWRAP.ok ? NON_TMP_BASE.skip : SKIP;
const NON_TMP = NON_TMP_BASE.path;

/**
 * Execute one command inside `bwrap` built by `bwrapArgvPrefix`.
 * @param {string[]} prefix - output of `bwrapArgvPrefix`.
 * @param {string[]} inner - inner command + arguments after `--`.
 * @param {Record<string, string>} [env] - child environment.
 */
function runConfined(prefix, inner, env) {
  const [cmd, ...args] = prefix;
  assert.ok(cmd !== undefined);
  return spawnSync(cmd, [...args, ...inner], {
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
  });
}

test("profile masks skip deny/socket children already hidden by /mnt or /run/WSL tmpfs ancestors", () => {
  const args = bwrapArgvPrefix(
    { mode: "workspace-write", workspaceRoot: "/workspace" },
    {
      maskWindowsDrive: true,
      maskInterop: true,
      socketMasks: ["/mnt/c/run/agent.sock", "/run/WSL/extra.sock", "/run/user/1000/bus"],
      denyMasks: {
        dirs: ["/mnt/c/Users/me/.ssh", "/run/WSL/secrets", "/home/u/.ssh", "/home/u/.ssh/keys"],
        files: ["/mnt/c/Users/me/.netrc", "/run/WSL/token", "/home/u/.ssh/id_ed25519", "/home/u/.git-credentials"],
      },
    },
  );
  // The ancestor tmpfs masks still hide the whole directory read-only.
  const mnt = args.indexOf("/mnt");
  assert.deepEqual(args.slice(mnt - 1, mnt + 2), ["--tmpfs", "/mnt", "--dir"]);
  const interop = args.indexOf("/run/WSL");
  assert.deepEqual(args.slice(interop - 1, interop + 3), ["--tmpfs", "/run/WSL", "--remount-ro", "/run/WSL"]);
  // No mask is emitted under an empty read-only tmpfs (its mount point
  // cannot be created there, which used to fail the whole bwrap start).
  for (const covered of [
    "/mnt/c/run/agent.sock",
    "/run/WSL/extra.sock",
    "/mnt/c/Users/me/.ssh",
    "/run/WSL/secrets",
    "/mnt/c/Users/me/.netrc",
    "/run/WSL/token",
    "/home/u/.ssh/keys",
    "/home/u/.ssh/id_ed25519",
  ]) {
    assert.equal(args.includes(covered), false, `${covered} is already beneath an ancestor tmpfs mask and must be skipped`);
  }
  // Masks outside the covered subtrees remain, including files beneath an
  // enclosing denied directory.
  const dir = args.indexOf("/home/u/.ssh");
  assert.ok(dir > 0);
  assert.deepEqual(args.slice(dir - 1, dir + 2), ["--tmpfs", "/home/u/.ssh", "--remount-ro"]);
  const file = args.indexOf("/home/u/.git-credentials");
  assert.ok(file > 0);
  assert.deepEqual(args.slice(file - 2, file + 1), ["--ro-bind", "/dev/null", "/home/u/.git-credentials"]);
  const bus = args.indexOf("/run/user/1000/bus");
  assert.ok(bus > 0);
  assert.deepEqual(args.slice(bus - 2, bus + 1), ["--ro-bind", "/dev/null", "/run/user/1000/bus"]);
});

test("kernel bwrap mounts /var/tmp like /tmp: an inherited TMPDIR=/var/tmp writes into the sandbox's own area, and a login shell cannot undo it", { skip: SKIP }, () => {
  // This one needs no workspace off /tmp: the temp areas are the subject.
  // The ephemeral (default) profile is the one this host can prove end to
  // end: a real-bind /var/tmp needs the host's own to be writable, which a
  // sandbox running these tests may deny (EROFS on /var/tmp).
  const workspace = mkdtempSync(join(tmpdir(), "dsh-bwrap-tmpdir-"));
  try {
    const prefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: workspace });
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    // 1. The inherited value survives untouched and points at a writable area.
    const inherited = runConfined(prefix, ["sh", "-c", 'printf "%s\\n" "$TMPDIR"; printf ok > "$TMPDIR/dsh-probe.txt" && echo written'], { ...env, TMPDIR: "/var/tmp" });
    assert.equal(inherited.status, 0, inherited.stderr);
    assert.equal(inherited.stdout, "/var/tmp\nwritten\n", "TMPDIR=/var/tmp is honored as-is and is writable inside");
    // 2. The write landed in the sandbox's own area: nothing reached the host.
    assert.equal(existsSync("/var/tmp/dsh-probe.txt"), false, "the ephemeral /var/tmp is private to the namespace");
    // 3. A login shell re-exporting TMPDIR cannot undo the mount — the exact
    //    gap a --setenv would have had under `-lc`. The re-export happens in
    //    an inner shell, after bwrap applied everything it had.
    const reexported = runConfined(prefix, ["sh", "-c", 'TMPDIR=/var/tmp; export TMPDIR; printf again > "$TMPDIR/dsh-probe2.txt" && echo written'], env);
    assert.equal(reexported.status, 0, reexported.stderr);
    assert.equal(reexported.stdout.trim(), "written", "a shell-level re-export still lands on the mounted /var/tmp");
    // 4. /var/tmp is confined like /tmp: the host's real files are not visible.
    const hidden = runConfined(prefix, ["sh", "-c", 'ls /var/tmp | wc -l'], env);
    assert.equal(hidden.status, 0, hidden.stderr);
    assert.equal(hidden.stdout.trim(), "0", "the ephemeral /var/tmp is empty: the host's contents are shadowed");
    // 5. Read-only mounts no temp area: a write to /var/tmp is refused.
    const readOnly = bwrapArgvPrefix({ mode: "read-only", workspaceRoot: "/" });
    const ro = runConfined(readOnly, ["sh", "-c", 'printf x > /var/tmp/dsh-ro-probe.txt'], env);
    assert.notEqual(ro.status, 0, "read-only leaves /var/tmp read-only");
    assert.equal(existsSync("/var/tmp/dsh-ro-probe.txt"), false);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("kernel bwrap confines workspace-write and rejects host-side writes", { skip: SKIP_OFF_TMP }, () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-ws-"));
  const workspace = join(root, "ws");
  const outside = join(root, "outside");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const prefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: workspace });

  try {
    const insideWrite = runConfined(prefix, ["sh", "-c", `printf ok > "${workspace}/inside.txt"`]);
    assert.equal(insideWrite.status, 0, insideWrite.stderr);
    assert.equal(readFileSync(join(workspace, "inside.txt"), "utf8"), "ok");

    const outsideWrite = runConfined(prefix, ["sh", "-c", `printf escape > "${outside}/escape.txt"`]);
    assert.notEqual(outsideWrite.status, 0, "write outside workspace must fail");
    // Two honest refusals, both the fence: EROFS where the path is visible
    // under the read-only root, and "Directory nonexistent" where the parent
    // is one of the mounted temp areas (`/var/tmp` is a scratch area like
    // `/tmp`, so a sibling under it is shadowed by the private tmpfs — the
    // stricter outcome: not even the directory is reachable).
    assert.match(outsideWrite.stderr, /Read-only file system|Permission denied|Directory nonexistent/iu);
    assert.equal(existsSync(join(outside, "escape.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap enforces denyReads across files, directories, and symlinks", { skip: SKIP_OFF_TMP }, () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-deny-"));
  const workspace = join(root, "ws");
  const home = join(root, "home");
  const secretDir = join(home, ".ssh");
  const secretFile = join(home, ".netrc");
  const secretKey = join(secretDir, "id_ed25519");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(secretKey, "PRIVATE-KEY-MATERIAL", "utf8");
  writeFileSync(secretFile, "NETRC-SECRET", "utf8");
  symlinkSync(secretKey, join(workspace, "leak-dir-link"));
  symlinkSync(secretFile, join(workspace, "leak-file-link"));

  try {
    const probe = spawnSync("sh", ["-c", denyReadsProbeScript(), "wsl-deny-reads", secretDir, secretFile], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(probe.status, 0, probe.stderr);
    const facts = parseDenyReadsFacts(probe.stdout, [secretDir, secretFile]);
    assert.deepEqual(facts.refused, []);
    const prefix = bwrapArgvPrefix(
      { mode: "workspace-write", workspaceRoot: workspace },
      { denyMasks: facts.masks },
    );

    const readMaskedFile = runConfined(prefix, ["cat", secretFile]);
    assert.equal(readMaskedFile.stdout, "", "masked file binds /dev/null and never returns secret bytes");
    if (readMaskedFile.status !== 0) {
      assert.match(readMaskedFile.stderr, /Permission denied/iu);
    }

    const readSymlinkFile = runConfined(prefix, ["cat", join(workspace, "leak-file-link")]);
    assert.equal(readSymlinkFile.stdout, "", "symlink to masked file cannot leak contents");
    if (readSymlinkFile.status !== 0) {
      assert.match(readSymlinkFile.stderr, /Permission denied/iu);
    }

    const readMaskedDir = runConfined(prefix, ["ls", "-A", secretDir]);
    assert.equal(readMaskedDir.status, 0);
    assert.equal(readMaskedDir.stdout.trim(), "", "masked directory mounts an empty tmpfs");

    const readSymlinkDir = runConfined(prefix, ["cat", join(workspace, "leak-dir-link")]);
    assert.notEqual(readSymlinkDir.status, 0, "symlink into masked dir cannot read target file");

    const writeMaskedDir = runConfined(prefix, ["sh", "-c", `touch "${secretDir}/poison"`]);
    assert.notEqual(writeMaskedDir.status, 0, "masked directory tmpfs is read-only");
    assert.equal(existsSync(join(secretDir, "poison")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap shadows sockets and enforces strict socket isolation", { skip: SKIP_OFF_TMP }, async () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-sock-"));
  const workspace = join(root, "ws");
  const sockPath = join(root, "bus.sock");
  mkdirSync(workspace, { recursive: true });
  const server = createServer((conn) => conn.end("SECRET-BUS"));
  await new Promise((resolve) => server.listen(sockPath, () => resolve(undefined)));

  try {
    const masks = socketMaskPaths("strict", {
      runtimeDir: root,
      userSockets: [sockPath],
      strictSockets: [],
      interopDir: false,
    });
    const prefix = bwrapArgvPrefix(
      { mode: "workspace-write", workspaceRoot: workspace },
      { socketMasks: masks },
    );
    const probe = runConfined(prefix, [
      process.execPath,
      "-e",
      `const net = require("node:net"); const c = net.connect(${JSON.stringify(sockPath)}); c.on("error", (e) => { console.error(e.code); process.exit(42); }); c.on("data", (d) => { console.log(d.toString()); process.exit(0); });`,
    ]);
    assert.equal(probe.status, 42, `expected connection refusal/failure, got ${probe.status} (${probe.stdout})`);
    assert.doesNotMatch(probe.stdout, /SECRET-BUS/u);
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap isolates private run dir and stripped environment", { skip: SKIP_OFF_TMP }, () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-env-"));
  const workspace = join(root, "ws");
  mkdirSync(workspace, { recursive: true });
  const prefix = [
    ...bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: workspace }, { privateRunDir: AGENT_PRIVATE_RUN_DIR }).slice(0, -1),
    "--setenv",
    "ALLOWED_VAR",
    "present-value",
    "--",
  ];

  try {
    const res = runConfined(
      prefix,
      [
        "sh",
        "-c",
        `printf "%s|%s\\n" "$ALLOWED_VAR" "\${HOST_SECRET:-missing}"; printf private > "${AGENT_PRIVATE_RUN_DIR}/secret.txt"; cat "${AGENT_PRIVATE_RUN_DIR}/secret.txt"`,
      ],
      { PATH: process.env.PATH ?? "/usr/bin:/bin", ALLOWED_VAR: "ignored", HOST_SECRET: "leaked" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /^present-value\|leaked/m);

    // Stripped env without HOST_SECRET ensures only pinned/setenv variables survive.
    const clean = runConfined(
      prefix,
      ["sh", "-c", 'printf "%s|%s" "$ALLOWED_VAR" "${HOST_SECRET:-missing}"'],
      { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    );
    assert.equal(clean.status, 0, clean.stderr);
    assert.equal(clean.stdout, "present-value|missing");
    assert.equal(existsSync(join(AGENT_PRIVATE_RUN_DIR, "secret.txt")), false, "private tmpfs writes do not persist on host");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap writableRoots grants only configured cache directories", { skip: SKIP_OFF_TMP }, () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-roots-"));
  const workspace = join(root, "ws");
  const granted = join(root, "cache-ok");
  const ungranted = join(root, "cache-no");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(granted, { recursive: true });
  mkdirSync(ungranted, { recursive: true });

  try {
    const prefix = bwrapArgvPrefix(
      { mode: "workspace-write", workspaceRoot: workspace },
      { writableRoots: [granted] },
    );
    const okWrite = runConfined(prefix, ["sh", "-c", `printf cached > "${granted}/item.txt"`]);
    assert.equal(okWrite.status, 0, okWrite.stderr);
    assert.equal(readFileSync(join(granted, "item.txt"), "utf8"), "cached");

    const deniedWrite = runConfined(prefix, ["sh", "-c", `printf nope > "${ungranted}/item.txt"`]);
    assert.notEqual(deniedWrite.status, 0);
    assert.equal(existsSync(join(ungranted, "item.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap keeps hostile workspace names and metacharacters literal", { skip: SKIP_OFF_TMP }, () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-hostile-"));
  const workspace = join(root, "ws 'quote' $(touch pwn) `id` 中文");
  const sentinel = join(root, "pwn");
  mkdirSync(workspace, { recursive: true });
  const prefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: workspace });

  try {
    const res = runConfined(prefix, [
      "sh",
      "-c",
      'printf literal > "$1/safe.txt"',
      "sh",
      workspace,
    ]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(join(workspace, "safe.txt"), "utf8"), "literal");
    assert.equal(existsSync(sentinel), false, "hostile metacharacters in workspaceRoot never execute");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap read-only session profile gives a writable private run tmpfs while / and /tmp stay read-only", { skip: SKIP }, () => {
  const workspace = mkdtempSync(join(tmpdir(), "dsh-bwrap-ro-run-"));
  const hostMarker = `dsh-host-check-${process.pid}.txt`;
  const hostMarkerPath = join(AGENT_READONLY_PRIVATE_RUN_DIR, hostMarker);
  try {
    const prefix = bwrapArgvPrefix(
      { mode: "read-only", workspaceRoot: workspace },
      { readOnlyPrivateRunDir: AGENT_READONLY_PRIVATE_RUN_DIR, pidNamespace: false, realTmp: true },
    );
    assert.equal(prefixPrivateRunDir(prefix), AGENT_READONLY_PRIVATE_RUN_DIR);
    const script = [
      'mktemp -d "$1/w.XXXXXX" >/dev/null || exit 11',
      'printf resident > "$1/probe.txt" || exit 12',
      `cat "$1/probe.txt"`,
      // Neither the host /tmp nor the workspace can be written.
      `! touch "${workspace}/nope" 2>/dev/null || exit 13`,
      "! touch /tmp/dsh-ro-run-nope 2>/dev/null || exit 14",
    ].join("; ");
    const res = runConfined(prefix, ["sh", "-c", script, "sh", AGENT_READONLY_PRIVATE_RUN_DIR], { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "resident", "mktemp and writes inside the private run dir succeeded on a read-only root");

    // A second namespace gets a FRESH empty tmpfs (no cross-session leak), and host /dev/shm saw nothing.
    const fresh = runConfined(prefix, ["sh", "-c", 'test ! -e "$1/probe.txt" && echo clean', "sh", AGENT_READONLY_PRIVATE_RUN_DIR], { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    assert.equal(fresh.status, 0, fresh.stderr);
    assert.equal(fresh.stdout.trim(), "clean", "private tmpfs contents do not leak into another namespace");
    assert.equal(existsSync(hostMarkerPath), false);
    assert.equal(existsSync(join(AGENT_READONLY_PRIVATE_RUN_DIR, "probe.txt")), false, "host /dev/shm path is untouched");
    assert.equal(existsSync(join(workspace, "nope")), false);
    assert.equal(existsSync("/tmp/dsh-ro-run-nope"), false);

    // Without the option (per-command read-only profile) no tmpfs is mounted at all.
    const plainRo = bwrapArgvPrefix({ mode: "read-only", workspaceRoot: workspace });
    assert.equal(plainRo.includes(AGENT_READONLY_PRIVATE_RUN_DIR), false, "default read-only profile is unchanged");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("kernel bwrap enforces NoNewPrivs and hides host /dev nodes while unconfined execution restores them", { skip: SKIP }, () => {
  const workspace = mkdtempSync(join(tmpdir(), "dsh-bwrap-primitives-"));
  const candidateDevices = ["/dev/kvm", "/dev/dxg", "/dev/dri", "/dev/fuse", "/dev/net/tun", "/dev/kmsg", "/dev/loop-control", "/dev/rtc0"];
  const hostDevices = candidateDevices.filter((dev) => existsSync(dev));
  const readNoNewPrivs = (/** @type {string} */ statusText) => /^NoNewPrivs:\s*(\d+)/mu.exec(statusText)?.[1];
  const hostNoNewPrivs = readNoNewPrivs(readFileSync("/proc/self/status", "utf8"));
  try {
    const prefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: workspace });
    const confinedProbe = runConfined(prefix, [
      "sh",
      "-c",
      [
        "grep '^NoNewPrivs:' /proc/self/status",
        'for d in /dev/null /dev/zero; do test -e "$d" || { echo "missing-basic:$d"; exit 11; }; done',
        'for d in "$@"; do if [ -e "$d" ]; then echo "exposed:$d"; exit 12; fi; done',
        "echo ok",
      ].join("; "),
      "sh",
      ...hostDevices,
    ]);
    assert.equal(confinedProbe.status, 0, confinedProbe.stderr || confinedProbe.stdout);
    assert.equal(readNoNewPrivs(confinedProbe.stdout), "1", "confined bwrap sets NoNewPrivs: 1");

    const openProbe = spawnSync(
      "sh",
      [
        "-c",
        [
          "grep '^NoNewPrivs:' /proc/self/status",
          'for d in "$@"; do test -e "$d" || { echo "missing-host-dev:$d"; exit 13; }; done',
          "echo ok",
        ].join("; "),
        "sh",
        ...hostDevices,
      ],
      { encoding: "utf8" },
    );
    assert.equal(openProbe.status, 0, openProbe.stderr || openProbe.stdout);
    if (hostNoNewPrivs === "0") {
      assert.equal(readNoNewPrivs(openProbe.stdout), "0", "unconfined execution keeps NoNewPrivs: 0");
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("kernel bwrap exposes /dev/kvm only when allowDevices requests it", { skip: !existsSync("/dev/kvm") ? "/dev/kvm is not present on this host" : SKIP }, () => {
  const probe = ["sh", "-c", "if test -c /dev/kvm; then echo present; else echo absent; fi"];
  const plain = bwrapArgvPrefix({ mode: "read-only", workspaceRoot: "/" });
  assert.equal(plain.includes("--dev-bind"), false, "default profile asks bwrap for no device");
  const hidden = runConfined(plain, probe, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
  assert.equal(hidden.status, 0, hidden.stderr);
  assert.equal(hidden.stdout.trim(), "absent", "the minimal --dev /dev still hides KVM by default");

  const withKvm = bwrapArgvPrefix({ mode: "read-only", workspaceRoot: "/" }, { allowDevices: ["kvm"] });
  const at = withKvm.indexOf("--dev-bind");
  assert.deepEqual(withKvm.slice(at, at + 3), ["--dev-bind", "/dev/kvm", "/dev/kvm"]);
  const shown = runConfined(withKvm, probe, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout.trim(), "present", "the verified allowlisted node is visible inside the profile");
});

test("kernel bwrap confines paths outside workspaceRoot ($HOME default) to read-only unless granted via writableRoots or unconfined", { skip: SKIP }, () => {
  // Place test dirs outside `/tmp`, `/var/tmp`, and `/dev/shm` (which bwrap
  // shadows with private tmpfses in per-command profiles).
  const candidateBase = [homedir(), process.cwd()].find((dir) => {
    try {
      accessSync(dir, constants.W_OK | constants.X_OK);
      return !dir.startsWith("/tmp") && !dir.startsWith("/var/tmp") && !dir.startsWith("/dev/shm");
    } catch {
      return false;
    }
  });
  assert.ok(candidateBase !== undefined, "expected a writable base directory outside /tmp, /var/tmp, and /dev/shm");
  const root = mkdtempSync(join(candidateBase, ".dsh-bwrap-nonhome-"));
  const fakeHome = join(root, "home");
  const externalRepo = join(root, "opt-repo");
  const externalOther = join(root, "srv-other");
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(externalRepo, { recursive: true });
  mkdirSync(externalOther, { recursive: true });
  try {
    const defaultPrefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: fakeHome });
    const homeWrite = runConfined(defaultPrefix, ["sh", "-c", `echo ok > ${JSON.stringify(join(fakeHome, "ok.txt"))}`]);
    assert.equal(homeWrite.status, 0, homeWrite.stderr);
    assert.equal(existsSync(join(fakeHome, "ok.txt")), true);

    const extDenied = runConfined(defaultPrefix, ["sh", "-c", `echo no > ${JSON.stringify(join(externalRepo, "blocked.txt"))}`]);
    assert.notEqual(extDenied.status, 0, "writing outside workspaceRoot ($HOME default) must fail");
    assert.match(extDenied.stderr, /Read-only file system/iu);
    assert.equal(existsSync(join(externalRepo, "blocked.txt")), false);

    const grantedPrefix = bwrapArgvPrefix({ mode: "workspace-write", workspaceRoot: fakeHome }, { writableRoots: [externalRepo] });
    const extAllowed = runConfined(grantedPrefix, ["sh", "-c", `echo ok > ${JSON.stringify(join(externalRepo, "allowed.txt"))}`]);
    assert.equal(extAllowed.status, 0, extAllowed.stderr);
    assert.equal(existsSync(join(externalRepo, "allowed.txt")), true);

    const otherStillDenied = runConfined(grantedPrefix, ["sh", "-c", `echo no > ${JSON.stringify(join(externalOther, "blocked.txt"))}`]);
    assert.notEqual(otherStillDenied.status, 0, "ungranted sibling outside $HOME stays read-only");
    assert.match(otherStillDenied.stderr, /Read-only file system/iu);
    assert.equal(existsSync(join(externalOther, "blocked.txt")), false);

    const openWrite = spawnSync("sh", ["-c", `echo ok > ${JSON.stringify(join(externalOther, "open.txt"))}`], { encoding: "utf8" });
    assert.equal(openWrite.status, 0, openWrite.stderr);
    assert.equal(existsSync(join(externalOther, "open.txt")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap keeps supplementary group count and real O_RDWR access to group-owned devices", { skip: SKIP }, () => {
  // Inside bwrap's user namespace, unmapped supplementary GIDs display as
  // 65534 (nogroup) and `id -G` deduplicates them, so read `/proc/self/status`
  // `Groups:` for the true slot count; the kernel still enforces inode access
  // against the real supplementary group credentials.
  const parseStatusGroups = (/** @type {string} */ statusText) => {
    const line = /^Groups:\s*(.*)$/mu.exec(statusText)?.[1] ?? "";
    return line.trim().split(/\s+/u).filter(Boolean);
  };
  const hostGroups = parseStatusGroups(readFileSync("/proc/self/status", "utf8"));
  const confined = runConfined(bwrapArgvPrefix({ mode: "read-only", workspaceRoot: "/" }), ["cat", "/proc/self/status"]);
  assert.equal(confined.status, 0, confined.stderr);
  assert.equal(parseStatusGroups(confined.stdout).length, hostGroups.length, "supplementary group slots are not dropped inside bwrap");

  const uid = process.getuid?.();
  const groupDevice = ["/dev/dri/card0", "/dev/dri/renderD128", "/dev/kvm"].find((dev) => {
    try {
      const info = statSync(dev);
      if (!info.isCharacterDevice() || info.uid === uid) return false;
      const fd = openSync(dev, "r+");
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  });
  if (groupDevice !== undefined) {
    const withDevice = ["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--dev-bind", groupDevice, groupDevice, "--unshare-pid", "--proc", "/proc", "--die-with-parent", "--"];
    const check = runConfined(withDevice, [
      process.execPath,
      "-e",
      'const fs=require("node:fs"); const fd=fs.openSync(process.argv[1],"r+"); fs.closeSync(fd); console.log("ok");',
      groupDevice,
    ]);
    assert.equal(check.status, 0, check.stderr || check.stdout);
    assert.equal(check.stdout.trim(), "ok", `supplementary-group device ${groupDevice} stays O_RDWR accessible inside bwrap`);
  }
});

test("kernel bwrap enforces LSP denyReads and socketIsolation masks while keeping workspace reads and private /tmp writable", { skip: SKIP_OFF_TMP }, async () => {
  const root = mkdtempSync(join(NON_TMP, "dsh-bwrap-lsp-"));
  const workspace = join(root, "ws");
  const denyDir = join(root, "secret-dir");
  const denyFile = join(workspace, "secret.env");
  const allowedFile = join(workspace, "index.ts");
  const sockPath = join(root, "bus.sock");
  /** @type {import("node:net").Server | undefined} */
  let server;
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(denyDir, { recursive: true });
    writeFileSync(join(denyDir, "key.pem"), "SECRET_DIR_KEY\n");
    writeFileSync(denyFile, "API_KEY=TOP_SECRET\n");
    writeFileSync(allowedFile, "export const ok = true;\n");
    await new Promise((resolve, reject) => {
      server = createServer();
      server.once("error", reject);
      server.listen(sockPath, () => resolve(undefined));
    });
    const launch = buildWslLspLaunch(
      { wslPath: "wsl.exe" },
      /** @type {any} */ ({
        argv: ["sh", "-c", 'cat "$1" && echo tmp-ok > /tmp/lsp-check && cat /tmp/lsp-check', "--", allowedFile],
        cwd: `\\\\wsl.localhost\\Ubuntu${workspace.replaceAll("/", "\\")}`,
        stdio: { stdin: "pipe", stdout: "pipe", stderr: { maxBytes: 4096 } },
        graceMs: 1000,
      }),
      new Set(["sh"]),
      {
        denyMasks: { dirs: [denyDir, "/tmp/ignored-under-private-tmp"], files: [denyFile] },
        socketMasks: [sockPath],
        maskInterop: false,
      },
    );
    const dashDash = launch.args.indexOf("--");
    assert.ok(dashDash > 0);
    const prefix = launch.args.slice(launch.args.indexOf("bwrap"), dashDash + 1);

    const allowedRun = runConfined(prefix, ["sh", "-c", 'cat "$1" && echo tmp-ok > /tmp/lsp-check && cat /tmp/lsp-check', "--", allowedFile]);
    assert.equal(allowedRun.status, 0, allowedRun.stderr);
    assert.equal(allowedRun.stdout, "export const ok = true;\ntmp-ok\n");

    const fileRead = runConfined(prefix, ["cat", denyFile]);
    // A /dev/null mask either reads EOF where the device open is allowed or is
    // refused by the kernel with EACCES ("Permission denied") in unprivileged
    // user namespaces (LIMITATIONS/ARCHITECTURE document Permission denied).
    // The invariant is that no denied bytes are readable.
    assert.ok(fileRead.status !== 0 || fileRead.stdout === "", `denied file read refused or empty: ${fileRead.stdout}`);
    assert.ok(!fileRead.stdout.includes("TOP_SECRET") && !fileRead.stderr.includes("TOP_SECRET"), "denied secret never leaks");

    const dirRead = runConfined(prefix, ["ls", "-A", denyDir]);
    assert.equal(dirRead.status, 0, dirRead.stderr);
    assert.equal(dirRead.stdout.trim(), "", "denied directory is masked with an empty read-only tmpfs");

    const sockProbe = runConfined(prefix, [
      process.execPath,
      "-e",
      'const net=require("node:net"); const s=net.connect(process.argv[1]); s.on("connect",()=>{console.log("CONNECTED");process.exit(0);}); s.on("error",(e)=>{console.log("BLOCKED:"+e.code);process.exit(0);});',
      sockPath,
    ]);
    assert.equal(sockProbe.status, 0, sockProbe.stderr);
    assert.match(sockProbe.stdout.trim(), /^BLOCKED:/u, "masked socket cannot be connected inside LSP bwrap");
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
  }
});
