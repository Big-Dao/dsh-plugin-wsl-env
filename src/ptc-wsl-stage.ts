/**
 * Peer-free resolution, validation, and content-addressed WSL staging for the
 * PTC child worker bundle (`@deepseek-ai/dsh-ptc-runtime-node/process`) and
 * the plugin's multiplexing launcher (`WSL_PTC_LAUNCHER_SOURCE`).
 *
 * This is a TypeScript source built to `lib/ptc-wsl-stage.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-wsl-stage
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stagedPtcAssets } from "./environment-install-caches.js";
import { DIGEST_RE, copyStdinToDistro } from "./environment-installer-primitives.js";
import { homeSubpathSymlinkGuardLines } from "./owned-path.js";
import { WSL_PTC_LAUNCHER_DIGEST, WSL_PTC_LAUNCHER_SOURCE } from "./ptc-wsl-launcher.js";
import { DEFAULT_WSL_PATH, raceProbeAbort } from "./wsl.js";

const SAFE_FILE_NAME_RE = /^[A-Za-z0-9._-]+$/u;
const PTC_PROCESS_SPECIFIER = "@deepseek-ai/dsh-ptc-runtime-node/process";

/** Options for {@link resolveDefaultPtcProcessPath}. */
export interface ResolvePtcProcessOptions {
  /** Explicit host path override; returned verbatim when non-empty. */
  bootstrapPath?: string;
  /** Additional module resolution anchor paths or file URLs. */
  searchAnchors?: readonly string[];
}

/**
 * Locate the self-contained upstream `@deepseek-ai/dsh-ptc-runtime-node/process`
 * (`lib/process.js`) bundle from the host package graph without importing it.
 *
 * @param options - optional explicit path override and extra resolution anchors.
 * @returns absolute host path to `process.js`.
 */
export function resolveDefaultPtcProcessPath(options?: ResolvePtcProcessOptions): string {
  const explicit = options?.bootstrapPath?.trim() ?? "";
  if (explicit.length > 0) return explicit;
  const anchors: string[] = [import.meta.url];
  if (typeof process.argv[1] === "string" && process.argv[1].length > 0) {
    anchors.push(process.argv[1]);
  }
  anchors.push(pathToFileURL(join(process.cwd(), "package.json")).href);
  for (const extra of options?.searchAnchors ?? []) {
    if (extra.length > 0) anchors.push(extra);
  }
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      return req.resolve(PTC_PROCESS_SPECIFIER);
    } catch {
      // Try next resolution anchor.
    }
  }
  throw new Error(
    `ptc-runtime-wsl: could not resolve ${PTC_PROCESS_SPECIFIER} from the host installation; ` +
    "set ptcBootstrapPath explicitly or upgrade the DSH host.",
  );
}

/**
 * Validate that a candidate PTC worker bundle contains the expected entry
 * symbols (`openInheritedControlChannel` and `runNodeMain`).
 *
 * @param bytes - bundle contents.
 * @param sourcePath - path used in error diagnostics.
 */
export function validatePtcProcessBundle(bytes: Buffer | string, sourcePath: string): void {
  const text = typeof bytes === "string" ? bytes : bytes.toString("utf8");
  if (text.trim().length === 0 || !text.includes("openInheritedControlChannel") || !text.includes("runNodeMain")) {
    throw new Error(
      `ptc-runtime-wsl: bundle "${sourcePath}" is not a valid PTC worker bundle ` +
      "(expected openInheritedControlChannel and runNodeMain).",
    );
  }
}

/**
 * Build the distro-side `sh -c` script that atomically stages a PTC asset into
 * `$HOME/.cache/dsh-wsl/ptc/<category>/<digest>/<fileName>` with symlink guards
 * and sha256 verification before moving it into place.
 *
 * @param category - asset subdirectory (`"process"` or `"launcher"`).
 * @param fileName - basename inside the digest directory.
 * @param digest - lowercase 64-char hex sha256 digest.
 * @returns shell script expecting asset bytes on stdin and printing the final path.
 */
export function ptcAssetCacheScript(category: "process" | "launcher", fileName: string, digest: string): string {
  if (!DIGEST_RE.test(digest)) {
    throw new RangeError(`Invalid PTC asset sha256 digest "${digest}".`);
  }
  if (!SAFE_FILE_NAME_RE.test(fileName)) {
    throw new RangeError(`Invalid PTC asset file name "${fileName}".`);
  }
  const segments = [".cache", "dsh-wsl", "ptc", category, digest];
  return [
    "set -e",
    "umask 077",
    ...homeSubpathSymlinkGuardLines("dsh_owned_cache", segments, `dsh-ptc-${category}-cache`),
    `dir="$HOME/.cache/dsh-wsl/ptc/${category}/${digest}"`,
    `target="$dir/${fileName}"`,
    `if [ -r "$target" ] && [ "$(sha256sum "$target" | cut -d' ' -f1)" = "${digest}" ]; then printf '%s' "$target"; exit 0; fi`,
    'mkdir -p "$dir"',
    'tmp="$target.$$.tmp"',
    'cat > "$tmp"',
    'chmod 0644 "$tmp"',
    'got=$(sha256sum "$tmp" | cut -d\' \' -f1)',
    `[ "$got" = "${digest}" ] || { rm -f "$tmp"; echo digest-mismatch >&2; exit 1; }`,
    'mv -f "$tmp" "$target"',
    'printf "%s" "$target"',
  ].join("\n");
}

/** Shared staging options for PTC assets. */
export interface StagePtcAssetOptions {
  /** Target WSL distro name (empty uses WSL default). */
  distro: string;
  /** `wsl.exe` path or `.mjs` test fake. */
  wslPath?: string;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Injectable distro copy runner (tests substitute). */
  copy?: (script: string, bytes: Buffer, signal?: AbortSignal) => Promise<string>;
}

/** Options for {@link stagePtcProcess}. */
export interface StagePtcProcessOptions extends StagePtcAssetOptions {
  /** Optional explicit host path to `process.js`. */
  bootstrapPath?: string;
  /** Additional resolution anchors forwarded to {@link resolveDefaultPtcProcessPath}. */
  searchAnchors?: readonly string[];
  /** Injectable host reader (tests substitute). */
  readSource?: (path: string) => Promise<Buffer>;
}

async function stageAsset(
  category: "process" | "launcher",
  fileName: string,
  digest: string,
  bytes: Buffer,
  options: StagePtcAssetOptions,
  customHooks: boolean,
): Promise<string> {
  const wslPath = options.wslPath ?? DEFAULT_WSL_PATH;
  // WSL distro names are case-insensitive and a handle suffix may be spelled
  // differently from the registry's displayName; one distro, one cache entry.
  const cacheKey = `${wslPath}\u0000${options.distro.toLowerCase()}\u0000${category}\u0000${digest}`;
  const existing = customHooks ? undefined : stagedPtcAssets.get(cacheKey);
  if (existing !== undefined) return raceProbeAbort(existing, options.signal);
  const script = ptcAssetCacheScript(category, fileName, digest);
  const copy = options.copy ?? ((body: string, data: Buffer, signal?: AbortSignal) => copyStdinToDistro(wslPath, options.distro, body, data, signal));
  // Shared cache promises must not bind to the first caller's signal.
  const pending = copy(script, bytes, customHooks ? options.signal : undefined).then((linuxPath) => {
    const trimmed = linuxPath.trim();
    if (trimmed.length === 0) {
      throw new Error(`distro "${options.distro || "default"}" returned an empty PTC ${category} path`);
    }
    return trimmed;
  });
  if (!customHooks) {
    stagedPtcAssets.set(cacheKey, pending);
    pending.catch(() => {
      if (stagedPtcAssets.get(cacheKey) === pending) stagedPtcAssets.delete(cacheKey);
    });
  }
  return raceProbeAbort(pending, options.signal);
}

/**
* Deploy `@deepseek-ai/dsh-ptc-runtime-node/process` (`lib/process.js`) into
 * `$HOME/.cache/dsh-wsl/ptc/process/<sha256>/process.mjs` inside the distro.
 * The `.mjs` extension matters: the cache directory has no `package.json`,
 * so a `.js` name would make Node re-detect the module format on every start
 * and print a `MODULE_TYPELESS_PACKAGE_JSON` warning into the worker's output.
 *
 * @param options - distro, transport, optional override path, and test seams.
 * @returns staged Linux path inside the distro.
 */
export async function stagePtcProcess(options: StagePtcProcessOptions): Promise<string> {
  const sourcePath = resolveDefaultPtcProcessPath({
    ...(options.bootstrapPath === undefined ? {} : { bootstrapPath: options.bootstrapPath }),
    ...(options.searchAnchors === undefined ? {} : { searchAnchors: options.searchAnchors }),
  });
  const readSource = options.readSource ?? ((path: string) => readFile(path));
  const bytes = await readSource(sourcePath);
  validatePtcProcessBundle(bytes, sourcePath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const customHooks = options.readSource !== undefined || options.copy !== undefined;
  return stageAsset("process", "process.mjs", digest, bytes, options, customHooks);
}

/**
 * Deploy `WSL_PTC_LAUNCHER_SOURCE` into
 * `$HOME/.cache/dsh-wsl/ptc/launcher/<sha256>/launcher.mjs` inside the distro.
 *
 * @param options - distro, transport, and optional test seams.
 * @returns staged Linux path inside the distro.
 */
export async function stagePtcLauncher(options: StagePtcAssetOptions): Promise<string> {
  const bytes = Buffer.from(WSL_PTC_LAUNCHER_SOURCE, "utf8");
  const customHooks = options.copy !== undefined;
  return stageAsset("launcher", "launcher.mjs", WSL_PTC_LAUNCHER_DIGEST, bytes, options, customHooks);
}
