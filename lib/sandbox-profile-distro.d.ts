/**
 * The bwrap provenance marker that keeps a confined profile in the distro it
 * was resolved for. Kept out of `sandbox-route.js` for HMR compatibility: a
 * live session can retain the previous release's copy of that module, which
 * does not export names added since, so the incoming provider must not import
 * them from it.
 *
 * @module dsh-plugin-wsl-env/sandbox-profile-distro
 */
/**
 * The bwrap `--setenv` name carrying which distro a root-plane profile was
 * built for. `confine()` resolves deny/socket masks, writable roots and the
 * workspace check inside ONE distro; the spawn side must run the profile in
 * that same distro rather than trusting the launch directory, which a caller
 * may point at another distro. `sandboxSpawnRewrite` reads and strips the
 * marker before launching, so the confined program never sees it.
 */
export declare const SANDBOX_DISTRO_ENV = "DSH_WSL_SANDBOX_DISTRO";
/**
 * Attach the provenance marker to a profile `confine()` built for `distro`.
 *
 * @param argv - the confined argv (`bwrap ... -- program ...`).
 * @param distro - the distro the profile was resolved and checked in.
 * @returns a copy carrying the marker before the separator.
 */
export declare function markSandboxProfileDistro(argv: readonly string[], distro: string): string[];
/**
 * Read and strip the bwrap provenance marker from one profile argv. A
 * malformed or conflicting marker fails closed; an unmarked argv (a manually
 * assembled profile in tests) is returned unchanged.
 *
 * @param argv - the profile argv to inspect.
 * @returns the stripped argv and the marked distro, if any.
 */
export declare function takeProfileDistro(argv: readonly string[]): {
    argv: string[];
    distro?: string;
};
