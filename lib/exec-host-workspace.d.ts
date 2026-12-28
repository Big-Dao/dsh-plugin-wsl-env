/**
 * Layer B WSL workspace path normalization.
 *
 * @module dsh-plugin-wsl-env/exec-host-workspace
 */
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
export declare function normalizeWslNativeDirectoryPath(value: string | undefined, distro: string, field: string): string | undefined;
