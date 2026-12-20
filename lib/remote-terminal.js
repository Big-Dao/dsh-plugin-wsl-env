/**
 * Terminal cwd routing for official remote-workspace placeholders.
 *
 * A remote workspace has only an empty local placeholder. Starting the
 * right-hand terminal there would either open Windows PowerShell in an empty
 * folder or a distro shell in the placeholder. This route maps the marker to
 * the same WSL distro and its real cwd before the existing wsl.exe compose
 * path builds the terminal argv.
 *
 * @module dsh-plugin-wsl-env/remote-terminal
 */
import { mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
/** Default handle name `wsl-<distro>` → its distro suffix; empty when custom. */
export function distroFromWslHandle(host) {
    return host.startsWith("wsl-") ? host.slice(4).trim() : "";
}
/**
 * Resolve a local cwd under a remote-workspace placeholder to its WSL terminal
 * target. Outside the store (or when store is empty) returns undefined.
 *
 * @param store - official placeholder store path.
 * @param cwd - local terminal working directory.
 * @param resolveDistro - resolves the distro for one execution-host handle.
 */
export function remoteTerminalRoute(store, cwd, resolveDistro) {
    if (store.length === 0)
        return undefined;
    const mapped = mapRemoteWorkspaceLocalPathSync(store, cwd);
    if (mapped === undefined)
        return undefined;
    const distro = resolveDistro(mapped.host).trim();
    if (distro.length === 0) {
        throw new Error(`wsl-subprocess: cannot determine a WSL distro for remote workspace host ${JSON.stringify(mapped.host)}; give the environment-wsl registration its distro displayName or default wsl-<distro> handle`);
    }
    return { distro, linuxCwd: mapped.remotePath };
}
