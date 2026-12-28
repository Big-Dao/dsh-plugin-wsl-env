/**
 * Layer B WSL workspace path normalization.
 *
 * @module dsh-plugin-wsl-env/exec-host-workspace
 */
import { isPosixAbsolute, isWslUnc, toLinuxPath, uncToPosix } from "./paths.js";
/** Whether path is a WSL UNC path backed by a Windows drive mount. */
function isWindowsDriveBackedLinuxPath(path) {
    return /^\/mnt\/[a-zA-Z](?:\/|$)/u.test(path);
}
/**
 * Validate and normalize one configured Layer B execution directory. A Linux
 * absolute path or a WSL UNC path of the same distro is accepted; Windows
 * drive paths, foreign UNC shares and `/mnt/<drive>` are rejected because
 * they represent a Windows filesystem, not a WSL-native workspace.
 *
 * @param value - configured cwd or workspaceRoot; empty/undefined is unset.
 * @param distro - target WSL distro (empty means the default distro).
 * @param field - configuration key named in the error.
 * @returns Linux absolute path, or undefined when the input is empty.
 */
export function normalizeWslNativeDirectoryPath(value, distro, field) {
    const raw = value?.trim() ?? "";
    if (raw.length === 0)
        return undefined;
    if (raw.includes("\0"))
        throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} contains a NUL byte`);
    let linuxPath;
    if (isWslUnc(raw)) {
        const parsed = uncToPosix(raw);
        if (parsed === undefined)
            throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} is not a valid WSL directory`);
        const targetDistro = distro.trim();
        if (targetDistro.length > 0 && targetDistro.toLowerCase() !== parsed.distro.toLowerCase()) {
            throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} belongs to distro "${parsed.distro}", not "${targetDistro}"`);
        }
        // Fold `..`, `.` and repeated separators BEFORE the drive-mount refusal:
        // `\\wsl.localhost\<d>\home\u\..\..\mnt\c` names `/mnt/c` but does not
        // match the `/mnt/<drive>` pattern until normalized.
        linuxPath = toLinuxPath(parsed.linuxPath);
    }
    else if (/^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith("\\\\") || raw.startsWith("//")) {
        throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} is a Windows path, not a WSL-native directory`);
    }
    else {
        if (!isPosixAbsolute(raw)) {
            throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} is not a WSL-native absolute directory`);
        }
        linuxPath = toLinuxPath(raw);
    }
    if (!isPosixAbsolute(linuxPath) || isWindowsDriveBackedLinuxPath(linuxPath)) {
        throw new RangeError(`environment-wsl: ${field} ${JSON.stringify(raw)} resolves to ${JSON.stringify(linuxPath)}, which is not a WSL-native directory (Windows drive mounts under /mnt/<drive> are refused)`);
    }
    return linuxPath;
}
