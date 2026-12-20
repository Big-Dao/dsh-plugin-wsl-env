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
/**
 * Build POSIX `sh` lines that walk HOME plus literal relative segments and
 * refuse the first symbolic link found. The final value stays in `variable`.
 *
 * @param variable - generated shell variable that receives the checked path.
 * @param segments - validated literal path segments below HOME.
 * @param label - stable diagnostic prefix.
 * @returns static script lines, safe to prepend to a cache/cleanup script.
 */
export declare function homeSubpathSymlinkGuardLines(variable: string, segments: readonly string[], label?: string): string[];
/**
 * Purge only the physical plugin-owned native-agent cache. A link at the
 * cache directory or any parent refuses the purge without following it.
 *
 * @returns shell script for doctor's `--fix-owned` cache repair.
 */
export declare function agentCachePurgeScript(): string;
