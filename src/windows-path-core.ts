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
export function parseWslUnc(value: string): WslUncPath | undefined {
  let text = String(value);
  const extended = /^\\\\\?\\UNC\\([\s\S]+)$/iu.exec(text);
  if (extended?.[1] !== undefined) text = `\\\\${extended[1]}`;
  // The client resource provider normalizes UNC to forward slashes; accept
  // both before parsing a single canonical shape.
  if (text.startsWith("//")) text = `\\\\${text.slice(2).replaceAll("/", "\\")}`;
  const match = /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\([\s\S]*))?$/iu.exec(text);
  if (match?.[1] === undefined) return undefined;
  const distro = match[1];
  const rest = (match[2] ?? "").replaceAll("\\", "/");
  return { distro, linuxPath: normalizeLinuxPath(rest) };
}

/**
 * Parse one PowerShell `Win32_MappedLogicalDisk` record.
 * @param value - deserialized JSON record.
 * @returns a mapping when the drive targets a WSL provider root, else undefined.
 */
export function parseMappedDriveRecord(value: unknown): WslDriveMapping | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const device = record.DeviceID ?? record.deviceID;
  const provider = record.ProviderName ?? record.providerName;
  if (typeof device !== "string" || typeof provider !== "string") return undefined;
  if (!/^[A-Za-z]:$/u.test(device.trim())) return undefined;
  const drive = device.trim().toUpperCase();
  // Walk the separators off instead of `/[\\/]+$/`: that regex backtracks
  // quadratically on a long run of separators, and this module stays free of
  // imports, so `paths.js` is not an option here.
  const providerTrimmed = provider.trim();
  let end = providerTrimmed.length;
  while (end > 0 && (providerTrimmed[end - 1] === "/" || providerTrimmed[end - 1] === "\\")) end -= 1;
  const unc = providerTrimmed.slice(0, end);
  const providerPath = parseWslUnc(unc);
  if (providerPath === undefined) return undefined;
  // A drive mapped to a subdirectory maps the drive root to that subdirectory.
  // Only a provider-root mapping is a drop-in replacement for any /path, so
  // deeper targets are ignored rather than silently dropping their prefix.
  if (providerPath.linuxPath !== "/") return undefined;
  const canonical = `\\\\wsl.localhost\\${providerPath.distro}`;
  return { drive, root: `${drive}\\`, distro: providerPath.distro, unc: canonical };
}

/**
 * Parse the JSON printed by the Windows mapping probe. Accepts one record or
 * an array; malformed or non-WSL records are ignored rather than failing all.
 * @param stdout - PowerShell UTF-8 JSON output, with or without a leading BOM.
 * @returns WSL drive mappings sorted by drive letter.
 */
export function parseWslDriveMappings(stdout: string): WslDriveMapping[] {
  const text = String(stdout).replace(/^\uFEFF/u, "").trim();
  if (text.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return [];
  }
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const mappings = new Map<string, WslDriveMapping>();
  for (const record of records) {
    const mapping = parseMappedDriveRecord(record);
    if (mapping !== undefined && !mappings.has(mapping.drive)) mappings.set(mapping.drive, mapping);
  }
  return [...mappings.values()].sort((left, right) => left.drive.localeCompare(right.drive));
}

/**
 * Pick the mapping that exposes one distribution. Multiple drive letters may
 * name the same root; the lowest letter is stable and predictable.
 * @param mappings - detected mappings.
 * @param distro - WSL distribution name, compared case-insensitively.
 * @returns the chosen mapping, or undefined when the distribution is not mapped.
 */
export function mappingForDistro(mappings: readonly WslDriveMapping[], distro: string | undefined): WslDriveMapping | undefined {
  if (distro === undefined || distro.length === 0) return undefined;
  const wanted = distro.toLowerCase();
  return mappings.filter((mapping) => mapping.distro.toLowerCase() === wanted)
    .sort((left, right) => left.drive.localeCompare(right.drive))[0];
}

/**
 * Lexically normalize an absolute Linux path, clamping `..` at the root.
 * @param path - absolute `/`-separated path.
 * @returns the normalized absolute path.
 */
function normalizeLinuxPath(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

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
export function mappedWindowsPath(
  input: string,
  mapping: WslDriveMapping,
  cwd?: string,
): string | undefined {
  const text = String(input);
  if (text.length === 0 || /[\u0000-\u001f\u007f]/u.test(text)) return undefined;
  let linux: string | undefined;
  const unc = parseWslUnc(text);
  if (unc !== undefined) {
    if (unc.distro.toLowerCase() !== mapping.distro.toLowerCase()) return undefined;
    linux = unc.linuxPath;
  } else if (text.startsWith("//")) {
    // A forward-slash UNC share is absolute in its own right and is not a
    // POSIX path: rejecting it before `startsWith("/")` keeps a foreign
    // `//server/share` from being mapped onto a drive path.
    return undefined;
  } else if (text.startsWith("/")) {
    linux = text;
  } else if (text.startsWith("\\") && !text.startsWith("\\\\") && !/^[A-Za-z]:[\\/]/u.test(text)) {
    linux = text.replaceAll("\\", "/");
  } else if (/^[A-Za-z]:/u.test(text) || text.startsWith("\\\\") || text.startsWith("//")) {
    return undefined;
  } else if (cwd !== undefined) {
    const base = parseWslUnc(cwd);
    if (base === undefined || base.distro.toLowerCase() !== mapping.distro.toLowerCase()) return undefined;
    linux = `${base.linuxPath.replace(/\/+$/u, "")}/${text.replaceAll("\\", "/")}`;
  }
  if (linux === undefined) return undefined;
  // Windows cannot address a literal backslash in a Linux filename through a
  // drive path; leave such unusual inputs to the native WSL resolver.
  if (linux.includes("\\")) return undefined;
  const normalized = normalizeLinuxPath(linux);
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment.includes(":"))) return undefined;
  return segments.length === 0 ? `${mapping.drive}\\` : `${mapping.drive}\\${segments.join("\\")}`;
}
