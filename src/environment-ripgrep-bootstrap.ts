/**
 * Distro ripgrep probing (`>= 14.0.0`) and managed `@vscode/ripgrep-<target>`
 * bootstrap: upstream-pinned package integrity (SHA-512 SRI) and executable
 * SHA-256 checks, bounded tarball download, staged member extraction and
 * atomic publish in the distro's owned cache.
 *
 * This is a TypeScript source built to `lib/environment-ripgrep-bootstrap.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-ripgrep-bootstrap
 */

import { createHash } from "node:crypto";
import { BOOTSTRAP_RELEASES } from "@deepseek-ai/dsh-exec-host/bootstrap-releases";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { DEFAULT_WSL_PATH, raceProbeAbort, runCapture } from "./wsl.js";
import {
  DIGEST_RE,
  copyStdinToDistro,
  fetchArchiveBytes,
  managedStageRootLines,
  publishManagedStageLines,
  runDistroShellScript,
  runSingleFlight,
  shellQuote,
  wslCommand,
} from "./environment-installer-primitives.js";
import { ensuredRipgreps, managedRipgrepInstalls, resolvedRipgreps } from "./environment-install-caches.js";

/** The pinned ripgrep package release the managed bootstrap installs. */
export const MANAGED_RIPGREP_VERSION = BOOTSTRAP_RELEASES[1].version;

/** Extract the pinned ripgrep member without `tar`, for minimal distros that ship python3 only. */
const RIPGREP_PYTHON_TAR_EXTRACT: readonly string[] = [
  "import os, sys, tarfile",
  "archive, dest, member = sys.argv[1], sys.argv[2], sys.argv[3]",
  'with tarfile.open(archive, "r:gz") as tf:',
  "    try:",
  "        entry = tf.getmember(member)",
  "    except KeyError:",
  "        sys.exit(1)",
  "    if not entry.isfile():",
  "        sys.exit(1)",
  "    target = os.path.join(dest, member)",
  "    os.makedirs(os.path.dirname(target), exist_ok=True)",
  "    source = tf.extractfile(entry)",
  "    if source is None:",
  "        sys.exit(1)",
  '    with open(target, "wb") as out:',
  "        while True:",
  "            chunk = source.read(1024 * 1024)",
  "            if not chunk:",
  "                break",
  "            out.write(chunk)",
];

/** One pinned `@vscode/ripgrep-<target>` package the managed bootstrap installs. */
export interface ManagedRipgrepBuild {
  readonly version: string;
  readonly target: string;
  readonly package: string;
  readonly integrity: string;
  readonly member: string;
  readonly executableSha256: string;
}

/** Largest ripgrep tarball accepted from the registry. */
export const RIPGREP_TARBALL_MAX_BYTES = 64 * 1024 * 1024;

/** Whether a `rg --version` output reports ripgrep 14.0.0 or later. */
export function isSupportedRipgrepVersion(output: string): boolean {
  const line = String(output ?? "").split(/\r?\n/u).find((entry) => entry.trim().length > 0)?.trim() ?? "";
  const match = /^ripgrep\s+(\d+)\.(\d+)\.(\d+)/u.exec(line);
  if (match === null) return false;
  return Number(match[1]) >= 14;
}

/**
 * Select the pinned `@vscode/ripgrep-<arch>` package for a distro architecture.
 *
 * @param arch - `uname -m` output.
 * @returns the pinned package build.
 * @throws {RangeError} when the pinned release has no Linux build for this architecture.
 */
export function managedRipgrepBuildForArch(arch: string): ManagedRipgrepBuild {
  const normalized = arch.trim().toLowerCase();
  const target = normalized === "x86_64" || normalized === "amd64"
    ? "linux-x64"
    : normalized === "aarch64" || normalized === "arm64"
      ? "linux-arm64"
      : normalized === "armv7l" || normalized === "armv8l" || normalized === "arm"
        ? "linux-arm"
        : normalized === "i386" || normalized === "i486" || normalized === "i586" || normalized === "i686"
          ? "linux-ia32"
          : normalized === "riscv64"
            ? "linux-riscv64"
            : normalized === "s390x"
              ? "linux-s390x"
              : undefined;
  if (target === undefined) {
    throw new RangeError(
      `environment-wsl: no managed ripgrep build for distro architecture "${arch || "unknown"}"; ` +
        "install ripgrep 14.0.0 or later, set ripgrepPath, or set bootstrapRipgrep: false.",
    );
  }
  const release = BOOTSTRAP_RELEASES[1];
  const build = release.builds.find((candidate) => candidate.target === target);
  const artifact = build?.artifact;
  if (artifact === undefined || artifact.source !== "npm" || artifact.format !== "tar.gz") {
    throw new RangeError(
      `environment-wsl: the pinned execution-host release names no ripgrep ${target} package; ` +
        "install ripgrep 14.0.0 or later, set ripgrepPath, or set bootstrapRipgrep: false.",
    );
  }
  return {
    version: release.version,
    target,
    package: artifact.package,
    integrity: artifact.integrity,
    member: artifact.member,
    executableSha256: artifact.executableSha256,
  };
}

function assertManagedRipgrepBuild(build: ManagedRipgrepBuild): void {
  if (!/^\d+\.\d+\.\d+$/u.test(build.version)) throw new RangeError(`Invalid ripgrep package version "${build.version}".`);
  if (!/^[A-Za-z0-9._-]+$/u.test(build.target)) throw new RangeError(`Invalid ripgrep target "${build.target}".`);
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(build.package)) {
    throw new RangeError(`Invalid ripgrep package name "${build.package}".`);
  }
  if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(build.integrity)) throw new RangeError(`Invalid ripgrep integrity "${build.integrity}".`);
  if (!DIGEST_RE.test(build.executableSha256)) throw new RangeError(`Invalid ripgrep executable sha256 "${build.executableSha256}".`);
  if (build.member !== "package/bin/rg") throw new RangeError(`Invalid ripgrep member path "${build.member}".`);
}

function managedRipgrepCacheLines(build: ManagedRipgrepBuild): { lines: string[]; dir: string } {
  assertManagedRipgrepBuild(build);
  const guard = homeSubpathSymlinkGuardLines(
    "dsh_owned_cache",
    [".cache", "dsh-wsl", "environment", "ripgrep", build.version, build.target],
    "dsh-managed-ripgrep-cache",
  );
  return { lines: guard, dir: 'dir="$dsh_owned_cache"' };
}

/** Registry URL for one pinned ripgrep package tarball. */
export function managedRipgrepDownloadUrl(build: ManagedRipgrepBuild, source = "https://registry.npmjs.org"): string {
  assertManagedRipgrepBuild(build);
  const slash = build.package.lastIndexOf("/");
  const unscoped = slash < 0 ? build.package : build.package.slice(slash + 1);
  return `${source.replace(/\/+$/u, "")}/${build.package}/-/${unscoped}-${build.version}.tgz`;
}

/** Cheap no-network check for an already verified managed ripgrep in the distro. */
export function managedRipgrepCheckScript(build: ManagedRipgrepBuild): string {
  const { lines, dir } = managedRipgrepCacheLines(build);
  return [
    ...lines,
    dir,
    'target="$dir/rg"',
    `if [ -x "$target" ] && [ "$(cat "$dir/executable.sha256" 2>/dev/null || true)" = "${build.executableSha256}" ] && "$target" --version >/dev/null 2>&1; then printf '%s' "$target"; fi`,
  ].join("\n");
}

/** Distro-side verifier and installer script expecting the pinned tarball on stdin. */
export function managedRipgrepUploadScript(build: ManagedRipgrepBuild): string {
  const { lines, dir } = managedRipgrepCacheLines(build);
  return [
    "set -e",
    "umask 077",
    ...lines,
    dir,
    'parent=$(dirname "$dir")',
    'target="$dir/rg"',
    "rg_ready() {",
    '  [ -x "$dir/rg" ] || return 1',
    `  [ "$(cat "$dir/executable.sha256" 2>/dev/null || true)" = "${build.executableSha256}" ] || return 1`,
    '  "$dir/rg" --version >/dev/null 2>&1',
    "}",
    'if rg_ready; then printf \'%s\' "$target"; exit 0; fi',
    'command -v tar >/dev/null 2>&1 || { echo "environment-wsl: tar is required to install managed ripgrep; install tar or set ripgrepPath" >&2; exit 1; }',
    'command -v sha256sum >/dev/null 2>&1 || { echo "environment-wsl: sha256sum is required to verify managed ripgrep" >&2; exit 1; }',
    ...managedStageRootLines(`.ripgrep-${build.version}-${build.target}`),
    'tmp="$stage_root/archive.tgz"',
    'extract="$stage_root/extract"',
    'out="$stage_root/out"',
    'mkdir -p "$extract" "$out"',
    'cat > "$tmp"',
    'if command -v tar >/dev/null 2>&1; then',
    `  tar -xzf "$tmp" -C "$extract" ${shellQuote(build.member)}`,
    'elif command -v python3 >/dev/null 2>&1; then',
    `python3 - "$tmp" "$extract" ${shellQuote(build.member)} <<'DSH_RG_PY'`,
    ...RIPGREP_PYTHON_TAR_EXTRACT,
    'DSH_RG_PY',
    'else',
    '  echo "environment-wsl: tar or python3 is required to extract the managed ripgrep archive; install one or set ripgrepPath" >&2',
    '  exit 1',
    'fi',
    `member="$extract/${build.member}"`,
    '[ -f "$member" ] || { echo "environment-wsl: staged ripgrep archive did not contain the pinned member" >&2; exit 1; }',
    'got=$(sha256sum "$member" | cut -d\' \' -f1)',
    `[ "$got" = "${build.executableSha256}" ] || { echo digest-mismatch >&2; exit 1; }`,
    'mv "$member" "$out/rg"',
    'chmod 0755 "$out/rg"',
    '"$out/rg" --version >/dev/null 2>&1 || { echo "environment-wsl: staged ripgrep failed its --version probe" >&2; exit 1; }',
    `printf '%s\\n' "${build.executableSha256}" > "$out/executable.sha256"`,
    ...publishManagedStageLines(`.ripgrep-${build.version}-${build.target}`, "out"),
  ].join("\n");
}

/** Options for {@link installManagedRipgrep}. */
export interface InstallManagedRipgrepOptions {
  distro: string;
  wslPath?: string;
  /** Registry base; default `https://registry.npmjs.org`. */
  source?: string;
  signal?: AbortSignal;
  arch?: string;
  build?: ManagedRipgrepBuild;
  runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
  copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
}

/**
 * Download the pinned ripgrep tarball on the host, verify its SHA-512 SRI
 * integrity, stream it into the distro's owned cache, and verify the extracted
 * executable's SHA-256 and `--version` before atomically publishing it.
 */
export function installManagedRipgrep(options: InstallManagedRipgrepOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://registry.npmjs.org";
  const buildTag = options.build !== undefined
    ? `${options.build.version}/${options.build.target}/${options.build.executableSha256}`
    : `auto/${options.arch ?? ""}`;
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000ripgrep\u0000${buildTag}\u0000${source}`;
  return runSingleFlight(managedRipgrepInstalls, cacheKey, options.signal, () => installManagedRipgrepOnce({ ...options, signal: undefined }));
}

async function installManagedRipgrepOnce(options: InstallManagedRipgrepOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://registry.npmjs.org";
  const runShell = options.runShell ?? ((script: string, signal?: AbortSignal) => runDistroShellScript(wslPath, options.distro, script, signal));
  const arch = options.arch ?? (await runShell("uname -m", options.signal)).trim();
  const build = options.build ?? managedRipgrepBuildForArch(arch);
  assertManagedRipgrepBuild(build);
  try {
    const cached = (await runShell(managedRipgrepCheckScript(build), options.signal)).trim();
    if (cached.length > 0) return cached;
  } catch (error) {
    if (options.signal?.aborted) throw error;
  }
  const url = managedRipgrepDownloadUrl(build, source);
  const fetchBytes = options.fetchBytes ?? ((target: string, signal?: AbortSignal) => fetchArchiveBytes(target, { signal, maxBytes: RIPGREP_TARBALL_MAX_BYTES }));
  const copyArchive = options.copyArchive
    ?? ((script: string, bytes: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, script, bytes, signal));
  let bytes: Buffer;
  try {
    bytes = await fetchBytes(url, options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`environment-wsl: could not download managed ripgrep ${build.version} (${build.target}) from ${url}: ${detail}`);
  }
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (actual !== build.integrity) {
    throw new Error(`environment-wsl: ripgrep tarball integrity mismatch for ${url}: expected ${build.integrity}, found ${actual}`);
  }
  let installed: string;
  try {
    installed = (await copyArchive(managedRipgrepUploadScript(build), bytes, options.signal)).trim();
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`environment-wsl: could not install managed ripgrep ${build.version} (${build.target}) in distro "${options.distro || "default"}": ${detail}`);
  }
  if (installed.length === 0) throw new Error("environment-wsl: the ripgrep installer returned an empty path");
  return installed;
}

/** Options for {@link resolveDistroRipgrep}. */
export interface ResolveRipgrepOptions {
  /** Target WSL distro name. */
  distro: string;
  /** `wsl.exe` path or `.mjs` test seam. */
  wslPath?: string;
  /** Optional explicit ripgrep path or command name inside the distro. */
  ripgrepPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Injectable runner (tests substitute). */
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}

/**
 * Probe an in-distro ripgrep executable and verify `rg --version` >= 14.0.0.
 * A missing/incompatible default `rg` returns undefined; an explicitly
 * configured absolute path that cannot be verified throws.
 */
export async function resolveDistroRipgrep(options: ResolveRipgrepOptions): Promise<string | undefined> {
  const configured = options.ripgrepPath?.trim() ?? "";
  const explicitPath = configured.startsWith("/") ? configured : undefined;
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const target = configured.length > 0 ? configured : "rg";
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000${target}`;
  const customRun = options.run !== undefined;
  if (explicitPath === undefined && !customRun) {
    const cached = resolvedRipgreps.get(cacheKey);
    if (cached !== undefined) return raceProbeAbort(cached, options.signal);
  }
  const runner = options.run ?? ((argv: string[], signal?: AbortSignal) => runCapture(argv, signal));
  const probeArgv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "--exec",
    "sh",
    "-c",
    'if [ -x "$1" ]; then p="$1"; else p=$(command -v "$1" 2>/dev/null) || exit 0; fi\n'
      + '[ -n "$p" ] && [ -x "$p" ] || exit 0\n'
      + 'v=$("$p" --version 2>/dev/null | head -n 1) || exit 0\n'
      + 'printf "%s\\n%s\\n" "$p" "$v"',
    "sh",
    target,
  ];
  // Shared by concurrent callers: the first one's cancellation must not
  // kill the probe under the others.
  const pending = runner(probeArgv)
    .then((raw) => {
      const lines = raw.split(/\r?\n/u);
      const path = lines[0]?.trim() ?? "";
      const version = lines[1]?.trim() ?? "";
      if (!path.startsWith("/") || !isSupportedRipgrepVersion(version)) return undefined;
      return path;
    })
    .catch(() => undefined);
  if (explicitPath !== undefined) {
    const verified = await raceProbeAbort(pending, options.signal);
    if (verified === undefined) {
      throw new Error(
        `environment-wsl: configured ripgrep path "${configured}" is missing, not executable, or not ripgrep 14.0.0+ inside distro "${options.distro || "default"}"`,
      );
    }
    return verified;
  }
  if (!customRun) {
    resolvedRipgreps.set(cacheKey, pending);
    void pending.then((resolved) => {
      if (resolved === undefined && resolvedRipgreps.get(cacheKey) === pending) {
        resolvedRipgreps.delete(cacheKey);
      }
    });
  }
  return raceProbeAbort(pending, options.signal);
}

/** Options for {@link ensureDistroRipgrep}. */
export interface EnsureDistroRipgrepOptions extends ResolveRipgrepOptions {
  /** Install the pinned ripgrep package when no compatible system `rg` exists; default true. */
  bootstrap?: boolean;
  /** Registry base for the pinned ripgrep package; default `https://registry.npmjs.org`. */
  source?: string;
  arch?: string;
  runShell?: InstallManagedRipgrepOptions["runShell"];
  copyArchive?: InstallManagedRipgrepOptions["copyArchive"];
  fetchBytes?: InstallManagedRipgrepOptions["fetchBytes"];
  /** Override the managed install (tests). */
  install?: (signal?: AbortSignal) => Promise<string>;
}

/**
 * Ensure a distro has a compatible ripgrep for the daemon `--ripgrep` flag:
 * reuse a system/explicit executable only after verifying `rg --version >=
 * 14.0.0`; otherwise install the pinned package with SHA-512/SHA-256
 * verification (unless `bootstrap` is false).
 */
export async function ensureDistroRipgrep(options: EnsureDistroRipgrepOptions): Promise<string | undefined> {
  const found = await resolveDistroRipgrep(options);
  if (found !== undefined) return found;
  if (options.bootstrap === false) return undefined;
  const configured = options.ripgrepPath?.trim() ?? "";
  const custom = options.install !== undefined || options.runShell !== undefined
    || options.copyArchive !== undefined || options.fetchBytes !== undefined || options.run !== undefined;
  const cacheKey = `${options.wslPath ?? DEFAULT_WSL_PATH}\u0000${options.distro}\u0000${configured}\u0000${options.source ?? "https://registry.npmjs.org"}`;
  if (!custom) {
    const cached = ensuredRipgreps.get(cacheKey);
    if (cached !== undefined) return raceProbeAbort(cached, options.signal);
  }
  const install = options.install
    ?? ((signal?: AbortSignal) => installManagedRipgrep({
      distro: options.distro,
      wslPath: options.wslPath,
      source: options.source,
      arch: options.arch,
      runShell: options.runShell,
      copyArchive: options.copyArchive,
      fetchBytes: options.fetchBytes,
      signal,
    }));
  const pending = install(options.signal).then((managed) => {
    if (managed.trim().length === 0) throw new Error("environment-wsl: the managed ripgrep installer returned an empty path");
    return managed.trim();
  });
  if (!custom) {
    ensuredRipgreps.set(cacheKey, pending);
    pending.catch(() => {
      if (ensuredRipgreps.get(cacheKey) === pending) ensuredRipgreps.delete(cacheKey);
    });
  }
  try {
    return await raceProbeAbort(pending, options.signal);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `environment-wsl: distro "${options.distro || "default"}" has no usable ripgrep (>= 14.0.0) and the managed ripgrep bootstrap failed: ${detail}. ` +
        "Install ripgrep 14.0.0+ manually, set ripgrepPath, or set bootstrapRipgrep: false.",
    );
  }
}
