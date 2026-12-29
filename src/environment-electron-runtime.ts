/**
 * Linux Electron Node-mode runtime provisioning and verification: pinned
 * archive selection, staged ZIP extraction and SHA-256 publication, host
 * download with streaming progress into the distro cache, opt-in root package
 * installation for shared libraries and ZIP extractors, and Host V8 build
 * compatibility verification.
 *
 * Peer-free (`isSupportedDaemonNode` comes from `environment-daemon-stage.ts`).
 *
 * This is a TypeScript source built to `lib/environment-electron-runtime.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-electron-runtime
 */

import { createHash } from "node:crypto";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { DEFAULT_WSL_PATH, runCapture } from "./wsl.js";
import { DAEMON_NODE_RANGE, isSupportedDaemonNode } from "./environment-daemon-stage.js";
import {
  DIGEST_RE,
  FETCH_TIMEOUT_MS,
  copyStdinToDistro,
  fetchArchiveBytes,
  managedStageRootLines,
  publishManagedStageLines,
  runDistroShellScript,
  runSingleFlight,
  wslCommand,
} from "./environment-installer-primitives.js";
import { managedElectronInstalls } from "./environment-install-caches.js";
import type { RuntimePreparationEvent } from "./environment-diagnostics.js";

/** Execution runtime that hosts the WSL daemon process. */
export type DaemonRuntime = "node" | "electron";

/** Official GitHub Electron release download base used when no mirror is configured. */
export const DEFAULT_ELECTRON_DOWNLOAD_SOURCE = "https://github.com/electron/electron/releases/download";

/** Known official Electron Linux archives with V8 15.2.124.45-electron.0 (DSH Electron 44.11.5). */
const PINNED_ELECTRON_SHA256: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "44.11.5": {
    "linux-x64": "765b846228245704d7796aaa8621b753cc5bbb9aec8d7ccd32c5fc268aa0348a",
    "linux-arm64": "0bf637f2cecbd000a158d25b956b7982e30fd720a7537084f024a1a367f6cb11",
  },
};

/** One official Electron Linux archive used as the Linux daemon runtime. */
export interface ManagedElectronBuild {
  readonly version: string;
  readonly target: "linux-x64" | "linux-arm64";
  readonly sha256: string;
}

/**
 * Select the pinned Linux Electron archive for the distro architecture.
 * Electron's Node mode uses the same V8 build as the Desktop Host, so
 * `node:v8` exec-host frames stay compatible across Windows and Linux.
 *
 * @param arch - `uname -m` output.
 * @param version - Electron version; empty uses the Host's Electron version.
 * @param sha256 - optional explicit checksum for a non-pinned version/target.
 * @returns archive identity.
 */
export function managedElectronBuildForArch(
  arch: string,
  version = "",
  sha256 = "",
): ManagedElectronBuild {
  const normalized = arch.trim().toLowerCase();
  const target = normalized === "x86_64" || normalized === "amd64"
    ? "linux-x64"
    : normalized === "aarch64" || normalized === "arm64"
      ? "linux-arm64"
      : undefined;
  if (target === undefined) throw new RangeError(`environment-wsl: Electron runtime is not available for architecture "${arch || "unknown"}"`);
  const resolvedVersion = version.trim() || String(process.versions.electron ?? "").trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(resolvedVersion)) {
    throw new RangeError(`environment-wsl: electronVersion must be an Electron release version when daemonRuntime is "electron" (Host Electron: ${JSON.stringify(process.versions.electron ?? null)})`);
  }
  const pinned = sha256.trim() || PINNED_ELECTRON_SHA256[resolvedVersion]?.[target] || "";
  if (!DIGEST_RE.test(pinned)) {
    throw new RangeError(`environment-wsl: no pinned Electron ${resolvedVersion} ${target} checksum is known; set electronSha256 from the official SHASUMS256.txt`);
  }
  return { version: resolvedVersion, target, sha256: pinned };
}

/** Official Electron release archive URL for one build. */
export function managedElectronDownloadUrl(build: ManagedElectronBuild, source = DEFAULT_ELECTRON_DOWNLOAD_SOURCE): string {
  return `${source.replace(/\/+$/u, "")}/v${build.version}/electron-v${build.version}-${build.target}.zip`;
}

/**
 * Perl fallback for distros without `unzip` (a fresh Debian has Perl's
 * IO::Uncompress::Unzip but no zip command). It validates entry names and
 * extracts with user-only-safe modes; the Electron binary is chmodded by the
 * caller afterwards.
 */
const PERL_UNZIP_SCRIPT = String.raw`use strict; use warnings; use IO::Uncompress::Unzip qw($UnzipError); use File::Path qw(make_path); use File::Basename qw(dirname);
my ($zipfile, $dir) = @ARGV;
my $z = IO::Uncompress::Unzip->new($zipfile) or die "environment-wsl: cannot open Electron archive: $UnzipError\n";
my $status = 1;
while ($status > 0) {
  my $h = $z->getHeaderInfo();
  my $name = $h->{Name};
  die "environment-wsl: unsafe archive entry: $name\n" if $name eq "" || $name =~ m{^/} || $name =~ m{(^|/)\.\.(/|$)} || $name =~ m{\\} || $name =~ m{\0};
  my $out = "$dir/$name";
  if ($name =~ m{/$}) {
    make_path($out); chmod 0755, $out;
  } else {
    make_path(dirname($out));
    open(my $fh, ">", $out) or die "environment-wsl: cannot write $out: $!\n";
    binmode($fh);
    my $buf;
    while (($status = $z->read($buf)) > 0) { print $fh $buf or die "environment-wsl: cannot write $out: $!\n"; }
    die "environment-wsl: cannot read $name: $UnzipError\n" if $status < 0;
    close($fh) or die "environment-wsl: cannot close $out: $!\n";
    chmod 0755, $out;
  }
  $status = $z->nextStream();
  last if $status < 0;
}
die "environment-wsl: cannot read archive: $UnzipError\n" if $status < 0;
`;

/** The Linux Electron archive targets this plugin provisions. */
const MANAGED_ELECTRON_TARGET_RE = /^linux-(?:x64|arm64)$/u;

/**
 * Validate one managed Electron build before any of its fields reaches a
 * generated `sh -c` script. Every script interpolates the same three fields
 * into double-quoted shell text, so every script validates them identically:
 * a value that is not a digest, a release version or a known target is a
 * programming error upstream, never a shell word.
 *
 * @param build - the pinned build.
 * @throws {RangeError} naming the first invalid field.
 */
function assertManagedElectronBuild(build: ManagedElectronBuild): void {
  if (!DIGEST_RE.test(build.sha256)) throw new RangeError(`Invalid managed Electron sha256 digest "${build.sha256}".`);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(build.version)) throw new RangeError(`Invalid managed Electron version "${build.version}".`);
  if (!MANAGED_ELECTRON_TARGET_RE.test(build.target)) throw new RangeError(`Invalid managed Electron target "${build.target}".`);
}

/**
 * The cache directory and the symlink guard both Electron scripts share: the
 * directory is only ever addressed through the guarded variable, and the guard
 * refuses the first symlinked parent below HOME before the path is read.
 *
 * @param build - validated build.
 * @returns the `sh` lines to prepend, and the guarded `dir=` assignment.
 */
function managedElectronCacheLines(build: ManagedElectronBuild): { lines: string[]; dir: string } {
  assertManagedElectronBuild(build);
  const guard = homeSubpathSymlinkGuardLines(
    "dsh_owned_cache",
    [".cache", "dsh-wsl", "environment", "electron", build.version, build.target],
    "dsh-managed-electron-cache",
  );
  return { lines: guard, dir: 'dir="$dsh_owned_cache"' };
}

/** Shared POSIX `sh` function checking a complete, digest-matching Electron tree. */
function electronReadyFunctionLines(build: ManagedElectronBuild): string[] {
  return [
    "electron_ready() {",
    '  [ -x "$1/electron" ] || return 1',
    '  [ -f "$1/resources.pak" ] || return 1',
    `  [ "$(cat "$1/archive.sha256" 2>/dev/null || true)" = "${build.sha256}" ]`,
    "}",
  ];
}

/** Distro-side extraction script expecting the verified Electron zip on stdin. */
export function managedElectronUploadScript(build: ManagedElectronBuild): string {
  const { lines: guard, dir } = managedElectronCacheLines(build);
  const perlUnzipBase64 = Buffer.from(PERL_UNZIP_SCRIPT, "utf8").toString("base64");
  return [
    "set -e",
    "umask 077",
    ...guard,
    dir,
    'parent=$(dirname "$dir")',
    'target="$dir/electron"',
    ...electronReadyFunctionLines(build),
    'if electron_ready "$dir"; then printf \'%s\' "$target"; exit 0; fi',
    'if ! command -v unzip >/dev/null 2>&1 && ! command -v bsdtar >/dev/null 2>&1 && ! command -v python3 >/dev/null 2>&1 && ! { command -v perl >/dev/null 2>&1 && perl -MIO::Uncompress::Unzip -e 1 >/dev/null 2>&1; }; then',
    '  echo "environment-wsl: no ZIP extractor is available in this distro (tried unzip, bsdtar, python3, perl IO::Uncompress::Unzip)" >&2',
    '  exit 73',
    'fi',
    ...managedStageRootLines(`.electron-${build.version}-${build.target}`),
    'tmp="$stage_root/archive.zip"',
    'stage="$stage_root/unpack"',
    'mkdir -p "$stage"',
    'extract_zip() {',
    '  if command -v unzip >/dev/null 2>&1; then unzip -q -o "$tmp" -d "$stage" >/dev/null; return 0; fi',
    '  if command -v bsdtar >/dev/null 2>&1; then bsdtar -xf "$tmp" -C "$stage"; return 0; fi',
    '  if command -v python3 >/dev/null 2>&1; then python3 -m zipfile -e "$tmp" "$stage" >/dev/null; return 0; fi',
    `  if command -v perl >/dev/null 2>&1 && perl -MIO::Uncompress::Unzip -e 1 >/dev/null 2>&1; then printf '%s' '${perlUnzipBase64}' | base64 -d | perl - "$tmp" "$stage"; return 0; fi`,
    '  echo "environment-wsl: no ZIP extractor is available in this distro (tried unzip, bsdtar, python3, perl IO::Uncompress::Unzip); install one or set electronPath" >&2',
    '  return 1',
    '}',
    'cat > "$tmp"',
    'got=$(sha256sum "$tmp" | cut -d\' \' -f1)',
    `[ "$got" = "${build.sha256}" ] || { echo digest-mismatch >&2; exit 1; }`,
    'extract_zip',
    'rm -f "$tmp"',
    'chmod 0755 "$stage/electron"',
    // Electron links GTK/NSS/ALSA dynamically: on a minimal distro `--version`
    // fails in ld.so until ensureElectronRuntime installs those libraries, so
    // accept that specific failure here and still reject wrong versions.
    'electron_version_rc=0',
    'electron_version_out=$("$stage/electron" --version 2>&1) || electron_version_rc=$?',
    'case "$electron_version_out" in',
    '  *"error while loading shared libraries"*|*"cannot open shared object file"*) : ;;',
    '  *) [ "$electron_version_rc" -eq 0 ] || { echo "environment-wsl: staged Electron --version failed" >&2; exit 1; } ;;',
    'esac',
    'case "$electron_version_out" in',
    `  *"v${build.version}"*) : ;;`,
    `  v*) echo "environment-wsl: staged Electron version mismatch (expected v${build.version})" >&2; exit 1 ;;`,
    '  ?*) : ;;',
    '  *) echo "environment-wsl: staged Electron binary produced no --version output" >&2; exit 1 ;;',
    'esac',
    `printf '%s\\n' "${build.sha256}" > "$stage/archive.sha256"`,
    'electron_ready "$stage" || { echo "staged Electron failed completeness check" >&2; exit 1; }',
    ...publishManagedStageLines(`.electron-${build.version}-${build.target}`, "stage"),
  ].join("\n");
}

/**
 * Cheap no-network check for an already verified Electron archive in the distro.
 *
 * The check decides whether a download can be skipped, so it trusts whatever
 * the cache directory holds. It therefore walks the same guarded path as the
 * upload script: if any parent below HOME is a symlink (a redirected cache
 * holding an `electron` binary and a matching `archive.sha256`), the check
 * refuses instead of reporting a cache hit. A cache miss prints nothing, which
 * the caller treats as "not installed".
 */
export function managedElectronCheckScript(build: ManagedElectronBuild): string {
  const { lines: guard, dir } = managedElectronCacheLines(build);
  return [
    ...guard,
    dir,
    'target="$dir/electron"',
    ...electronReadyFunctionLines(build),
    'if electron_ready "$dir"; then printf \'%s\' "$target"; fi',
  ].join("\n");
}

/** Options for {@link installManagedElectron}. */
export interface InstallManagedElectronOptions {
  distro: string;
  wslPath?: string;
  version?: string;
  sha256?: string;
  source?: string;
  signal?: AbortSignal;
  arch?: string;
  build?: ManagedElectronBuild;
  /** Allow installing a missing ZIP extractor as distro root; default false. */
  autoInstallSystemLibs?: boolean;
  runShell?: (script: string, signal?: AbortSignal) => Promise<string>;
  copyArchive?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
  /** Override installing a ZIP extractor when the distro has none (tests). */
  repairExtractor?: (signal?: AbortSignal) => Promise<void>;
  fetchBytes?: (url: string, signal?: AbortSignal) => Promise<Buffer>;
  onProgress?: (event: Omit<RuntimePreparationEvent, "distro" | "timestamp">) => void;
}

/**
 * Download the verified official Linux Electron zip on the Host and stream it
 * into the distro's owned cache. Returns the Electron executable path.
 */
export function installManagedElectron(options: InstallManagedElectronOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const source = options.source ?? "https://github.com/electron/electron/releases/download";
  const buildTag = options.build !== undefined
    ? `${options.build.version}/${options.build.target}/${options.build.sha256}`
    : `${options.version ?? "host"}/${options.arch ?? "auto"}/${options.sha256 ?? ""}`;
  const cacheKey = `${wslPath}\u0000${options.distro}\u0000electron\u0000${buildTag}\u0000${source}\u0000${options.autoInstallSystemLibs === true ? "1" : "0"}`;
  return runSingleFlight(managedElectronInstalls, cacheKey, options.signal, () => installManagedElectronOnce({ ...options, signal: undefined }));
}

/** One unshared managed Electron install attempt (wrapped by {@link installManagedElectron}). */
async function installManagedElectronOnce(options: InstallManagedElectronOptions): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const runShell = options.runShell ?? ((script: string, signal?: AbortSignal) => runDistroShellScript(wslPath, options.distro, script, signal));
  const arch = options.arch ?? (await runShell("uname -m", options.signal)).trim();
  const build = options.build ?? managedElectronBuildForArch(arch, options.version, options.sha256);
  const url = managedElectronDownloadUrl(build, options.source);
  const emit = (event: Omit<RuntimePreparationEvent, "distro" | "timestamp">) => { try { options.onProgress?.(event); } catch { /* progress is advisory */ } };
  try {
    const existing = (await runShell(managedElectronCheckScript(build), options.signal)).trim();
    if (existing.length > 0) { emit({ phase: "ready" }); return existing; }
  } catch {
    // A failed cache check falls through to the verified download/upload path.
  }
  const fetchBytes = options.fetchBytes ?? ((target: string, signal?: AbortSignal) => fetchArchiveBytes(target, {
    signal,
    onBytes: (loadedBytes, totalBytes) => emit({ phase: "downloading", loadedBytes, ...(totalBytes === undefined ? {} : { totalBytes }) }),
  }));
  const copyArchive = options.copyArchive
    ?? ((script: string, bytes: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, script, bytes, signal));
  try {
    const bytes = await fetchBytes(url, options.signal);
    emit({ phase: "verifying", loadedBytes: bytes.length, totalBytes: bytes.length });
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== build.sha256) throw new Error(`downloaded archive sha256 ${digest} does not match ${build.sha256}`);
    emit({ phase: "installing", loadedBytes: bytes.length, totalBytes: bytes.length });
    const uploadScript = managedElectronUploadScript(build);
    let installed: string;
    try {
      installed = (await copyArchive(uploadScript, bytes, options.signal)).trim();
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      if (!/no ZIP extractor is available|exit 73\b/u.test(detail)) throw error;
      if (options.autoInstallSystemLibs !== true) {
        throw new Error(`no ZIP extractor is available in this distro; ${electronExtractorRemedy(options.distro)}`);
      }
      const repairExtractor = options.repairExtractor ?? (options.copyArchive === undefined
        ? (signal?: AbortSignal) => installElectronArchiveExtractor({ distro: options.distro, wslPath, signal, autoInstallSystemLibs: true })
        : undefined);
      if (repairExtractor === undefined) {
        throw new Error(`no ZIP extractor is available in this distro; ${electronExtractorRemedy(options.distro)}`);
      }
      emit({ phase: "dependencies", loadedBytes: bytes.length, totalBytes: bytes.length });
      await repairExtractor(options.signal);
      if (options.signal?.aborted) throw options.signal.reason;
      installed = (await copyArchive(uploadScript, bytes, options.signal)).trim();
    }
    if (installed.length === 0) throw new Error("the Electron upload installer returned an empty path");
    emit({ phase: "ready", loadedBytes: bytes.length, totalBytes: bytes.length });
    return installed;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`environment-wsl: could not install Electron ${build.version} (${build.target}) in distro "${options.distro || "default"}": ${detail}. Install it manually and set electronPath.`);
  }
}

/** Packages providing Electron's Linux runtime libraries on apt-based distros. */
const ELECTRON_APT_PACKAGE_CHOICES = [
  "libgtk-3-0t64|libgtk-3-0",
  "libnss3",
  "libnspr4",
  "libasound2t64|libasound2",
  "libgbm1",
  "libatspi2.0-0t64|libatspi2.0-0",
  "libatk1.0-0t64|libatk1.0-0",
  "libatk-bridge2.0-0t64|libatk-bridge2.0-0",
  "libcups2t64|libcups2",
  "libcairo2",
  "libpango-1.0-0",
  "libnotify4",
  "libxss1",
  "libxtst6",
  "libsecret-1-0",
  "xdg-utils",
  "libdrm2",
  "libxkbcommon0",
  "libx11-6",
  "libxcb1",
  "libxcomposite1",
  "libxdamage1",
  "libxext6",
  "libxfixes3",
  "libxrandr2",
];

/**
 * Manual remediation text when root package installation has not been opted in.
 * Includes concrete distro package manager commands (pacman without `-Sy`/`-Syu`)
 * and names the `autoInstallSystemLibs` opt-in switch.
 */
function electronExtractorRemedy(distro: string): string {
  const target = distro || "default";
  return (
    `automatic root package installation is disabled. To install a ZIP extractor manually, run as root inside distro "${target}" one of: ` +
    "`apt-get update && apt-get install -y unzip` | `dnf install -y unzip` | `zypper install -y unzip` | `pacman -S --needed unzip` " +
    `(install via \`wsl.exe -d ${target} -u root --exec sh\`, or set autoInstallSystemLibs: true to allow automatic installation)`
  );
}

/** Manual remediation text for missing Electron shared libraries. */
function electronSharedLibraryRemedy(distro: string): string {
  const target = distro || "default";
  return (
    `automatic root package installation is disabled. To install Electron runtime libraries manually, run as root inside distro "${target}" one of: ` +
    "`apt-get update && apt-get install -y libgtk-3-0 libnss3 libnspr4 libasound2 libgbm1 libatspi2.0-0 libatk1.0-0 libcups2 libcairo2 libpango-1.0-0 libnotify4 libxss1 libxtst6 libsecret-1-0 xdg-utils` | " +
    "`dnf install -y gtk3 nss nspr alsa-lib mesa-libgbm at-spi2-core atk cups-libs cairo pango libnotify libXScrnSaver libXtst libsecret xdg-utils` | " +
    "`pacman -S --needed gtk3 nss nspr alsa-lib mesa at-spi2-core libcups cairo pango libnotify libxss libxtst libsecret xdg-utils` " +
    `(via \`wsl.exe -d ${target} -u root --exec sh\`, or set autoInstallSystemLibs: true to allow automatic installation)`
  );
}

/**
 * Install the Linux shared libraries the Electron binary needs. Minimal Debian,
 * Fedora, openSUSE and Arch installations lack glib/GTK/NSS/ALSA even though
 * Electron is only used as a Node-mode runtime. The command runs as distro root
 * through `wsl.exe -u root` and therefore REFUSES to run unless
 * `autoInstallSystemLibs` is explicitly `true`. apt uses Debian 13/Ubuntu 24 t64
 * names with their older alternatives; dnf/zypper/pacman use native names.
 * pacman uses `-S --needed --noconfirm` (never `-Sy` partial upgrade or `-Syu`
 * full system upgrade mid-install).
 *
 * @param options - distro, wsl executable, opt-in flag, cancellation and a test runner seam.
 * @returns when the distro package manager finished successfully.
 */
export async function installElectronRuntimeDependencies(options: {
  distro: string;
  wslPath?: string;
  /** Explicit opt-in for running package installation as distro root. Default false. */
  autoInstallSystemLibs?: boolean;
  signal?: AbortSignal;
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<void> {
  if (options.autoInstallSystemLibs !== true) {
    throw new Error(`environment-wsl: refusing automatic root package installation in distro "${options.distro || "default"}": ${electronSharedLibraryRemedy(options.distro)}`);
  }
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const choices = ELECTRON_APT_PACKAGE_CHOICES.map((choice) => `'${choice}'`).join(" ");
  const script = [
    "set -e",
    'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"; export PATH',
    "if command -v apt-get >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -qq",
    "  packages=''",
    `  for choice in ${choices}; do`,
    "    chosen=''",
    "    for pkg in $(printf '%s' \"$choice\" | tr '|' ' '); do",
    "      if apt-cache show \"$pkg\" >/dev/null 2>&1; then chosen=\"$pkg\"; break; fi",
    "    done",
    '    if [ -z "$chosen" ]; then echo "required Electron dependency package not found: $choice" >&2; exit 1; fi',
    '    packages="$packages $chosen"',
    "  done",
    "  apt-get install -y --no-install-recommends $packages",
    "elif command -v dnf >/dev/null 2>&1; then",
    "  dnf install -y --setopt=install_weak_deps=False gtk3 nss nspr alsa-lib mesa-libgbm at-spi2-core atk at-spi2-atk cups-libs cairo pango libnotify libXScrnSaver libXtst libsecret xdg-utils libdrm libxkbcommon libX11 libxcb libXcomposite libXdamage libXext libXfixes libXrandr dbus-libs",
    "elif command -v zypper >/dev/null 2>&1; then",
    "  zypper --non-interactive refresh",
    "  zypper --non-interactive install --no-recommends libgtk-3-0 mozilla-nss mozilla-nspr libasound2 libgbm1 at-spi2-core libatk-1_0-0 libatk-bridge-2_0-0 libcups2 libcairo2 libpango-1_0-0 libnotify4 libXss1 libXtst6 libsecret-1-0 xdg-utils libdrm2 libxkbcommon0 libX11-6 libxcb1 libXcomposite1 libXdamage1 libXext6 libXfixes3 libXrandr2 dbus-1",
    "elif command -v pacman >/dev/null 2>&1; then",
    "  pacman -S --needed --noconfirm gtk3 nss nspr alsa-lib mesa at-spi2-core libcups cairo pango libnotify libxss libxtst libsecret xdg-utils libdrm libxkbcommon libx11 libxcb libxcomposite libxdamage libxext libxfixes libxrandr dbus",
    "else",
    "  echo 'no supported package manager (apt-get, dnf, zypper or pacman) found in this distro' >&2",
    "  exit 127",
    "fi",
  ].join("\n");
  const argv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "-u", "root",
    "--exec", "sh", "-c", script,
  ];
  const run = options.run ?? ((command: string[], signal?: AbortSignal) => runCapture(command, signal, FETCH_TIMEOUT_MS));
  await run(argv, options.signal);
}

/**
 * Install `unzip` as distro root when a minimal userspace has no ZIP extractor
 * at all (debian:stable-slim ships neither unzip, bsdtar, python3 nor Perl's
 * IO::Uncompress::Unzip). Only invoked after the upload script exits with its
 * extractor-missing sentinel; the already downloaded archive is then uploaded
 * again without re-downloading.
 *
 * @param options - distro, wsl executable, cancellation and a test runner seam.
 * @returns when the distro package manager finished successfully.
 */
export async function installElectronArchiveExtractor(options: {
  distro: string;
  wslPath?: string;
  /** Explicit opt-in for running package installation as distro root. Default false. */
  autoInstallSystemLibs?: boolean;
  signal?: AbortSignal;
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
}): Promise<void> {
  if (options.autoInstallSystemLibs !== true) {
    throw new Error(`environment-wsl: refusing automatic root package installation in distro "${options.distro || "default"}": ${electronExtractorRemedy(options.distro)}`);
  }
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  const script = [
    "set -e",
    'PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"; export PATH',
    "if command -v apt-get >/dev/null 2>&1; then",
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -qq",
    "  apt-get install -y --no-install-recommends unzip",
    "elif command -v dnf >/dev/null 2>&1; then",
    "  dnf install -y --setopt=install_weak_deps=False unzip",
    "elif command -v zypper >/dev/null 2>&1; then",
    "  zypper --non-interactive refresh",
    "  zypper --non-interactive install --no-recommends unzip",
    "elif command -v pacman >/dev/null 2>&1; then",
    "  pacman -S --needed --noconfirm unzip",
    "else",
    "  echo 'no supported package manager (apt-get, dnf, zypper or pacman) found in this distro; install unzip, bsdtar, python3, or Perl IO::Uncompress::Unzip for the Electron runtime' >&2",
    "  exit 127",
    "fi",
  ].join("\n");
  const argv = [
    ...wslCommand(wslPath),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "-u", "root",
    "--exec", "sh", "-c", script,
  ];
  const run = options.run ?? ((command: string[], signal?: AbortSignal) => runCapture(command, signal, FETCH_TIMEOUT_MS));
  await run(argv, options.signal);
}

/** Whether an Electron probe failure reports a dynamically linked shared library missing. */
function isMissingElectronSharedLibrary(detail: string): boolean {
  return /error while loading shared libraries|cannot open shared object file|lib[^\s:]*\.so[^\s:]*:.*not found/iu.test(detail);
}

/** Options for {@link ensureElectronRuntime}. */
export interface EnsureElectronOptions {
  distro: string;
  wslPath?: string;
  electronPath?: string;
  electronVersion?: string;
  electronSha256?: string;
  electronSource?: string;
  /** Expected Host V8 build; defaults to this process's V8 (Electron Host). */
  expectedV8?: string;
  /** Allow installing missing Linux shared libraries or unzip as distro root; default false. */
  autoInstallSystemLibs?: boolean;
  signal?: AbortSignal;
  run?: (argv: string[], signal?: AbortSignal) => Promise<string>;
  install?: (signal?: AbortSignal) => Promise<string>;
  /** Override automatic installation of missing Linux shared libraries (tests). */
  repairDependencies?: (signal?: AbortSignal) => Promise<void>;
  onProgress?: InstallManagedElectronOptions["onProgress"];
}

/**
 * Prepare and verify the Linux Electron Node-mode runtime. Refuses a runtime
 * whose V8 build differs from the Host, because rc.4 exec-host frames use
 * `node:v8` serialization and cannot cross incompatible V8 builds.
 */
export async function ensureElectronRuntime(options: EnsureElectronOptions): Promise<string> {
  const configured = options.electronPath?.trim() ?? "";
  const runner = options.run ?? ((argv: string[], signal?: AbortSignal) => runCapture(argv, signal));
  const electronPath = configured.length > 0
    ? configured
    : await (options.install ?? (() => installManagedElectron({
      distro: options.distro,
      wslPath: options.wslPath,
      version: options.electronVersion,
      sha256: options.electronSha256,
      source: options.electronSource,
      signal: options.signal,
      onProgress: options.onProgress,
      autoInstallSystemLibs: options.autoInstallSystemLibs,
    })))(options.signal);
  if (options.signal?.aborted) throw options.signal.reason;
  const expectedV8 = (options.expectedV8 ?? String(process.versions.v8 ?? "")).trim();
  const probeArgv = [
    ...wslCommand(options.wslPath ?? DEFAULT_WSL_PATH),
    ...(options.distro.length > 0 ? ["-d", options.distro] : []),
    "--exec", "env", "ELECTRON_RUN_AS_NODE=1", electronPath,
    "-p", "JSON.stringify(process.versions)",
  ];
  let raw: string;
  try {
    raw = await runner(probeArgv, options.signal);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!isMissingElectronSharedLibrary(detail)) {
      throw new Error(`environment-wsl: could not probe the Electron runtime at "${electronPath}": ${detail}`);
    }
    if (options.autoInstallSystemLibs !== true) {
      throw new Error(
        `environment-wsl: Electron runtime at "${electronPath}" is missing Linux shared libraries (${detail}); ` +
          electronSharedLibraryRemedy(options.distro),
      );
    }
    const repair = options.repairDependencies ?? (options.run === undefined
      ? (signal?: AbortSignal) => installElectronRuntimeDependencies({ distro: options.distro, wslPath: options.wslPath, signal, autoInstallSystemLibs: true })
      : undefined);
    if (repair === undefined) {
      throw new Error(
        `environment-wsl: Electron runtime at "${electronPath}" is missing Linux shared libraries (${detail}); ` +
          electronSharedLibraryRemedy(options.distro),
      );
    }
    try {
      options.onProgress?.({ phase: "dependencies" });
      await repair(options.signal);
      if (options.signal?.aborted) throw options.signal.reason;
      raw = await runner(probeArgv, options.signal);
    } catch (repairError) {
      if (options.signal?.aborted) throw options.signal.reason;
      const repairDetail = repairError instanceof Error ? repairError.message : String(repairError);
      throw new Error(`environment-wsl: Electron runtime at "${electronPath}" is missing Linux shared libraries and automatic dependency installation failed: ${repairDetail}. Install the Electron runtime libraries with the distro's package manager, or set electronPath to a usable runtime.`);
    }
  }
  let versions: { electron?: unknown; v8?: unknown; node?: unknown };
  try { versions = JSON.parse(raw.trim().split(/\r?\n/u).at(-1) ?? ""); }
  catch { throw new Error(`environment-wsl: Electron runtime probe at "${electronPath}" did not return process.versions JSON: ${raw.trim().slice(0, 200)}`); }
  if (typeof versions.electron !== "string" || typeof versions.v8 !== "string" || typeof versions.node !== "string") {
    throw new Error(`environment-wsl: runtime at "${electronPath}" is not an Electron Node-mode executable`);
  }
  if (expectedV8.length === 0 || versions.v8 !== expectedV8) {
    throw new Error(`environment-wsl: Electron runtime V8 ${JSON.stringify(versions.v8)} does not match Host V8 ${JSON.stringify(expectedV8)}; rc.4 exec-host node:v8 frames require the same V8 build. Use the Electron release matching the Desktop Host or keep daemonRuntime "node" where official Node is compatible.`);
  }
  if (!isSupportedDaemonNode(`v${versions.node}`)) {
    throw new Error(`environment-wsl: Electron ${versions.electron} runtime Node v${versions.node} is outside the daemon range ${DAEMON_NODE_RANGE}`);
  }
  return electronPath;
}
