/**
 * Host-side plumbing for the optional native in-distro agent (ADR 0002).
 *
 * The shell agent is the shipped peer. This module is the opt-in path that
 * lets the host run the native binary instead, for the session runtime
 * and shared reader:
 *
 *   1. read the binary from a host path (`DSH_WSL_AGENT_NATIVE`);
 *   2. sha256 it and refuse an architecture the binary was not built for;
 *   3. stream it into `~/.local/lib/dsh-wsl/agent/<sha>/dsh-wsl-agent` inside the
 *      distro, chmod 0755, and verify the distro-side digest;
 *   4. hand the resulting Linux path to the session-runtime factory.
 *
 * The binary is never executed from `/mnt/c` (DrvFs is often `noexec`), and a
 * failed copy falls back to the shell agent — this module never throws to the
 * command path.
 *
 * A prepared backend is remembered; a failed preparation is not. It describes
 * the machine as it is at that moment (a distro still starting, a cache
 * directory not executable yet), and remembering it would keep the shell
 * agent on a distro whose native binary works the moment the user fixes it —
 * without the app restart nothing tells them to take. The reason of the last
 * failure is kept for {@link nativeBackendFailure}, so a diagnosis can say
 * why the reads run on the shell agent.
 *
 * This is a TypeScript source built to `lib/native-agent.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/native-agent
 */
/** The host environment variable naming the native binary to opt in. */
export declare const NATIVE_AGENT_ENV = "DSH_WSL_AGENT_NATIVE";
/**
 * Parse a `sha256sum` manifest into `{ path: lowercase sha256 }`.
 * Blank lines and `#` comments are ignored; any other line that does not
 * match `<64 lowercase hex>[space or tab][*]<path>` fails closed — a corrupt
 * manifest must never silently turn into an empty allow-list.
 *
 * @param text - the manifest text (`SHASUMS256.txt`).
 * @returns the map from manifest path to expected sha256 hex digest.
 */
export declare function parseNativeShasums(text: string): Map<string, string>;
/**
 * The in-distro copy/verify script. The digest is embedded so `sh` needs no
 * second argument and the cache path is derived from the content; stdout is
 * the final Linux path the session runtime should execute.
 *
 * The binary lands OUTSIDE `~/.cache`: that directory is a one-click writable
 * root, and a confined command that could rewrite the cached agent (and its
 * self-reported digest) would run unsandboxed on the next resident start.
 * The write goes to a private temp file, is verified and trial-executed, and
 * only then is moved into place — a mismatched, partial or unexecutable file
 * never becomes the cache entry.
 *
 * @param digest - lowercase hex sha256 of the binary.
 * @returns the `sh -c` body (binary on stdin).
 */
export declare function nativeCacheScript(digest: string): string;
/** The injectable edges. */
interface NativeBackendOptions {
    /** The `wsl.exe` path. */
    wslPath: string;
    /** The distro. */
    distro: string;
    /**
     * The host path override (the development variable); empty resolves the
     * packaged binary for the distro's architecture.
     */
    source: string;
    /** The plugin package root; tests and non-standard layouts substitute it. */
    packageRoot?: string;
    /** Read the binary (tests substitute). */
    readSource?: (path: string) => Promise<Buffer>;
    /** Run a host command and return stdout (tests substitute). */
    run?: (argv: string[]) => Promise<string>;
    /** Copy the binary and return the Linux path (tests substitute). */
    copy?: (script: string, binary: Buffer) => Promise<string>;
}
/** A prepared native binary: its in-distro path and the sha256 of its bytes. */
interface NativeBackendResult {
    /** The Linux path the session runtime spawns. */
    path: string;
    /** Lowercase hex sha256; the agent's HELLO digest must match it. */
    digest: string;
}
/**
 * Copy the binary into the distro and verify it. A success is cached per
 * `(wslPath, distro, source, packageRoot)` for the process, and callers that
 * arrive while one is in flight share it. A failure answers `undefined` to
 * its callers and is then forgotten — the next call tries again — but its
 * reason is kept for {@link nativeBackendFailure}.
 *
 * @param options - the transport, distro, source and injectables.
 * @returns the Linux binary path and digest, or undefined when unusable.
 */
export declare function ensureNativeBackend({ wslPath, distro, source, packageRoot, readSource, run, copy, }: NativeBackendOptions): Promise<NativeBackendResult | undefined>;
/**
 * Why the native agent could not be prepared for a distro, for a diagnosis.
 * The reads fall back to the shell agent either way; this says why they did.
 *
 * @param distro - the distro.
 * @param wslPath - the `wsl.exe` the preparation used.
 * @param source - the host-path override the preparation used.
 * @returns the last failure's reason, or undefined while none is recorded
 *   (never attempted, or the last attempt succeeded).
 */
export declare function nativeBackendFailure(distro: string, wslPath?: string, source?: string): string | undefined;
/**
 * Forget the cache and the recorded failures; tests only.
 */
export declare function clearNativeBackendCache(): void;
/**
 * Stream the binary to the distro on stdin, run the copy/verify script and
 * return its stdout (the cache path).
 *
 * Exported for its regression check; the copy path is injectable in
 * {@link ensureNativeBackend}.
 *
 * @param wslPath - the `wsl.exe` path.
 * @param distro - the distro.
 * @param script - the copy/verify script.
 * @param binary - the binary bytes.
 * @returns the Linux path printed by the script.
 */
export declare function copyBinary(wslPath: string, distro: string, script: string, binary: Buffer): Promise<string>;
/** The session runtime's agent backend, from `wsl-shell.agentBackend`. */
export type AgentBackend = "auto" | "native" | "shell";
/**
 * Record the selected backend. The session runtime is shared by the shell and
 * filesystem providers, so this one process-wide value is what both read when
 * they prepare their runtime; it is set from the `wsl-shell` config.
 *
 * @param mode - the selected backend.
 */
export declare function configureAgentBackend(mode: AgentBackend): void;
/** @returns the configured backend (for diagnostics and tests). */
export declare function configuredAgentBackend(): AgentBackend;
/**
 * Select the native binary for a distro when the backend allows it.
 *
 * - `shell`: clear any native entry and use the shipped shell agent.
 * - `auto`: use the native binary when a source exists and copy/verify
 *   succeeds; otherwise stay on the shell agent.
 * - `native`: same preparation, but a missing source or a failed preparation
 *   throws a remedy instead of silently falling back.
 *
 * The source is the development override `DSH_WSL_AGENT_NATIVE`; the packaged
 * per-arch binary will be added by the packaging task and preferred over it.
 *
 * @param options - the transport, distro, setter and injectable prepare step.
 */
export declare function ensureNativeSessionAgent({ wslPath, distro, setNative, ensure, }: {
    /** The `wsl.exe` path. */
    wslPath: string;
    /** The resolved distro. */
    distro: string;
    /** Store (or clear, with an empty path) the distro's native entrypoint for one transport. */
    setNative: (distro: string, path: string, digest: string, wslPath: string) => void;
    /** Prepare the binary; tests substitute. */
    ensure?: (options: NativeBackendOptions) => Promise<NativeBackendResult | undefined>;
}): Promise<void>;
export {};
