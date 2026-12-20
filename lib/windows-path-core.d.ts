/**
 * Pure conversion between WSL coordinates and Windows drives mapped to WSL.
 *
 * This module is shared by the Host detector and the browser link-preview
 * surface, so it has no Node or DOM dependency. Detection supplies mappings;
 * everything here is lexical and never touches the filesystem.
 *
 * @module dsh-plugin-wsl-env/windows-path-core
 */
/** One Windows drive mapped to the root of a WSL distribution. */
export interface WslDriveMapping {
    /** Uppercase drive letter with colon, e.g. `Z:`. */
    readonly drive: string;
    /** Windows root with trailing backslash, e.g. `Z:\`. */
    readonly root: string;
    /** Distribution name exactly as Windows reports it in the UNC provider. */
    readonly distro: string;
    /** Canonical provider root, e.g. `\\wsl.localhost\Ubuntu-24.04`. */
    readonly unc: string;
}
/** A WSL path and its distribution, parsed from any accepted UNC spelling. */
export interface WslUncPath {
    readonly distro: string;
    /** Absolute `/`-separated path inside the distribution. */
    readonly linuxPath: string;
}
/**
 * Parse a WSL UNC path (`\\wsl.localhost\<distro>\…`, `\\wsl$\<distro>\…`,
 * their forward-slash spelling, or extended-length UNC).
 * @param value - candidate path.
 * @returns the distribution and absolute Linux path, or undefined for another path.
 */
export declare function parseWslUnc(value: string): WslUncPath | undefined;
/**
 * Parse one PowerShell `Win32_MappedLogicalDisk` record.
 * @param value - deserialized JSON record.
 * @returns a mapping when the drive targets a WSL provider root, else undefined.
 */
export declare function parseMappedDriveRecord(value: unknown): WslDriveMapping | undefined;
/**
 * Parse the JSON printed by the Windows mapping probe. Accepts one record or
 * an array; malformed or non-WSL records are ignored rather than failing all.
 * @param stdout - PowerShell UTF-8 JSON output, with or without a leading BOM.
 * @returns WSL drive mappings sorted by drive letter.
 */
export declare function parseWslDriveMappings(stdout: string): WslDriveMapping[];
/**
 * Pick the mapping that exposes one distribution. Multiple drive letters may
 * name the same root; the lowest letter is stable and predictable.
 * @param mappings - detected mappings.
 * @param distro - WSL distribution name, compared case-insensitively.
 * @returns the chosen mapping, or undefined when the distribution is not mapped.
 */
export declare function mappingForDistro(mappings: readonly WslDriveMapping[], distro: string | undefined): WslDriveMapping | undefined;
/**
 * Convert a WSL path into the equivalent native Windows path on a mapped drive.
 *
 * Accepted inputs are a POSIX absolute path (`/home/…`), the single-backslash
 * host-joined form (`\home\…`) that Windows `path.join` produces, a WSL UNC
 * path for the mapped distribution, and a relative path resolved against a WSL
 * UNC working directory. A path already on a Windows drive or another UNC
 * share is not converted and returns undefined, so callers keep it unchanged.
 * @param input - decoded file path from a link or tool argument.
 * @param mapping - the drive mapping to use.
 * @param cwd - optional Session working directory in WSL UNC form, for relative inputs.
 * @returns the mapped drive path, or undefined when this mapping cannot name it.
 */
export declare function mappedWindowsPath(input: string, mapping: WslDriveMapping, cwd?: string): string | undefined;
