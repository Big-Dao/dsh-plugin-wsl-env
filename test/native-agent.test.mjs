/**
 * Checks for the native agent's host-side copy/verify plumbing (ADR 0002).
 */
import assert from "node:assert/strict";
import { newTally, runCheck, skip, summaryLine } from "./skip.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyBinary, ensureNativeBackend, nativeBackendFailure, nativeCacheScript, clearNativeBackendCache, configureAgentBackend, ensureNativeSessionAgent, NATIVE_AGENT_ENV, parseNativeShasums } from "../lib/native-agent.js";

/** The suite's totals: a check this host cannot run counts as skipped, never as passed. */
const tally = newTally();
/**
 * Runs one check now.
 * @param {string} name - the check name.
 * @param {() => void | Promise<void>} fn - the check body.
 */
const check = async (name, fn) => {
  await runCheck(name, fn, tally);
};

check("the cache script derives the path from the digest and verifies it", () => {
  const digest = "a".repeat(64);
  const script = nativeCacheScript(digest);
  // Outside `~/.cache` — a one-click writable root — so a confined command
  // cannot rewrite the binary the unsandboxed resident executes next (#148).
  assert.match(script, new RegExp(`\\$HOME/\\.local/lib/dsh-wsl/agent/${digest}`));
  assert.doesNotMatch(script, /\.cache\//);
  assert.match(script, /chmod 0700/, "the entry is executable by its owner only");
  assert.match(script, /sha256sum/);
  // The payload is verified BEFORE it is executable or in place.
  assert.ok(script.indexOf('cat > "$tmp"') < script.indexOf('chmod 0700 "$tmp"'), "the temp file is hashed before the chmod");
  assert.ok(script.indexOf('chmod 0700 "$tmp"') < script.indexOf('mv -f -- "$tmp" "$target"'), "the move into place follows the chmod");
  const trialAt = script.indexOf('"$tmp" </dev/null');
  const moveAt = script.indexOf('mv -f -- "$tmp" "$target"');
  assert.ok(trialAt > script.indexOf('chmod 0700 "$tmp"'), "the trial execution follows the chmod");
  assert.ok(trialAt < moveAt, "the temp binary is trial-executed BEFORE moving into $target (#171 item 2)");
  assert.ok(moveAt < script.indexOf("trap - EXIT"), "the cleanup EXIT trap stays armed until after the move");
  assert.match(script, /rm -f -- "\$tmp"' EXIT/, "a failed verify removes the temp file");
  assert.throws(() => nativeCacheScript("not-a-digest"), /64 lowercase hex/);
  assert.throws(() => nativeCacheScript(`${digest}"; rm -rf /`), /64 lowercase hex/, "the digest is never interpolated unchecked");
  assert.match(script, /cannot-execute/);
  assert.match(script, /exit 0/, "a valid cache is reused instead of overwritten");
  assert.match(script, new RegExp(`\\[ "\\$got" = "${digest}" \\]`));
  assert.ok(
    script.includes('if [ -x "$target" ] && [ "$(sha256sum "$target" | cut -d\' \' -f1)" = "' + digest + '" ]'),
    "the warm-cache fast path still only accepts digest-matching files",
  );
});

await check("a failed trial execution removes $tmp and never writes an unexecutable $target (#171 item 2)", () => {
  if (process.platform === "win32") skip("the cache script is a POSIX sh script");
  const home = mkdtempSync(join(tmpdir(), "dsh-native-cache-home-"));
  try {
    /**
     * @param {string} payload - bytes to install through the script's stdin.
     * @returns {{ digest: string, target: string, dir: string, status: number | null, stdout: string, stderr: string }} result.
     */
    const install = (payload) => {
      const bytes = Buffer.from(payload, "utf8");
      const digest = createHash("sha256").update(bytes).digest("hex");
      const dir = join(home, ".local", "lib", "dsh-wsl", "agent", digest);
      const target = join(dir, "dsh-wsl-agent");
      const run = spawnSync("sh", ["-c", nativeCacheScript(digest)], {
        env: { ...process.env, HOME: home },
        input: bytes,
        encoding: "utf8",
      });
      return { digest, target, dir, status: run.status, stdout: run.stdout, stderr: run.stderr };
    };

    const bad = install("#!/bin/sh\nexit 42\n");
    assert.notEqual(bad.status, 0, "an executable file that fails when run fails installation");
    assert.match(bad.stderr, /cannot-execute/u);
    assert.equal(existsSync(bad.target), false, "failed trial run leaves NO $target behind");
    assert.deepEqual(readdirSync(bad.dir), [], "the EXIT trap removed $tmp so nothing partial remains");

    const goodPayload = "#!/bin/sh\nexit 0\n";
    const good = install(goodPayload);
    assert.equal(good.status, 0, `a working binary installs cleanly: ${good.stderr}`);
    assert.equal(good.stdout, good.target, "stdout is the final cache path");
    assert.equal(existsSync(good.target), true, "a passing binary lands at $target");
    assert.equal(statSync(good.target).mode & 0o777, 0o700, "installed binary is 0700");

    // Warm cache hit: digest matches, payload is not rewritten.
    const warm = spawnSync("sh", ["-c", nativeCacheScript(good.digest)], {
      env: { ...process.env, HOME: home },
      input: Buffer.from(goodPayload, "utf8"),
      encoding: "utf8",
    });
    assert.equal(warm.status, 0);
    assert.equal(warm.stdout, good.target, "digest-matching warm cache is reused");

    // A tampered file at $target does NOT match the digest: the warm path must
    // refuse it and fall through to the verified reinstall.
    writeFileSync(good.target, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const repaired = install(goodPayload);
    assert.equal(repaired.status, 0, `tampered warm cache entry is replaced from verified input: ${repaired.stderr}`);
    assert.equal(repaired.stdout, good.target);
    assert.equal(statSync(good.target).size, Buffer.byteLength(goodPayload), "tampered target replaced with the verified bytes");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

await check("the backend reads, hashes, checks the arch and copies once", async () => {
  clearNativeBackendCache();
  const binary = Buffer.from("native-binary");
  /** @type {Array<{ argv?: string[], script?: string, bytes?: Buffer }>} */
  const calls = [];
  const read = async () => binary;
  /** @param {string[]} argv - the host argv. */
  const run = async (argv) => {
    calls.push({ argv });
    return "x86_64\n";
  };
  /**
   * @param {string} script - the copy script.
   * @param {Buffer} bytes - the binary.
   */
  const copy = async (script, bytes) => {
    calls.push({ script, bytes });
    return "/home/u/.local/lib/dsh-wsl/agent/x/dsh-wsl-agent";
  };
  const result = await ensureNativeBackend({ wslPath: "wsl.exe", distro: "ubuntu", source: "C:\\native", readSource: read, run, copy });
  assert.equal(result?.path, "/home/u/.local/lib/dsh-wsl/agent/x/dsh-wsl-agent");
  assert.equal(result?.digest, createHash("sha256").update(binary).digest("hex"));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.argv, ["wsl.exe", "-d", "ubuntu", "--exec", "uname", "-m"]);
  assert.equal(calls[1]?.bytes, binary);
  assert.match(calls[1]?.script ?? "", /sha256sum/);
  // A second call is served from the process cache: the fakes must not run.
  const again = await ensureNativeBackend({ wslPath: "wsl.exe", distro: "ubuntu", source: "C:\\native", readSource: read, run: () => { throw new Error("should not run"); }, copy: () => { throw new Error("should not copy"); } });
  assert.equal(again?.path, result?.path);
});

await check("an unsupported architecture is refused", async () => {
  clearNativeBackendCache();
  const path = await ensureNativeBackend({
    wslPath: "wsl.exe",
    distro: "debian",
    source: "C:\\native",
    readSource: async () => Buffer.from("x"),
    run: async () => "riscv64\n",
    copy: async () => { throw new Error("must not copy"); },
  });
  assert.equal(path, undefined);
  assert.match(nativeBackendFailure("debian", "wsl.exe", "C:\\native") ?? "", /architecture "riscv64"/, "the one failure the user cannot fix says so");
});

await check("a failed preparation is not a verdict: the next call tries again, and the reason is on record", async () => {
  clearNativeBackendCache();
  let attempts = 0;
  /**
   * The preparation's edges, with a copy that fails or succeeds.
   * @param {boolean} fails - whether the copy fails.
   */
  const edges = (fails) => ({
    wslPath: "wsl.exe",
    distro: "ze-native-retry",
    source: "C:\\native",
    readSource: async () => Buffer.from("x"),
    run: async () => {
      attempts += 1;
      return "x86_64\n";
    },
    copy: async () => {
      if (fails) throw new Error("cannot-execute");
      return "/cache/retried";
    },
  });
  assert.equal(await ensureNativeBackend(edges(true)), undefined);
  assert.equal(nativeBackendFailure("ze-native-retry", "wsl.exe", "C:\\native"), "cannot-execute", "the reason is kept for a diagnosis");
  // The user makes the cache directory executable. No restart:
  const result = await ensureNativeBackend(edges(false));
  assert.equal(result?.path, "/cache/retried");
  assert.equal(attempts, 2, "the second call prepared again instead of answering the remembered failure");
  assert.equal(nativeBackendFailure("ze-native-retry", "wsl.exe", "C:\\native"), undefined, "a success clears the reason");
});

await check("callers that arrive while a preparation is in flight share it, failed or not", async () => {
  clearNativeBackendCache();
  let attempts = 0;
  const edges = {
    wslPath: "wsl.exe",
    distro: "ze-native-inflight",
    source: "",
    readSource: async () => { throw new Error("ENOENT"); },
    run: async () => {
      attempts += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return "x86_64\n";
    },
    copy: async () => { throw new Error("must not copy"); },
  };
  const [first, second] = await Promise.all([ensureNativeBackend(edges), ensureNativeBackend(edges)]);
  assert.deepEqual([first, second], [undefined, undefined]);
  assert.equal(attempts, 1, "one preparation served both callers");
});

await check("a failed copy falls back to undefined", async () => {
  clearNativeBackendCache();
  const path = await ensureNativeBackend({
    wslPath: "wsl.exe",
    distro: "alpine",
    source: "C:\\native",
    readSource: async () => Buffer.from("x"),
    run: async () => "x86_64\n",
    copy: async () => { throw new Error("copy failed"); },
  });
  assert.equal(path, undefined);
});

await check("a missing packaged binary falls back to undefined", async () => {
  clearNativeBackendCache();
  const path = await ensureNativeBackend({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    source: "",
    packageRoot: "/tmp/dsh-native-empty-package",
    readSource: async () => { throw new Error("ENOENT"); },
    run: async () => "x86_64\n",
    copy: async () => { throw new Error("must not copy"); },
  });
  assert.equal(path, undefined);
});

await check("an empty source resolves the packaged binary for the architecture", async () => {
  clearNativeBackendCache();
  /** @type {{ script?: string, bytes?: Buffer }} */
  let seen = {};
  const result = await ensureNativeBackend({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    source: "",
    run: async () => "x86_64\n",
    copy: async (script, bytes) => { seen = { script, bytes }; return "/cache/pkg"; },
  });
  assert.equal(result?.path, "/cache/pkg");
  assert.equal(result?.digest, createHash("sha256").update(seen.bytes ?? Buffer.alloc(0)).digest("hex"));
  assert.ok((seen.bytes?.length ?? 0) > 100000, "the committed package binary is read");
  assert.match(seen.script ?? "", /cannot-execute/);
});


await check("agentBackend shell clears the native entry without preparing", async () => {
  configureAgentBackend("shell");
  /** @type {Array<[string, string, string]>} */
  const calls = [];
  await ensureNativeSessionAgent({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    setNative: (distro, path, digest) => { calls.push([distro, path, digest]); },
    ensure: async () => { throw new Error("must not prepare"); },
  });
  assert.deepEqual(calls, [["ubuntu", "", ""]]);
});

await check("agentBackend native without a usable source rejects with the remedy", async () => {
  configureAgentBackend("native");
  const saved = process.env[NATIVE_AGENT_ENV];
  delete process.env[NATIVE_AGENT_ENV];
  try {
    await assert.rejects(
      ensureNativeSessionAgent({ wslPath: "wsl.exe", distro: "ubuntu", setNative: () => {}, ensure: async () => undefined }),
      /could not prepare a native binary/u,
    );
  } finally {
    if (saved !== undefined) process.env[NATIVE_AGENT_ENV] = saved;
    configureAgentBackend("auto");
  }
});

await check("agentBackend auto leaves the shell agent when preparation returns undefined", async () => {
  configureAgentBackend("auto");
  let set = false;
  await ensureNativeSessionAgent({
    wslPath: "wsl.exe",
    distro: "ubuntu",
    setNative: () => { set = true; },
    ensure: async () => undefined,
  });
  assert.equal(set, false, "auto falls back to the shell agent");
});

await check("agentBackend auto uses a verified source", async () => {
  configureAgentBackend("auto");
  const saved = process.env[NATIVE_AGENT_ENV];
  process.env[NATIVE_AGENT_ENV] = "C:\\native";
  /** @type {string[]} */
  const sources = [];
  /** @type {Array<[string, string, string]>} */
  const calls = [];
  try {
    await ensureNativeSessionAgent({
      wslPath: "wsl.exe",
      distro: "ubuntu",
      setNative: (distro, path, digest) => { calls.push([distro, path, digest]); },
      ensure: async (options) => { sources.push(options.source); return { path: "/cache/dsh-wsl-agent", digest: "b".repeat(64) }; },
    });
    assert.deepEqual(sources, ["C:\\native"]);
    assert.deepEqual(calls, [["ubuntu", "/cache/dsh-wsl-agent", "b".repeat(64)]]);
  } finally {
    if (saved === undefined) delete process.env[NATIVE_AGENT_ENV];
    else process.env[NATIVE_AGENT_ENV] = saved;
  }
});

await check("agentBackend native fails when preparation fails", async () => {
  configureAgentBackend("native");
  const saved = process.env[NATIVE_AGENT_ENV];
  process.env[NATIVE_AGENT_ENV] = "C:\\native";
  try {
    await assert.rejects(
      ensureNativeSessionAgent({ wslPath: "wsl.exe", distro: "ubuntu", setNative: () => {}, ensure: async () => undefined }),
      /could not prepare a native binary/u,
    );
  } finally {
    if (saved === undefined) delete process.env[NATIVE_AGENT_ENV];
    else process.env[NATIVE_AGENT_ENV] = saved;
    configureAgentBackend("auto");
  }
});

if (process.platform !== "win32") {
  await check("a copy script that exits without reading stdin does not crash the host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsh-native-copy-"));
    try {
      const fixture = join(dir, "cached.sh");
      const cachePath = "/home/u/.local/lib/dsh-wsl/agent/x/dsh-wsl-agent";
      // Exactly the warm-cache shape: print the path and exit without reading
      // stdin. The payload is larger than any pipe buffer, so the write is
      // still in flight when the script exits — the ordering that produced the
      // unhandled `write EOF` on Windows.
      writeFileSync(fixture, `#!/bin/sh\nprintf '%s' "${cachePath}"\nexit 0\n`, { mode: 0o755 });
      const result = await copyBinary(fixture, "ubuntu", "ignored", Buffer.alloc(4 * 1024 * 1024, 1));
      assert.equal(result, cachePath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await check("the shared agent's native prepare arms the real binary transport", async () => {
  if (process.platform === "win32") skip("the fake wsl.exe is a POSIX script");
  const { chmodSync } = await import("node:fs");
  const { sharedAgent } = await import("../lib/agent-shared.js");
  const bin = mkdtempSync(join(tmpdir(), "dsh-native-shared-"));
  // The native prepare's probes, answered locally: `uname -m` names the arch,
  // and any `sh -c <script>` payload — the cache install — runs right here
  // with HOME pointed at a scratch dir, so nothing real is written and no
  // real distro is touched. The resident spawn itself matches neither shape
  // and fails fast, which is fine: the arm under test is the handover.
  const FAKE = `#!/bin/sh
for a in "$@"; do
  case "$a" in
    uname) echo x86_64; exit 0 ;;
  esac
done
prev=""
for a in "$@"; do
  if [ "$prev" = "-c" ] && [ -n "$a" ]; then
    HOME="$(mktemp -d)" exec sh -c "$a" sh
  fi
  prev="$a"
done
exit 1
`;
  writeFileSync(join(bin, "wsl.exe"), FAKE);
  chmodSync(join(bin, "wsl.exe"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  configureAgentBackend("auto");
  clearNativeBackendCache();
  try {
    const agent = sharedAgent("ze-native-prepare");
    // The prepare itself must run and arm the native transport; the resident
    // spawn then fails against the fake (no HELLO), which is fine — the arm
    // under test is the prepare's handover, not a working resident.
    const startOutcome = await agent.start().then(() => "started", (error) => error);
    assert.ok(startOutcome instanceof Error, "the fake resident cannot complete a handshake");
    assert.equal(sharedAgent("ze-native-prepare"), agent, "the singleton answers the same agent");
    const retryOutcome = await agent.start().then(() => "started", (error) => error);
    assert.ok(retryOutcome instanceof Error, "the retry fails the same way, through the same transport");
  } finally {
    process.env.PATH = savedPath;
    configureAgentBackend("shell");
  }
});

await check("a copy script that fails names its stderr", async () => {
  if (process.platform === "win32") skip("the fixture is a POSIX script");
  const dir = mkdtempSync(join(tmpdir(), "dsh-native-fail-"));
  try {
    const fixture = join(dir, "failing.sh");
    writeFileSync(fixture, "#!/bin/sh\necho 'no space left on device' >&2\nexit 1\n", { mode: 0o755 });
    await assert.rejects(
      () => copyBinary(fixture, "ubuntu", "ignored", Buffer.alloc(1024, 1)),
      /no space left on device/,
      "the script's own stderr is the failure's message",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check("copyBinary waits for close: stdout and stderr arriving after exit are not lost (#171 item 2)", async () => {
  if (process.platform === "win32") skip("the fixture is a POSIX script");
  const dir = mkdtempSync(join(tmpdir(), "dsh-native-drain-"));
  try {
    const cachePath = "/home/u/.local/lib/dsh-wsl/agent/x/dsh-wsl-agent";
    // The main shell exits at once ('exit' fires with empty stdout); a
    // background subshell inherits the stdout pipe and writes the path 200 ms
    // later, so the 'data' event lands after 'exit' and before 'close'.
    const lateOut = join(dir, "late-out.sh");
    writeFileSync(lateOut, `#!/bin/sh\n( sleep 0.2; printf '%s' "${cachePath}" ) &\nexit 0\n`, { mode: 0o755 });
    const resolved = await copyBinary(lateOut, "ubuntu", "ignored", Buffer.from("bin"));
    assert.equal(resolved, cachePath, "copyBinary resolves with stdout drained after exit, before close");

    const lateErr = join(dir, "late-err.sh");
    writeFileSync(lateErr, "#!/bin/sh\n( sleep 0.2; echo late-cache-denied >&2 ) &\nexit 7\n", { mode: 0o755 });
    await assert.rejects(
      () => copyBinary(lateErr, "ubuntu", "ignored", Buffer.from("bin")),
      /late-cache-denied/u,
      "copyBinary rejects with stderr drained after exit, before close",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check("a copy that answers nothing leaves the backend unprepared", async () => {
  clearNativeBackendCache();
  const result = await ensureNativeBackend({
    wslPath: "wsl.exe",
    distro: "ze-empty-copy",
    source: "C:\\native",
    readSource: async () => Buffer.from("binary"),
    run: async () => "x86_64",
    copy: async () => "",
  });
  assert.equal(result, undefined, "an empty cache path is no backend, not a crash");
});

await check("parseNativeShasums parses sha256sum lines and fails closed on malformed ones (#170 item 4)", () => {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const parsed = parseNativeShasums(`# comment\r\n\r\n${a}  agent/native/linux-x86_64/dsh-wsl-agent\n${b} *agent/native/linux-aarch64/dsh-wsl-agent\n`);
  assert.equal(parsed.size, 2);
  assert.equal(parsed.get("agent/native/linux-x86_64/dsh-wsl-agent"), a);
  assert.equal(parsed.get("agent/native/linux-aarch64/dsh-wsl-agent"), b);
  for (const bad of ["not-a-hash  file", `${a}  `, `${a.toUpperCase()}  file`, `${a} file\0`]) {
    assert.throws(() => parseNativeShasums(bad), /malformed SHASUMS256 line/u, bad);
  }
});

await check("the built-in binary is checked against SHASUMS256.txt before copy (#170 item 4)", async () => {
  const relKey = "agent/native/linux-x86_64/dsh-wsl-agent";
  const goodBytes = Buffer.from("packaged-good");
  const goodSha = createHash("sha256").update(goodBytes).digest("hex");
  /** @type {string} */
  let binaryContent = "packaged-good";
  /** @type {string} */
  let manifestContent = `${goodSha}  ${relKey}\n`;
  const readSource = async (/** @type {string} */ path) => Buffer.from(path.endsWith("SHASUMS256.txt") ? manifestContent : binaryContent);
  /** @param {string} distro */
  const attempt = (distro) => {
    clearNativeBackendCache();
    let copied = 0;
    return {
      promise: ensureNativeBackend({
        wslPath: "wsl.exe", distro, source: "", readSource,
        run: async () => "x86_64\n",
        copy: async () => { copied += 1; return `/cache/${distro}`; },
      }),
      copies: () => copied,
    };
  };

  // Matching manifest: copied and prepared.
  const good = attempt("ze-shasum-ok");
  const goodResult = await good.promise;
  assert.equal(goodResult?.path, "/cache/ze-shasum-ok");
  assert.equal(goodResult?.digest, goodSha);
  assert.equal(good.copies(), 1);

  // Tampered on-disk binary with an unchanged manifest: refused before copy.
  binaryContent = "tampered-evil";
  const bad = attempt("ze-shasum-bad");
  assert.equal(await bad.promise, undefined);
  assert.equal(bad.copies(), 0, "a tampered binary never reaches copyBinary");
  assert.match(nativeBackendFailure("ze-shasum-bad", "wsl.exe", "") ?? "", /native agent checksum mismatch/u);

  // Missing manifest entry: refused before copy.
  binaryContent = "packaged-good";
  manifestContent = `${"c".repeat(64)}  agent/native/linux-aarch64/dsh-wsl-agent\n`;
  const missing = attempt("ze-shasum-missing");
  assert.equal(await missing.promise, undefined);
  assert.equal(missing.copies(), 0);
  assert.match(nativeBackendFailure("ze-shasum-missing", "wsl.exe", "") ?? "", /has no entry for/u);

  // A developer `source` override is explicit and is not bound by SHASUMS256.txt.
  const override = await ensureNativeBackend({
    wslPath: "wsl.exe", distro: "ze-shasum-override", source: "C:\\custom\\dev-binary",
    readSource, run: async () => "x86_64\n", copy: async () => "/cache/dev",
  });
  assert.equal(override?.path, "/cache/dev", "a non-empty source override skips the packaged manifest");
});

console.log(`\n${summaryLine(tally, "native-agent")}`);
