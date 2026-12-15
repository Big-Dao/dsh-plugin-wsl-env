/**
 * The bwrap provenance marker that keeps a confined profile in the distro it
 * was resolved for. Kept out of `sandbox-route.js` for HMR compatibility: a
 * live session can retain the previous release's copy of that module, which
 * does not export names added since, so the incoming provider must not import
 * them from it.
 *
 * @module dsh-plugin-wsl-env/sandbox-profile-distro
 */

/** The profile's closing separator: the caller's program follows it. */
const SEPARATOR = "--";

/**
 * The bwrap `--setenv` name carrying which distro a root-plane profile was
 * built for. `confine()` resolves deny/socket masks, writable roots and the
 * workspace check inside ONE distro; the spawn side must run the profile in
 * that same distro rather than trusting the launch directory, which a caller
 * may point at another distro. `sandboxSpawnRewrite` reads and strips the
 * marker before launching, so the confined program never sees it.
 */
export const SANDBOX_DISTRO_ENV = "DSH_WSL_SANDBOX_DISTRO";

/**
 * Attach the provenance marker to a profile `confine()` built for `distro`.
 *
 * @param argv - the confined argv (`bwrap ... -- program ...`).
 * @param distro - the distro the profile was resolved and checked in.
 * @returns a copy carrying the marker before the separator.
 */
export function markSandboxProfileDistro(argv: readonly string[], distro: string): string[] {
  const separator = argv.indexOf(SEPARATOR);
  if (separator < 0) return [...argv];
  return [...argv.slice(0, separator), "--setenv", SANDBOX_DISTRO_ENV, distro, ...argv.slice(separator)];
}

/**
 * Read and strip the bwrap provenance marker from one profile argv. A
 * malformed or conflicting marker fails closed; an unmarked argv (a manually
 * assembled profile in tests) is returned unchanged.
 *
 * @param argv - the profile argv to inspect.
 * @returns the stripped argv and the marked distro, if any.
 */
export function takeProfileDistro(argv: readonly string[]): { argv: string[], distro?: string } {
  const separator = argv.indexOf(SEPARATOR);
  if (separator < 0) return { argv: [...argv] };
  const kept: string[] = [];
  let distro: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (i < separator && arg === "--setenv" && argv[i + 1] === SANDBOX_DISTRO_ENV) {
      const value = argv[i + 2];
      if (value === undefined || i + 2 >= separator) {
        throw new Error("dsh-plugin-wsl-env: the confined profile carries a malformed distro marker; refusing to run it");
      }
      if (distro !== undefined && distro !== value) {
        throw new Error(`dsh-plugin-wsl-env: the confined profile names two distros (${JSON.stringify(distro)}, ${JSON.stringify(value)}); refusing to run it`);
      }
      distro = value;
      i += 2;
      continue;
    }
    kept.push(arg);
  }
  return { argv: kept, ...(distro === undefined ? {} : { distro }) };
}
