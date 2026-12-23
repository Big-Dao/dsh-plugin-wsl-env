/**
 * Host-side plumbing for the optional native in-distro agent (ADR 0002).
 *
 * The shell agent is the shipped peer. This module is the opt-in path that
 * lets the host run the native binary instead, for the session runtime
 * and shared reader:
 *
 *   1. read the binary from a host path (`DSH_WSL_AGENT_NATIVE`);
 *   2. sha256 it and refuse an architecture the binary was not built for;
 *   3. stream it into `~/.local/lib/dsh-wsl/agent/<sha>/dsh-wsl-agent` inside the
 *      distro, chmod 0755, and verify the distro-side digest;
 *   4. hand the resulting Linux path to the session-runtime factory.
 *
 * The binary is never executed from `/mnt/c` (DrvFs is often `noexec`), and a
 * failed copy falls back to the shell agent — this module never throws to the
 * command path.
 *
 * A prepared backend is remembered; a failed preparation is not. It describes
 * the machine as it is at that moment (a distro still starting, a cache
 * directory not executable yet), and remembering it would keep the shell
 * agent on a distro whose native binary works the moment the user fixes it —
 * without the app restart nothing tells them to take. The reason of the last
 * failure is kept for {@link nativeBackendFailure}, so a diagnosis can say
 * why the reads run on the shell agent.
 *
 * This is a TypeScript source built to `lib/native-agent.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/native-agent
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pinnedWindowsEnv } from "./agent.js";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { runCapture } from "./wsl.js";

/** The host environment variable naming the native binary to opt in. */
export const NATIVE_AGENT_ENV = "DSH_WSL_AGENT_NATIVE";

/** Distro `uname -m` values mapped to the packaged directory names. */
const ARCHS = new Map<string, string>([
  ["x86_64", "x86_64"],
  ["amd64", "x86_64"],
  ["aarch64", "aarch64"],
  ["arm64", "aarch64"],
]);

/**
 * Parse a `sha256sum` manifest into `{ path: lowercase sha256 }`.
 * Blank lines and `#` comments are ignored; any other line that does not
 * match `<64 lowercase hex>[space or tab][*]<path>` fails closed — a corrupt
 * manifest must never silently turn into an empty allow-list.
 *
 * @param text - the manifest text (`SHASUMS256.txt`).
 * @returns the map from manifest path to expected sha256 hex digest.
 */
export function parseNativeShasums(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trimEnd();
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    const match = /^([0-9a-f]{64})[ \t]+\*?([^\s\x00-\x1f]+)$/u.exec(line);
    if (match === null || match[2] === undefined) throw new Error(`malformed SHASUMS256 line: ${JSON.stringify(line)}`);
    entries.set(match[2], match[1] ?? "");
  }
  return entries;
}

/** The plugin package root: `lib/native-agent.js` -> `<root>`. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The in-distro copy/verify script. The digest is embedded so `sh` needs no
 * second argument and the cache path is derived from the content; stdout is
 * the final Linux path the session runtime should execute.
 *
 * The binary lands OUTSIDE `~/.cache`: that directory is a one-click writable
 * root, and a confined command that could rewrite the cached agent (and its
 * self-reported digest) would run unsandboxed on the next resident start.
 * The write goes to a private temp file, is verified and trial-executed, and
 * only then is moved into place — a mismatched, partial or unexecutable file
 * never becomes the cache entry.
 *
 * @param digest - lowercase hex sha256 of the binary.
 * @returns the `sh -c` body (binary on stdin).
 */
export function nativeCacheScript(digest: string): string {
  if (!/^[0-9a-f]{64}$/u.test(digest)) throw new Error("native agent digest must be 64 lowercase hex characters");
  return [
    "set -e",
    "umask 077",
    ...homeSubpathSymlinkGuardLines("dsh_owned_cache", [".local", "lib", "dsh-wsl", "agent", digest], "dsh-native-agent-cache"),
    `dir="$HOME/.local/lib/dsh-wsl/agent/${digest}"`,
    'target="$dir/dsh-wsl-agent"',
    // A live session already runs this exact binary; rewriting it would fail
    // with ETXTBSY. A valid cache is the same verified artifact, so reuse it.
    `if [ -x "$target" ] && [ "$(sha256sum "$target" | cut -d' ' -f1)" = "${digest}" ]; then printf '%s' "$target"; exit 0; fi`,
    'mkdir -p "$dir"',
    // The payload lands as a NON-executable temp file first; it is verified
    // before anything could run it, and a failed verify removes it.
    'tmp="$dir/.incoming.$$"',
    'trap \'rm -f -- "$tmp"\' EXIT',
    'cat > "$tmp"',
    "got=$(sha256sum \"$tmp\" | cut -d' ' -f1)",
    `[ "$got" = "${digest}" ] || { echo digest-mismatch >&2; exit 1; }`,
    'chmod 0700 "$tmp"',
    // Trial-run BEFORE moving into place: an unexecutable binary (wrong arch,
    // missing loader) must never become "$target" or satisfy a warm cache. On
    // failure the EXIT trap still removes "$tmp".
    '"$tmp" </dev/null >/dev/null 2>&1 || { echo cannot-execute >&2; exit 1; }',
    'mv -f -- "$tmp" "$target"',
    'trap - EXIT',
    'printf "%s" "$target"',
  ].join("\n");
}

/** The injectable edges. */
interface NativeBackendOptions {
  /** The `wsl.exe` path. */
  wslPath: string;
  /** The distro. */
  distro: string;
  /**
   * The host path override (the development variable); empty resolves the
   * packaged binary for the distro's architecture.
   */
  source: string;
  /** The plugin package root; tests and non-standard layouts substitute it. */
  packageRoot?: string;
  /** Read the binary (tests substitute). */
  readSource?: (path: string) => Promise<Buffer>;
  /** Run a host command and return stdout (tests substitute). */
  run?: (argv: string[]) => Promise<string>;
  /** Copy the binary and return the Linux path (tests substitute). */
  copy?: (script: string, binary: Buffer) => Promise<string>;
}

/** A prepared native binary: its in-distro path and the sha256 of its bytes. */
interface NativeBackendResult {
  /** The Linux path the session runtime spawns. */
  path: string;
  /** Lowercase hex sha256; the agent's HELLO digest must match it. */
  digest: string;
}

/**
 * Copy the binary into the distro and verify it. A success is cached per
 * `(wslPath, distro, source, packageRoot)` for the process, and callers that
 * arrive while one is in flight share it. A failure answers `undefined` to
 * its callers and is then forgotten — the next call tries again — but its
 * reason is kept for {@link nativeBackendFailure}.
 *
 * @param options - the transport, distro, source and injectables.
 * @returns the Linux binary path and digest, or undefined when unusable.
 */
export async function ensureNativeBackend({
  wslPath,
  distro,
  source,
  packageRoot = PACKAGE_ROOT,
  readSource = readFile,
  run = (argv) => runCapture(argv),
  copy,
}: NativeBackendOptions): Promise<NativeBackendResult | undefined> {
  const key = nativeCacheKey(wslPath, distro, source, packageRoot);
  const cached = NATIVE_CACHE.get(key);
  if (cached !== undefined) return cached;
  const pending = (async () => {
    const arch = (await run([wslPath, "-d", distro, "--exec", "uname", "-m"])).trim();
    const normalized = ARCHS.get(arch);
    if (normalized === undefined) {
      // Deterministic for the distro, so it stays cached — and it is the one
      // failure the user cannot fix, which is why its reason says so.
      NATIVE_FAILURES.set(key, `the distro reports the architecture "${arch}", for which no native agent is packaged (x86_64 and aarch64 are)`);
      return undefined;
    }
    const relativeBinary = `agent/native/linux-${normalized}/dsh-wsl-agent`;
    const hostPath = source.length > 0 ? source : join(packageRoot, "agent", "native", `linux-${normalized}`, "dsh-wsl-agent");
    const binary = await readSource(hostPath);
    const digest = createHash("sha256").update(binary).digest("hex");
    if (source.length === 0) {
      // The built-in binary must match the release-time manifest shipped beside
      // it (#170 item 4): otherwise a tampered file on disk is only hashed and
      // then faithfully copied into every distro. A non-empty `source` override
      // is the developer's explicit binary and is not bound by that manifest.
      const manifestPath = join(packageRoot, "agent", "native", "SHASUMS256.txt");
      const manifest = await readSource(manifestPath);
      const expected = parseNativeShasums(manifest.toString("utf8")).get(relativeBinary);
      if (expected === undefined) throw new Error(`native agent checksum manifest has no entry for ${relativeBinary}`);
      if (digest !== expected) throw new Error(`native agent checksum mismatch for ${relativeBinary}: expected ${expected}, got ${digest}`);
    }
    const install = copy ?? ((script, bytes) => copyBinary(wslPath, distro, script, bytes));
    const path = await install(nativeCacheScript(digest), binary);
    if (path.length === 0) {
      NATIVE_FAILURES.set(key, "the copy/verify script printed no cache path");
      // Not a verdict about the distro: the entry leaves the cache once the
      // caller has read this attempt, so the next start tries again.
      queueMicrotask(() => {
        if (NATIVE_CACHE.get(key) === pending) NATIVE_CACHE.delete(key);
      });
      return undefined;
    }
    NATIVE_FAILURES.delete(key);
    return { path, digest };
  })().catch((error: unknown) => {
    // Not a verdict: the entry leaves the cache, so the next start tries
    // again. Only the reason stays.
    NATIVE_FAILURES.set(key, error instanceof Error ? error.message : String(error));
    NATIVE_CACHE.delete(key);
    return undefined;
  });
  NATIVE_CACHE.set(key, pending);
  return pending;
}

/** The per-process cache: a preparation in flight, or one that succeeded. */
const NATIVE_CACHE = new Map<string, Promise<NativeBackendResult | undefined>>();

/** Why the last preparation of a cache key failed, until one succeeds. */
const NATIVE_FAILURES = new Map<string, string>();

/** The cache key of one `(wslPath, distro, source, packageRoot)`. */
const nativeCacheKey = (wslPath: string, distro: string, source: string, packageRoot = PACKAGE_ROOT): string =>
  `${wslPath}\u0000${distro}\u0000${source}\u0000${packageRoot}`;

/**
 * Why the native agent could not be prepared for a distro, for a diagnosis.
 * The reads fall back to the shell agent either way; this says why they did.
 *
 * @param distro - the distro.
 * @param wslPath - the `wsl.exe` the preparation used.
 * @param source - the host-path override the preparation used.
 * @returns the last failure's reason, or undefined while none is recorded
 *   (never attempted, or the last attempt succeeded).
 */
export function nativeBackendFailure(distro: string, wslPath = "wsl.exe", source = process.env[NATIVE_AGENT_ENV] ?? ""): string | undefined {
  return NATIVE_FAILURES.get(nativeCacheKey(wslPath, distro, source));
}

/**
 * Forget the cache and the recorded failures; tests only.
 */
export function clearNativeBackendCache(): void {
  NATIVE_CACHE.clear();
  NATIVE_FAILURES.clear();
}

/** How long the copy/verify round trip may take before it is abandoned. */
const COPY_TIMEOUT_MS = 120_000;

/**
 * Stream the binary to the distro on stdin, run the copy/verify script and
 * return its stdout (the cache path).
 *
 * Exported for its regression check; the copy path is injectable in
 * {@link ensureNativeBackend}.
 *
 * @param wslPath - the `wsl.exe` path.
 * @param distro - the distro.
 * @param script - the copy/verify script.
 * @param binary - the binary bytes.
 * @returns the Linux path printed by the script.
 */
export function copyBinary(wslPath: string, distro: string, script: string, binary: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(wslPath, ["-d", distro, "--exec", "sh", "-c", script, "sh"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: pinnedWindowsEnv(process.env),
    });
    // A wedged `wsl.exe` would otherwise hang every waiter for good.
    const deadline = setTimeout(() => {
      child.kill();
      reject(new Error(`native agent copy did not finish within ${COPY_TIMEOUT_MS}ms`));
    }, COPY_TIMEOUT_MS);
    deadline.unref();
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(deadline);
      reject(error);
    });
    // 'close', not 'exit': after 'exit' the stdio pipes can still hold the
    // script's final stdout path or stderr diagnostics. Resolving on 'exit'
    // read an empty path; rejecting on 'exit' lost the stderr reason.
    child.on("close", (code) => {
      clearTimeout(deadline);
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || `native agent copy exited with ${code}`));
    });
    // The script prints the cached path and exits WITHOUT reading stdin when
    // the in-distro digest already matches. On Windows, finishing the binary
    // write against that closed pipe surfaces as `write EOF` on stdin, and an
    // unhandled stream error would take down the host process. The exit code
    // and stdout above already decide the result, so absorb the write error.
    child.stdin?.on("error", () => {});
    try {
      child.stdin?.end(binary);
    } catch {
      // A pipe that is already gone is the same warm-cache case.
    }
  });
}

/** The session runtime's agent backend, from `wsl-shell.agentBackend`. */
export type AgentBackend = "auto" | "native" | "shell";

/** The process-wide mode; the shell executor's constructor owns it. */
let backend: AgentBackend = "auto";

/**
 * Record the selected backend. The session runtime is shared by the shell and
 * filesystem providers, so this one process-wide value is what both read when
 * they prepare their runtime; it is set from the `wsl-shell` config.
 *
 * @param mode - the selected backend.
 */
export function configureAgentBackend(mode: AgentBackend): void {
  backend = mode;
}

/** @returns the configured backend (for diagnostics and tests). */
export function configuredAgentBackend(): AgentBackend {
  return backend;
}

/**
 * Select the native binary for a distro when the backend allows it.
 *
 * - `shell`: clear any native entry and use the shipped shell agent.
 * - `auto`: use the native binary when a source exists and copy/verify
 *   succeeds; otherwise stay on the shell agent.
 * - `native`: same preparation, but a missing source or a failed preparation
 *   throws a remedy instead of silently falling back.
 *
 * The source is the development override `DSH_WSL_AGENT_NATIVE`; the packaged
 * per-arch binary will be added by the packaging task and preferred over it.
 *
 * @param options - the transport, distro, setter and injectable prepare step.
 */
export async function ensureNativeSessionAgent({
  wslPath,
  distro,
  setNative,
  ensure = ensureNativeBackend,
}: {
  /** The `wsl.exe` path. */
  wslPath: string;
  /** The resolved distro. */
  distro: string;
  /** Store (or clear, with an empty path) the distro's native entrypoint for one transport. */
  setNative: (distro: string, path: string, digest: string, wslPath: string) => void;
  /** Prepare the binary; tests substitute. */
  ensure?: (options: NativeBackendOptions) => Promise<NativeBackendResult | undefined>;
}): Promise<void> {
  if (backend === "shell") {
    setNative(distro, "", "", wslPath);
    return;
  }
  const result = await ensure({ wslPath, distro, source: process.env[NATIVE_AGENT_ENV] ?? "" });
  if (result === undefined) {
    if (backend === "native") {
      throw new Error(`dsh-plugin-wsl-env: agentBackend: "native" could not prepare a native binary: the packaged binary for this architecture is missing or failed the copy/digest/execute check, and ${NATIVE_AGENT_ENV} is unset or unusable; set a valid ${NATIVE_AGENT_ENV}, or use "auto"/"shell".`);
    }
    return;
  }
  setNative(distro, result.path, result.digest, wslPath);
}
