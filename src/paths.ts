/**
 * Path translation between the three coordinate systems a WSL-backed session
 * touches:
 *
 *   1. Linux/POSIX paths inside the distro   /home/andy/proj/src/a.ts
 *   2. WSL's Windows UNC share               \\wsl.localhost\ubuntu\home\andy\proj\src\a.ts
 *   3. The Windows filesystem itself         C:\Users\andyz\...  ->  /mnt/c/Users/andyz/...
 *
 * The harness host can reach (2) directly with Node's fs, which is what makes
 * reads and ripgrep searches work without any in-distro helper. Commands must
 * run inside the distro, so the shell executor speaks (1).
 *
 * These helpers are pure and dependency-free so they can be unit-tested without
 * booting Cordis.
 *
 * This is a TypeScript source built to `lib/paths.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/paths
 */

import { posix } from "node:path";

/**
 * The WSL UNC share prefix Node can read. `\\wsl$\<distro>\...` is the legacy
 * spelling. Both separator styles are accepted: the client's resource
 * addresses normalize a UNC to forward slashes (`//wsl.localhost/<distro>/...`)
 * before the Host filesystem sees it, and that spelling names the same share.
 * So does the extended-length form the Windows APIs hand back for a UNC path
 * (`\\?\UNC\wsl.localhost\<distro>\...` — Node's `fs.realpath.native` returns
 * it): it names the same share, and must not read as a host path the distro
 * would be routed around for.
 */
const UNC_RE = /^(?:[\\/]{2}[?.][\\/]UNC[\\/]|[\\/]{2})wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/]([\s\S]*))?$/i;
const DRIVE_RE = /^([A-Za-z]):[\\/]([\s\S]*)$/;

/** A distro identity and the Linux path inside it, as {@link uncToPosix} returns. */
export interface DistroPath {
  /** The distro name the UNC named. */
  distro: string;
  /** An absolute POSIX path inside that distro. */
  linuxPath: string;
}

/**
 * What the two world-path translators may consult: the pinned distro and the
 * fallback directory for relative input.
 */
interface WorldPathOptions {
  /**
   * The pinned distro, which maps a POSIX-absolute input onto its UNC identity
   * in {@link toWorldPath}.
   */
  distro?: string;
  /** The directory relative input resolves against. */
  cwd?: string;
}

/**
 * Normalize Windows separators without touching a POSIX path.
 *
 * @param value - the path to normalize.
 * @returns the same path with `/` written as `\`.
 */
function toWindowsSlashes(value: string): string {
  return String(value).replace(/\//g, "\\");
}

/**
 * Whether a string is the WSL UNC share rather than an ordinary Windows path.
 *
 * @param value - candidate path.
 * @returns true for `\\wsl.localhost\...`, `\\wsl$\...`, and their
 *   forward-slash spellings (`//wsl.localhost/...`, `//wsl$/...`).
 */
export function isWslUnc(value: string): boolean {
  return UNC_RE.test(String(value));
}

/**
 * Whether a string is POSIX-absolute. On Windows `path.isAbsolute('/home/x')`
 * is also true, so the WSL mapper must test this before falling back to the
 * host helpers.
 *
 * @param value - candidate path.
 * @returns true when the path starts with a single forward slash.
 */
export function isPosixAbsolute(value: string): boolean {
  return /^\/(?!\/)/.test(String(value));
}

/**
 * Strip duplicate and trailing separators and resolve `.`/`..` lexically.
 * The result is absolute; the caller has already checked the spelling.
 *
 * @param value - an absolute Linux path.
 * @returns the normalized path.
 */
export function normalizeLinuxPath(value: string): string {
  const segments: string[] = [];
  for (const segment of value.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/**
 * Whether one Linux path is the other or lies below it.
 *
 * @param path - the normalized candidate.
 * @param parent - the normalized parent.
 * @returns true when `path` is contained in `parent`.
 */
export function linuxPathContains(path: string, parent: string): boolean {
  if (parent === "/") return true;
  return path === parent || path.startsWith(`${parent}/`);
}

/**
 * Whether a path names a location only relative to a base. The fs provider
 * consults its default workdir exactly for this input; every absolute form —
 * POSIX, drive, WSL UNC, or any other UNC share — is a location in its own
 * right and short-circuits before a base is ever needed.
 *
 * @param value - candidate path.
 * @returns true when the path names no absolute location.
 */
export function isRelativeWorldPath(value: string): boolean {
  const text = String(value ?? "");
  if (text.length === 0) return false;
  return !isWslUnc(text) && !isPosixAbsolute(text) && !DRIVE_RE.test(text) && !text.startsWith("\\") && !text.startsWith("//");
}

/**
 * Drop every trailing `/` and `\\` in one pass, without a regex.
 *
 * A `/[\\/]+$/` does the same job, but the engine retries the anchor at every
 * separator it consumed, so a long run of separators costs quadratic time
 * (CodeQL `js/polynomial-redos`). This walk is linear whatever the input.
 *
 * @param value - the string to trim.
 * @returns the string without its trailing separators; a string of only
 *   separators becomes empty.
 */
export function stripTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end -= 1;
  return value.slice(0, end);
}

/**
 * Drop every trailing `/` in one pass, without a regex; see
 * {@link stripTrailingSeparators} for why.
 *
 * @param value - the string to trim.
 * @returns the string without its trailing slashes; a string of only slashes
 *   becomes empty.
 */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

/**
 * Drop trailing separators, keeping a bare root (`C:\`, `\\wsl.localhost\x\`) meaningful.
 *
 * @param value - the path to trim.
 * @returns the path without its trailing separators.
 */
function trimTrailingSeparators(value: string): string {
  return stripTrailingSeparators(value) || value;
}

/**
 * A UNC, drive, or (with a distro) Linux path as a comparable Windows key.
 * Windows semantics are case-insensitive and separator-tolerant, so the key is
 * lowercased and backslashed; a Linux path maps onto the distro's UNC share so
 * it can be compared with a target reached through that share.
 *
 * @param value - the path to key.
 * @param distro - the distro whose share a Linux path maps onto, if any.
 * @returns the key, or undefined when the path is not in that vocabulary.
 */
function toWindowsKey(value: string, distro?: string): string | undefined {
  const text = String(value ?? "");
  if (text.length === 0) return undefined;
  if (isWslUnc(text)) {
    const parsed = uncToPosix(text);
    if (parsed !== undefined) {
      let normalized = normalizeLinuxPath(parsed.linuxPath);
      const drvfs = /^\/mnt\/([A-Za-z])(\/.*)?$/u.exec(normalized);
      if (drvfs !== null && drvfs[1] !== undefined) normalized = `/mnt/${drvfs[1].toLowerCase()}${drvfs[2] ?? ""}`;
      // Only the SHARE (host + distro name) is case-insensitive. The Linux
      // path behind it is ext4: `/home/u/proj` and `/home/u/Proj` are two
      // directories, and folding the whole key made one pass for the other.
      return trimTrailingSeparators(uncShareKey(parsed.distro, toWindowsSlashes(normalized)));
    }
    return trimTrailingSeparators(toWindowsSlashes(text)).toLowerCase();
  }
  // A foreign UNC share is an absolute Windows path in its own right; keep
  // its key separate from WSL shares while comparing it case-insensitively
  // like Windows does.
  if (text.startsWith("\\") || text.startsWith("//")) {
    return trimTrailingSeparators(toWindowsSlashes(text)).toLowerCase();
  }
  if (DRIVE_RE.test(text)) {
    const drive = text.slice(0, 2).toLowerCase();
    const normalized = normalizeLinuxPath(`/${text.slice(2).replace(/\\/g, "/")}`);
    if (normalized === "/") return `${drive}\\`;
    return `${drive}${toWindowsSlashes(normalized)}`.toLowerCase();
  }
  if (distro !== undefined && distro !== "" && isPosixAbsolute(text)) {
    return trimTrailingSeparators(uncShareKey(distro, toWindowsSlashes(normalizeLinuxPath(text))));
  }
  return undefined;
}

/**
 * The share key of a distro path: the lowercased `\\wsl.localhost\<distro>`
 * prefix followed by the Linux path spelled with backslashes, case intact.
 *
 * @param distro - the distro name (compared case-insensitively by Windows).
 * @param linuxPathAsWindows - the Linux path with `\` separators.
 * @returns the key.
 */
function uncShareKey(distro: string, linuxPathAsWindows: string): string {
  return `\\\\wsl.localhost\\${String(distro).toLowerCase()}${linuxPathAsWindows.startsWith("\\") ? "" : "\\"}${linuxPathAsWindows}`;
}

/**
 * A POSIX-absolute path as a comparable key, normalized without trailing separators.
 *
 * @param value - the path to key.
 * @returns the key, or undefined when the path is not POSIX-absolute.
 */
function toPosixKey(value: string): string | undefined {
  const text = String(value ?? "");
  if (!isPosixAbsolute(text)) return undefined;
  return normalizeLinuxPath(text);
}

/**
 * Whether a world path is a granted root or lies beneath it, compared in the
 * coordinate system the two spellings share.
 *
 * A grant is written in the vocabulary of the world it governs: the Windows
 * sandbox hands out drive and UNC paths, while a distro-side grant is a Linux
 * path such as `/tmp`. Passing the distro maps a Linux grant onto the same UNC
 * share as the target, so `\\wsl.localhost\ubuntu\home\andy` can be compared
 * with `/home/andy`. Mixed pairs that share no vocabulary report no containment
 * — the conservative answer, never a textual guess.
 *
 * @param target - the path being tested, in any coordinate system.
 * @param root - the granted root, in any coordinate system.
 * @param options - the distro that maps a Linux root onto its UNC share.
 * @returns true when target is root itself or a descendant of it.
 */
export function isWorldPathUnder(target: string, root: string, options: WorldPathOptions = {}): boolean {
  const winTarget = toWindowsKey(target, options.distro);
  const winRoot = toWindowsKey(root, options.distro);
  if (winTarget !== undefined && winRoot !== undefined) {
    // A drive root keeps its separator in the key, so the child boundary is
    // "root already ends with one" rather than "append another".
    const prefix = winRoot.endsWith("\\") ? winRoot : `${winRoot}\\`;
    return winTarget === winRoot || winTarget.startsWith(prefix);
  }
  const posixTarget = toPosixKey(target);
  const posixRoot = toPosixKey(root);
  if (posixTarget !== undefined && posixRoot !== undefined) {
    return posixRoot === "/" || posixTarget === posixRoot || posixTarget.startsWith(`${posixRoot}/`);
  }
  return false;
}

/**
 * Map a Linux path inside a distro onto the UNC path the host can read.
 *
 * @param distro - distro name, e.g. `ubuntu`.
 * @param linuxPath - absolute Linux path, e.g. `/home/andy/proj`.
 * @returns the equivalent `\\wsl.localhost\<distro>\...` path.
 */
export function posixToUnc(distro: string, linuxPath: string): string {
  const rest = String(linuxPath).replace(/^\/+/, "").replace(/\//g, "\\");
  const unc = `\\\\wsl.localhost\\${distro}\\${rest}`;
  // Collapse a trailing run of backslashes to one, without a backtracking
  // regex; a path that does not end in one is left alone.
  let end = unc.length;
  while (end > 0 && unc[end - 1] === "\\") end -= 1;
  return end === unc.length ? unc : `${unc.slice(0, end)}\\`;
}

/**
 * Map a WSL UNC path back onto the distro and Linux path it names.
 *
 * @param uncPath - a `\\wsl.localhost\<distro>\...` path (either separator
 *   style); absent is not a UNC path.
 * @returns the distro and Linux path, or undefined for any other path.
 */
export function uncToPosix(uncPath?: string): DistroPath | undefined {
  const match = UNC_RE.exec(String(uncPath));
  if (!match?.[1]) return undefined;
  const rest = (match[2] ?? "").replace(/\\/g, "/");
  // Fold repeated separators (including the leading `//` a share-relative
  // `\\wsl.localhost\\ubuntu\\home` produces) and dot segments so every
  // consumer gets the same canonical Linux path. A trailing separator on a
  // non-root path stays: `normalizeWslNativeDirectoryPath` (and callers that
  // compare the exact spelling) have always observed it preserved.
  const normalized = normalizeLinuxPath(`/${rest}`);
  const linuxPath = normalized !== "/" && rest.endsWith("/") ? `${normalized}/` : normalized;
  return { distro: match[1], linuxPath };
}

/**
 * Whether a UNC path belongs to the named distro. Used to confine the WSL
 * filesystem backend to one distro instead of silently serving every mounted
 * share.
 *
 * @param uncPath - candidate UNC path.
 * @param distro - the distro this session is pinned to.
 * @returns true when the path is the same distro (case-insensitive).
 */
export function isUnderDistro(uncPath: string, distro: string): boolean {
  const parsed = uncToPosix(uncPath);
  return parsed !== undefined && parsed.distro.toLowerCase() === String(distro).toLowerCase();
}

/**
 * A WSL UNC that names a distro OTHER than the pinned one — the shape both
 * shell seams refuse: the shell executor will not run commands in it (running
 * there would mean silently switching distros on path similarity), and the
 * shell-env facts describe only the pinned distro, so a foreign session gets
 * no facts rather than another distro's home and shell.
 *
 * @param value - the candidate path (any spelling; non-UNC values are not foreign).
 * @param distro - the pinned distro name.
 * @returns true when the value is a WSL UNC under a different distro.
 */
export function isAnotherDistrosUnc(value: string, distro: string): boolean {
  return isWslUnc(value) && !isUnderDistro(value, distro);
}

/**
 * Translate a Windows drive path into its WSL interop mount.
 *
 * @param winPath - e.g. `C:\Users\andyz\Documents`.
 * @returns e.g. `/mnt/c/Users/andyz/Documents`, or undefined for a non-drive path.
 */
export function windowsToLinuxMount(winPath: string): string | undefined {
  const match = DRIVE_RE.exec(String(winPath));
  const drive = match?.[1];
  const rest = match?.[2];
  if (drive === undefined || rest === undefined) return undefined;
  return `/mnt/${drive.toLowerCase()}/${rest.replace(/\\/g, "/")}`;
}

/**
 * Translate a Windows drive's WSL interop mount back to its Windows spelling.
 *
 * Only the conventional single-letter drive automount is reversed; other
 * mounts such as `/mnt/wsl` or a directory named `/mnt/cdrom` stay Linux
 * paths. The result uses the uppercase drive letter and Windows separators,
 * matching `node:path`'s drive form on Windows.
 *
 * @param linuxPath - a Linux path such as `/mnt/c/Users/andyz/Documents`.
 * @returns e.g. `C:\Users\andyz\Documents`, or undefined when not a drive mount.
 */
export function linuxMountToWindows(linuxPath: string): string | undefined {
  const match = /^\/mnt\/([A-Za-z])(?:\/([\s\S]*))?$/.exec(String(linuxPath));
  if (match === null) return undefined;
  const drive = match[1];
  if (drive === undefined) return undefined;
  const rest = stripTrailingSlashes(match[2] ?? "");
  const base = `${drive.toUpperCase()}:\\`;
  return rest.length === 0 ? base : `${base}${rest.replace(/\//g, "\\")}`;
}

/**
 * Resolve a caller-supplied workdir into a path `wsl.exe --cd` accepts.
 *
 * Accepts every coordinate system, because the tool layer passes whatever the
 * session cwd is (a UNC path once the workspace is a WSL folder) while a human
 * editing the profile is likely to write a plain Linux path.
 *
 * @param value - the path to translate.
 * @param options - the fallback directory for relative input (the pinned distro is
 *   not an input: the mapping is coordinate-only and reads no pin).
 * @returns an absolute Linux path, or the input unchanged when it cannot be mapped.
 */
export function toLinuxPath(value: string, options?: { cwd?: string }): string {
  const text = String(value ?? "");
  if (text.length === 0) return text;
  const parsed = uncToPosix(text);
  if (parsed !== undefined) return posix.normalize(parsed.linuxPath);
  // A non-WSL UNC share cannot be addressed from inside the distro; leaving
  // the input intact (as `toWorldPath` does) avoids turning `//server/share`
  // into the Linux path `/server/share`.
  if (text.startsWith("//") || text.startsWith("\\\\")) return text;
  if (isPosixAbsolute(text)) return posix.normalize(text);
  const mounted = windowsToLinuxMount(text);
  if (mounted !== undefined) return posix.normalize(mounted);
  const base = options?.cwd ?? "/";
  const baseLinux = toLinuxPath(base);
  return posix.normalize(`${stripTrailingSlashes(baseLinux)}/${text.replace(/^\.\//, "")}`);
}

/**
 * Join a requested path onto a workspace root in the distro's Linux
 * coordinate system: UNC absolutes map to their Linux paths, POSIX absolutes
 * win over the root, and relative paths join onto it.
 *
 * This is the path half of the shipped `workspace-files` service's `ctx.fs`
 * calls: the routed backend receives the same path/`cwd` pairs a host
 * workspace would, so the stock service can serve a distro workspace without a
 * second implementation.
 *
 * @param linuxRoot - the workspace root in Linux form.
 * @param path - the requested path, in any coordinate system.
 * @returns the absolute Linux path.
 */
export function linuxJoin(linuxRoot: string, path: string): string {
  // The UNC check runs on the RAW spelling: the backslash-to-slash rewrite
  // below would leave `//wsl.localhost/...`, which the identity regex cannot
  // see.
  const parsed = uncToPosix(path);
  if (parsed !== undefined) return parsed.linuxPath.length > 0 ? parsed.linuxPath : "/";
  const text = String(path).replaceAll("\\", "/");
  if (text.startsWith("/")) return text.length > 1 ? text.replace(/\/+$/, "") : "/";
  const base = linuxRoot === "/" ? "" : linuxRoot;
  const joined = text.length === 0 ? base : `${base}/${text}`.replace(/\/\.(?=\/|$)/gu, "");
  return joined.length === 0 ? "/" : joined;
}

/**
 * Resolve a caller-supplied path into the UNC coordinate system the host's fs
 * calls use. Linux paths from the model, UNC paths from the harness, and
 * Windows paths from the host all have to land somewhere real.
 *
 * @param value - the path to translate.
 * @param options - the PINNED DISTRO (required: a POSIX-absolute input mints
 *   its UNC identity) and the fallback directory for relative input.
 * @returns an absolute host path (UNC for anything inside the distro).
 */
export function toWorldPath(value: string, options?: WorldPathOptions): string {
  const text = String(value ?? "");
  if (text.length === 0) return text;
  if (isWslUnc(text)) return toWindowsSlashes(text);
  // No distro fallback: an identity minted under a guessed distro name would
  // address a filesystem that does not exist.
  if (isPosixAbsolute(text)) {
    if (!options?.distro) return text;
    return posixToUnc(options.distro, text);
  }
  if (DRIVE_RE.test(text)) return toWindowsSlashes(text);
  // Any other UNC share is already a world path in its own right — the host
  // can open it directly, and joining it onto a base would name a file that
  // exists nowhere. Both the backslash and forward-slash (client normalized)
  // spellings are UNC here, never relative input.
  if (text.startsWith("\\") || text.startsWith("//")) return toWindowsSlashes(text);
  const base = options?.cwd ?? process.cwd();
  const baseWorld = toWorldPath(base, { distro: options?.distro });
  return `${stripTrailingSeparators(baseWorld)}\\${toWindowsSlashes(text).replace(/^\.\\/, "")}`;
}

/**
 * Undo the one thing a Windows host does to a Linux `displayPath` behind this
 * filesystem's back: host code that joins a distro path with `path.join`
 * (win32) — upstream `skill-filesystem` appending `SKILL.md` to a listed
 * directory is the known consumer — turns `/home/andy/skills` into
 * `\home\andy\skills\SKILL.md`: no drive letter, a leading backslash. Left
 * alone `toWorldPath` reads that as a drive-root-relative host path, which
 * `resolve` then refuses "from inside the distro", and the whole skill root
 * is skipped. A bare leading backslash without a drive was never servable
 * here, so reading it back as the Linux path it came from changes no
 * successful path. UNC shares and drive paths are returned untouched.
 *
 * @param value - a caller-supplied path.
 * @returns the path with backslashes read as separators of a POSIX-absolute path.
 */
export function hostJoinedPosixPath(value: string): string {
  const text = String(value ?? "");
  if (!text.startsWith("\\") || text.startsWith("\\\\") || DRIVE_RE.test(text)) return text;
  return text.replace(/\\/g, "/");
}

/**
 * Render a world path back into the form the model and the UI should see: a
 * Linux path inside the distro, and the ordinary Windows path everywhere else.
 * `FsTarget.targetKey` stays the UNC path (the contract treats it as opaque);
 * only `displayPath` is rewritten.
 *
 * @param worldPath - an absolute host path.
 * @param distro - the distro whose paths should be shown as Linux paths.
 * @returns the display path.
 */
export function toDisplayPath(worldPath: string, distro: string): string {
  const parsed = uncToPosix(worldPath);
  if (parsed !== undefined && parsed.distro.toLowerCase() === String(distro).toLowerCase()) return parsed.linuxPath;
  return String(worldPath);
}

/** The provider root of the WSL UNC share — the level that holds one entry per distro. */
export const UNC_PROVIDER_ROOT = "\\\\wsl.localhost";

/**
 * The UNC root of one distro, which is the mount point of that distro's `/`.
 * This is a complete UNC path (`\\server\share`), which is what the directory
 * picker's fully-qualified check requires and what the workspace registry
 * accepts as a project directory.
 *
 * @param distro - distro name.
 * @returns e.g. `\\wsl.localhost\ubuntu`.
 */
export function distroRoot(distro: string): string {
  return `${UNC_PROVIDER_ROOT}\\${distro}`;
}

/**
 * Whether a path names the WSL share's root rather than a distro inside it.
 * Both share spellings and a trailing separator are accepted.
 *
 * @param value - candidate path.
 * @returns true for `\\wsl.localhost` and `\\wsl$` in any casing.
 */
export function isProviderRoot(value: string): boolean {
  const trimmed = stripTrailingSeparators(String(value)).toLowerCase();
  return trimmed === UNC_PROVIDER_ROOT.toLowerCase() || trimmed === "\\\\wsl$";
}

/**
 * Whether a host-coordinate path targets an entry inside (or the root of) a
 * Windows `.asar` archive. Desktop installs package `node_modules` (including
 * built-in skills) inside `app.asar`: Electron's host `LocalFileSystem` reads
 * `.asar` transparently as a virtual directory, whereas the Linux kernel sees
 * only a regular file under `/mnt/<drive>/.../app.asar`.
 *
 * Lexical `.` and `..` normalization runs before matching segments so
 * traversal such as `C:\app\resources\app.asar\..\secret.txt` resolves outside
 * the archive and returns `false`. Never matches WSL UNC or POSIX paths.
 *
 * @param value - caller-supplied path.
 * @param cwd - optional base directory for relative input.
 * @returns true when the normalized Windows drive path passes through a `*.asar` segment.
 */
export function isHostAsarPath(value: string, cwd?: string): boolean {
  const raw = String(value ?? "");
  if (raw.length === 0 || isWslUnc(raw) || isPosixAbsolute(raw)) return false;
  let combined = raw;
  if (isRelativeWorldPath(raw)) {
    if (cwd === undefined || !DRIVE_RE.test(cwd)) return false;
    combined = `${stripTrailingSeparators(cwd)}\\${raw}`;
  }
  const match = DRIVE_RE.exec(combined);
  if (match === null) return false;
  const segments: string[] = [];
  for (const segment of (match[2] ?? "").split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.some((segment) => segment.length > 5 && segment.toLowerCase().endsWith(".asar"));
}
