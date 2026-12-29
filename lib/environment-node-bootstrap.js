/**
 * Distro Node probing and the managed Node bootstrap installer (pinned
 * upstream `BOOTSTRAP_RELEASES` Node archive, `curl` download in the distro
 * with host-download + stdin-upload fallback, SHA-256 verification, staged
 * atomic publish).
 *
 * This is a TypeScript source built to `lib/environment-node-bootstrap.js`;
 * edit THIS file and run `pnpm run build` — the artifact under `lib/` is
 * generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-node-bootstrap
 */
import { createHash } from "node:crypto";
import { BOOTSTRAP_RELEASES } from "@deepseek-ai/dsh-exec-host/bootstrap-releases";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { DEFAULT_WSL_PATH, raceProbeAbort, runCapture } from "./wsl.js";
import { DAEMON_NODE_RANGE, isSupportedDaemonNode } from "./environment-daemon-stage.js";
import { DIGEST_RE, copyStdinToDistro, fetchArchiveBytes, managedStageRootLines, publishManagedStageLines, runDistroShellScript, runSingleFlight, shellQuote, wslCommand, } from "./environment-installer-primitives.js";
import { managedNodeInstalls, verifiedNodes } from "./environment-install-caches.js";
/** The pinned Node release the managed bootstrap installs. */
export const MANAGED_NODE_VERSION = BOOTSTRAP_RELEASES[0].version;
/**
 * Probe the distro's Node runtime and fail closed unless it satisfies
 * `DAEMON_NODE_RANGE`. Caches success per `(wslPath, distro, nodePath)`;
 * forgets failures so installing Node inside WSL works without app restart.
 *
 * @param options - distro, node binary, and optional test runner.
 * @returns verified Node version string (trimmed).
 */
export async function resolveDistroNode(options) {
    const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
    const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
    const cacheKey = `${wslPath}\u0000${options.distro}\u0000${nodePath}`;
    const customRun = options.run !== undefined;
    const existing = customRun ? undefined : verifiedNodes.get(cacheKey);
    if (existing !== undefined)
        return raceProbeAbort(existing, options.signal);
    const runner = options.run ?? ((argv, signal) => runCapture(argv, signal));
    const probeArgv = [
        ...wslCommand(wslPath),
        ...(options.distro.length > 0 ? ["-d", options.distro] : []),
        "--exec",
        nodePath,
        "-v",
    ];
    const pending = (async () => {
        let rawVersion = "";
        try {
            rawVersion = (await runner(probeArgv)).trim();
        }
        catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`environment-wsl: Node (${DAEMON_NODE_RANGE}) is required inside distro "${options.distro || "default"}" at "${nodePath}", ` +
                `but probing it failed: ${detail}`);
        }
        if (!isSupportedDaemonNode(rawVersion)) {
            throw new Error(`environment-wsl: distro "${options.distro || "default"}" has Node "${rawVersion || "unknown"}" at "${nodePath}", ` +
                `which is incompatible with @deepseek-ai/dsh-exec-host/daemon.js (require ${DAEMON_NODE_RANGE}).`);
        }
        return rawVersion;
    })();
    if (!customRun) {
        verifiedNodes.set(cacheKey, pending);
        pending.catch(() => {
            if (verifiedNodes.get(cacheKey) === pending)
                verifiedNodes.delete(cacheKey);
        });
    }
    return raceProbeAbort(pending, options.signal);
}
/** Detects the distro C library at bootstrap time (`musl` loader or Alpine). */
const NODE_LIBC_PROBE_SCRIPT = [
    "if [ -f /etc/alpine-release ] || ls /lib/ld-musl-*.so.1 >/dev/null 2>&1 || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then",
    "  printf 'musl\\n'",
    "else",
    "  printf 'glibc\\n'",
    "fi",
].join("\n");
/** One probe answering the distro architecture and libc on two lines. */
const NODE_PLATFORM_PROBE_SCRIPT = `uname -m\n${NODE_LIBC_PROBE_SCRIPT}`;
/** Extract a Node archive without `tar`, for minimal distros that ship python3 only (openSUSE Tumbleweed WSL). */
const NODE_PYTHON_TAR_EXTRACT = [
    "import os, sys, tarfile",
    "archive, dest = sys.argv[1], sys.argv[2]",
    'with tarfile.open(archive, "r:gz") as tf:',
    "    for member in tf.getmembers():",
    '        name = member.name.strip("/")',
    '        parts = [part for part in name.split("/") if part not in ("", ".")]',
    '        if len(parts) < 2 or any(part == ".." for part in parts):',
    "            continue",
    "        target = os.path.join(dest, *parts[1:])",
    "        if member.isdir():",
    "            os.makedirs(target, mode=0o755, exist_ok=True)",
    "        elif member.isfile():",
    "            os.makedirs(os.path.dirname(target), mode=0o755, exist_ok=True)",
    "            source = tf.extractfile(member)",
    "            if source is None:",
    "                continue",
    '            with open(target, "wb") as out:',
    "                while True:",
    "                    chunk = source.read(1024 * 1024)",
    "                    if not chunk:",
    "                        break",
    "                    out.write(chunk)",
    "            os.chmod(target, member.mode & 0o777 or 0o755)",
];
/**
 * Resolve the pinned managed Node build for one distro architecture and libc.
 * glibc x64/arm64 and musl x64 (`linux-x64-musl`, as on Alpine WSL) are
 * supported; an unknown architecture or arm64 musl falls back to the system
 * Node with an explicit remedy.
 *
 * @param arch - `uname -m` output.
 * @param libc - Distro libc (`glibc` by default, or `musl`).
 * @returns the pinned build.
 * @throws {Error} when the release has no Linux build for this architecture/libc.
 */
export function managedNodeBuildForArch(arch, libc = "glibc") {
    const normalized = arch.trim().toLowerCase();
    const musl = libc.trim().toLowerCase() === "musl";
    const base = normalized === "x86_64" || normalized === "amd64"
        ? "linux-x64"
        : normalized === "aarch64" || normalized === "arm64"
            ? "linux-arm64"
            : undefined;
    if (base === undefined) {
        throw new Error(`environment-wsl: no managed Node build for distro architecture "${arch || "unknown"}"; ` +
            `install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`);
    }
    const target = musl ? (base === "linux-x64" ? "linux-x64-musl" : undefined) : base;
    if (target === undefined) {
        throw new Error(`environment-wsl: no managed Node build for distro architecture "${arch || "unknown"}" with ${libc} libc; ` +
            `the pinned release ships only linux-x64-musl for musl: install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`);
    }
    const release = BOOTSTRAP_RELEASES[0];
    const build = release.builds.find((candidate) => candidate.target === target
        && candidate.artifact.source === "node-distribution"
        && candidate.artifact.format === "tar.gz");
    const artifact = build?.artifact;
    if (artifact === undefined || artifact.source !== "node-distribution" || artifact.format !== "tar.gz") {
        throw new Error(`environment-wsl: the pinned execution-host release names no Node ${target} archive; ` +
            `install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`);
    }
    return { target, sha256: artifact.sha256, version: release.version };
}
/**
 * The distro-side installer script: reuse a verified managed Node, otherwise
 * download the pinned archive with `curl`, verify its SHA-256, extract it into
 * the content-addressed cache and print the binary path. No shell string is
 * interpolated without quoting.
 *
 * @param build - pinned Node build.
 * @param source - HTTPS distribution base.
 * @returns `sh -c` script.
 */
export function managedNodeDownloadScript(build, source) {
    const base = source.replace(/\/+$/u, "");
    const url = `${base}/v${build.version}/node-v${build.version}-${build.target}.tar.gz`;
    return managedNodeInstallScript(build, [`curl -fsSL --max-time 120 ${shellQuote(url)} -o "$tmp"`]);
}
/**
 * The host-upload fallback: read the verified archive from stdin, extract it
 * into the same cache and print the binary path. Used when the distro cannot
 * download directly (no `curl`, proxy, or network policy).
 *
 * @param build - pinned Node build.
 * @returns `sh -c` script expecting the archive on stdin.
 */
export function managedNodeUploadScript(build) {
    return managedNodeInstallScript(build, ['cat > "$tmp"']);
}
/**
 * Shared distro-side Node install body: extract into a unique sibling staging
 * directory on the same filesystem, verify the staged binary version and the
 * npm tree, then rename into place so `$dir` is never observed half-written.
 * A single EXIT trap removes the archive and staging tree on any failure or
 * signal; a previous `$dir` is moved aside (and restored on failure) so the
 * final rename never lands in a non-empty directory.
 *
 * @param build - validated pinned build.
 * @param fetchLines - shell lines that write the archive to `"$tmp"`.
 * @returns `sh -c` script printing the published Node binary path.
 */
function managedNodeInstallScript(build, fetchLines) {
    if (!DIGEST_RE.test(build.sha256))
        throw new RangeError(`Invalid Node sha256 digest "${build.sha256}".`);
    if (!/^\d+\.\d+\.\d+$/u.test(build.version))
        throw new RangeError(`Invalid managed Node version "${build.version}".`);
    const guard = homeSubpathSymlinkGuardLines("dsh_owned_cache", [".cache", "dsh-wsl", "environment", "node", build.version], "dsh-managed-node-cache");
    return [
        "set -e",
        "umask 077",
        ...guard,
        'dir="$dsh_owned_cache"',
        'parent=$(dirname "$dir")',
        'target="$dir/bin/node"',
        "node_ready() {",
        '  [ -x "$1/bin/node" ] || return 1',
        '  [ -f "$1/lib/node_modules/npm/bin/npm-cli.js" ] || return 1',
        `  [ "$("$1/bin/node" -v 2>/dev/null)" = "v${build.version}" ]`,
        "}",
        'if node_ready "$dir"; then printf \'%s\' "$target"; exit 0; fi',
        ...managedStageRootLines(`.node-${build.version}`),
        'tmp="$stage_root/archive.tar.gz"',
        'stage="$stage_root/unpack"',
        'mkdir -p "$stage"',
        ...fetchLines,
        'got=$(sha256sum "$tmp" | cut -d\' \' -f1)',
        `[ "$got" = "${build.sha256}" ] || { echo digest-mismatch >&2; exit 1; }`,
        'if command -v tar >/dev/null 2>&1; then',
        '  tar -xzf "$tmp" -C "$stage" --strip-components=1',
        'elif command -v python3 >/dev/null 2>&1; then',
        "python3 - \"$tmp\" \"$stage\" <<'DSH_TAR_PY'",
        ...NODE_PYTHON_TAR_EXTRACT,
        'DSH_TAR_PY',
        'else',
        '  echo "environment-wsl: tar or python3 is required to extract the managed Node archive; install one or set bootstrapNode: false" >&2',
        '  exit 1',
        'fi',
        'rm -f "$tmp"',
        'chmod 0755 "$stage/bin/node"',
        'if ! node_ready "$stage"; then',
        '  echo "environment-wsl: staged Node failed version or completeness check" >&2',
        '  if [ -x "$stage/bin/node" ]; then "$stage/bin/node" -v >&2 || true; fi',
        ...(build.target.endsWith("-musl") ? ['  echo "environment-wsl: the musl Node build needs the distro C++ runtime (Alpine: apk add libstdc++)" >&2'] : []),
        '  exit 1',
        'fi',
        ...publishManagedStageLines(`.node-${build.version}`, "stage"),
    ].join("\n");
}
/**
 * Install the pinned execution-host Node into a distro's user cache and return
 * its Linux path. Tries the distro's own `curl` first; if that fails (no
 * curl/proxy/network), downloads on this host, verifies the upstream SHA-256,
 * and streams the archive to the distro's `tar`.
 *
 * @param options - distro, source and test seams.
 * @returns managed Node binary path inside the distro.
 */
export function installManagedNode(options) {
    const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
    const source = options.source ?? "https://nodejs.org/dist";
    const buildTag = options.build !== undefined
        ? `${options.build.version}/${options.build.target}/${options.build.sha256}`
        : `auto/${options.arch ?? ""}`;
    const cacheKey = `${wslPath}\u0000${options.distro}\u0000node\u0000${buildTag}\u0000${source}`;
    return runSingleFlight(managedNodeInstalls, cacheKey, options.signal, () => installManagedNodeOnce({ ...options, signal: undefined }));
}
/** One unshared managed Node install attempt (wrapped by {@link installManagedNode}). */
async function installManagedNodeOnce(options) {
    const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
    const source = options.source ?? "https://nodejs.org/dist";
    const runShell = options.runShell ?? ((script, signal) => runDistroShellScript(wslPath, options.distro, script, signal));
    let build = options.build;
    if (build === undefined) {
        let arch = options.arch;
        let libc = options.libc;
        if (arch === undefined) {
            const probe = (await runShell(NODE_PLATFORM_PROBE_SCRIPT, options.signal)).trim().split(/\r?\n/u);
            arch = probe[0]?.trim() ?? "";
            if (libc === undefined)
                libc = probe[1]?.trim() === "musl" ? "musl" : "glibc";
        }
        else if (libc === undefined) {
            libc = (await runShell(NODE_LIBC_PROBE_SCRIPT, options.signal)).trim() === "musl" ? "musl" : "glibc";
        }
        build = managedNodeBuildForArch(arch ?? "", libc);
    }
    const url = `${source.replace(/\/+$/u, "")}/v${build.version}/node-v${build.version}-${build.target}.tar.gz`;
    let distroFailure;
    try {
        const installed = (await runShell(managedNodeDownloadScript(build, source), options.signal)).trim();
        if (installed.length > 0)
            return installed;
        distroFailure = new Error("the distro installer returned an empty path");
    }
    catch (error) {
        if (options.signal?.aborted)
            throw error;
        distroFailure = error;
    }
    const fetchBytes = options.fetchBytes ?? ((target, signal) => fetchArchiveBytes(target, { signal }));
    const copyArchive = options.copyArchive
        ?? ((script, bytes, signal) => copyStdinToDistro(wslPath, options.distro, script, bytes, signal));
    try {
        const bytes = await fetchBytes(url, options.signal);
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (digest !== build.sha256) {
            throw new Error(`downloaded archive sha256 ${digest} does not match ${build.sha256}`);
        }
        const installed = (await copyArchive(managedNodeUploadScript(build), bytes, options.signal)).trim();
        if (installed.length === 0)
            throw new Error("the distro upload installer returned an empty path");
        return installed;
    }
    catch (hostFailure) {
        if (options.signal?.aborted)
            throw hostFailure;
        const detail = (error) => error instanceof Error ? error.message : String(error);
        throw new Error(`environment-wsl: could not install managed Node ${build.version} (${build.target}) in distro "${options.distro || "default"}"; ` +
            `distro download: ${detail(distroFailure)}; host fallback: ${detail(hostFailure)}. ` +
            `Install Node ${DAEMON_NODE_RANGE} manually or set bootstrapNode: false.`);
    }
}
/**
 * Ensure a distro has a daemon-compatible Node. Uses the configured/system
 * binary when it satisfies `DAEMON_NODE_RANGE`; otherwise installs the
 * upstream-pinned managed Node (unless `bootstrap` is false) and verifies it.
 *
 * @param options - distro, node path, bootstrap and test seams.
 * @returns the node path to launch the daemon with.
 */
export async function ensureDistroNode(options) {
    const nodePath = options.nodePath && options.nodePath.length > 0 ? options.nodePath : "node";
    let systemFailure;
    try {
        await resolveDistroNode({ ...options, nodePath });
        return nodePath;
    }
    catch (error) {
        if (options.signal?.aborted)
            throw error;
        systemFailure = error;
    }
    if (options.bootstrap === false)
        throw systemFailure;
    const install = options.install
        ?? ((signal) => installManagedNode({
            distro: options.distro,
            wslPath: options.wslPath,
            source: options.source,
            arch: options.arch,
            libc: options.libc,
            signal,
        }));
    let managed;
    try {
        managed = await install(options.signal);
    }
    catch (error) {
        const detail = (value) => value instanceof Error ? value.message : String(value);
        throw new Error(`environment-wsl: distro "${options.distro || "default"}" has no usable Node at "${nodePath}" and the managed Node bootstrap failed: ` +
            `${detail(error)}. System check: ${detail(systemFailure)}`);
    }
    await resolveDistroNode({ ...options, nodePath: managed });
    return managed;
}
