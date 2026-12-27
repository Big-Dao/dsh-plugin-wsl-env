/**
 * Peer-free local state persistence helpers: resolving `$DSH_HOME` consistently
 * and writing JSON files atomically through a same-directory temporary file.
 *
 * This is a TypeScript source built to `lib/state-io.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/state-io
 */
/** Resolve the DSH home directory from `DSH_HOME`, falling back to `<home>/.dsh`. */
export declare function resolveDshHome(env?: Readonly<Record<string, string | undefined>>, home?: string): string;
/** Write JSON atomically via a same-directory temp file and `renameSync`. */
export declare function atomicWriteJson(filePath: string, value: unknown, options?: {
    mode?: number;
    pretty?: boolean;
}): void;
