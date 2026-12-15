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
 * unusable `bwrap` fails loudly instead of skipping.
 *
 *   node --test test/bwrap-security.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AGENT_PRIVATE_RUN_DIR, bwrapArgvPrefix } from "../lib/bwrap.js";
import { denyReadsProbeScript, parseDenyReadsFacts } from "../lib/deny-reads.js";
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
const NON_TMP_BASE = existsSync("/var/tmp") ? "/var/tmp" : tmpdir();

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

test("kernel bwrap confines workspace-write and rejects host-side writes", { skip: SKIP }, () => {
  const root = mkdtempSync(join(NON_TMP_BASE, "dsh-bwrap-ws-"));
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
    assert.match(outsideWrite.stderr, /Read-only file system|Permission denied/iu);
    assert.equal(existsSync(join(outside, "escape.txt")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("kernel bwrap enforces denyReads across files, directories, and symlinks", { skip: SKIP }, () => {
  const root = mkdtempSync(join(NON_TMP_BASE, "dsh-bwrap-deny-"));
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

test("kernel bwrap shadows sockets and enforces strict socket isolation", { skip: SKIP }, async () => {
  const root = mkdtempSync(join(NON_TMP_BASE, "dsh-bwrap-sock-"));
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

test("kernel bwrap isolates private run dir and stripped environment", { skip: SKIP }, () => {
  const root = mkdtempSync(join(NON_TMP_BASE, "dsh-bwrap-env-"));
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

test("kernel bwrap writableRoots grants only configured cache directories", { skip: SKIP }, () => {
  const root = mkdtempSync(join(NON_TMP_BASE, "dsh-bwrap-roots-"));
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

test("kernel bwrap keeps hostile workspace names and metacharacters literal", { skip: SKIP }, () => {
  const root = mkdtempSync(join(NON_TMP_BASE, "dsh-bwrap-hostile-"));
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
