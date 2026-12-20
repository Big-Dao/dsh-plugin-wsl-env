/**
 * Shell guards for plugin-owned paths below the distro user's HOME.
 *
 * `rm -rf` and a cache write both resolve symlinked parent directories. A
 * plugin-owned leaf name is not enough authority to cross a link, so every
 * generated script checks each segment it will use before reading, writing or
 * deleting below HOME.
 *
 * @module dsh-plugin-wsl-env/owned-path
 */
/** One literal path segment accepted in a generated guard. */
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;
/** One generated shell variable name. */
const VARIABLE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** One static diagnostic label. */
const LABEL_RE = /^[a-z0-9-]+$/u;
/**
 * Build POSIX `sh` lines that walk HOME plus literal relative segments and
 * refuse the first symbolic link found. The final value stays in `variable`.
 *
 * @param variable - generated shell variable that receives the checked path.
 * @param segments - validated literal path segments below HOME.
 * @param label - stable diagnostic prefix.
 * @returns static script lines, safe to prepend to a cache/cleanup script.
 */
export function homeSubpathSymlinkGuardLines(variable, segments, label = "dsh-owned-path") {
    if (!VARIABLE_RE.test(variable))
        throw new RangeError(`owned-path: invalid shell variable "${variable}"`);
    if (!LABEL_RE.test(label))
        throw new RangeError(`owned-path: invalid diagnostic label "${label}"`);
    if (segments.length === 0)
        throw new RangeError("owned-path: at least one HOME-relative segment is required");
    for (const segment of segments) {
        if (!SEGMENT_RE.test(segment) || segment === "." || segment === "..") {
            throw new RangeError(`owned-path: invalid HOME-relative segment "${segment}"`);
        }
    }
    return [
        `${variable}="\${HOME:-}"`,
        `case "$${variable}" in /*) ;; *) echo "${label}: HOME is not absolute" >&2; exit 1 ;; esac`,
        `for dsh_owned_part in ${segments.join(" ")}; do`,
        `  ${variable}="\${${variable}%/}/$dsh_owned_part"`,
        `  if [ -L "$${variable}" ]; then echo "${label}: refusing symlink path: $${variable}" >&2; exit 1; fi`,
        "done",
    ];
}
/**
 * Purge only the physical plugin-owned native-agent cache. A link at the
 * cache directory or any parent refuses the purge without following it.
 *
 * @returns shell script for doctor's `--fix-owned` cache repair.
 */
export function agentCachePurgeScript() {
    return [
        ...homeSubpathSymlinkGuardLines("dsh_owned_cache", [".local", "lib", "dsh-wsl", "agent"], "dsh-agent-cache-purge"),
        'rm -rf -- "$dsh_owned_cache"',
    ].join("\n");
}
