/**
 * The extra directories a WSL confinement grants read-write under
 * `workspace-write`, and the one-time check that they are usable.
 *
 * `workspace-write` grants the session workspace and the distro's temp areas —
 * nothing under the user's home. Toolchains do not stay inside the workspace:
 * npm writes `~/.npm`, pnpm writes its store under `~/.local/share/pnpm`,
 * cargo writes `~/.cargo/registry`, and a linked Git worktree writes the
 * shared `.git` directory. This module turns the operator's grants (the plugin
 * rows' `writableRoots` plus the shared policy's `additionalWritableRoots`)
 * into the Linux paths the bwrap profile binds.
 *
 * ## Why the roots are filtered
 *
 * A grant is bound rw into the distro's mount table. If the bound path could
 * be replaced by a symlink after the check, the next command would bind the
 * link's target — the classic grant-redirection escape. The model can write
 * only the workspace and the temp areas (`/tmp`, `/var/tmp`, `/dev/shm`), so a grant whose parent is writable
 * is not merely redundant, it is a redirection risk. Candidates already
 * writable (inside the workspace, `/tmp` or `/dev/shm`) and candidates nested
 * inside another grant are therefore dropped, not bound. Every effective root
 * has a read-only parent, which is what makes the one-time physical-path
 * check below sufficient for the model threat model.
 *
 * This module is peer-free so the rules are unit-testable in a bare checkout;
 * `lib/provider-common.js` converts {@link WritableRootError} into the peer's
 * `SandboxInvalidRootError` at the call sites.
 *
 * This is a TypeScript source built to `lib/writable-roots.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/writable-roots
 */

import { isPosixAbsolute, isWslUnc, linuxPathContains, normalizeLinuxPath, uncToPosix } from "./paths.js";
import { linuxHomePath, raceProbeAbort, runCapture } from "./wsl.js";

/** A configured grant that cannot be used, with the reason the model-facing error carries. */
export class WritableRootError extends Error {
  /** The entry as configured (or the policy's spelling). */
  readonly root: string;
  /** Why it was refused. */
  readonly reason: string;

  /**
   * @param root - the entry as configured.
   * @param reason - the model-facing reason.
   */
  constructor(root: string, reason: string) {
    super(`Invalid additional writable directory ${JSON.stringify(root)}: ${reason}`);
    this.name = "WritableRootError";
    this.root = root;
    this.reason = reason;
  }
}

/** The inputs of {@link resolveWritableRoots}. */
export interface WritableRootsInput {
  /** The plugin rows' `writableRoots` (distro paths; `~` expands to the distro home). */
  configured?: readonly string[] | undefined;
  /**
   * The plugin rows' `writableRootsByDistro`: per-distro overrides of
   * {@link configured}. A distro named here uses its own list verbatim — an
   * empty list means "no extra roots in that distro", which is what keeps a
   * grant list written for one distro from refusing every command in another.
   */
  configuredByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The shared policy's `additionalWritableRoots` (UNC of this distro, or Linux paths). */
  policy?: readonly string[] | undefined;
  /** The resolved distro user's home, for `~` and `~/...` entries. */
  home: string;
  /** The distro the workspace belongs to, for the UNC check and the embedded error text. */
  distro: string;
  /** The workspace root in Linux form; grants inside it are already writable. */
  workspaceRoot: string;
}

/**
 * The temp areas `workspace-write` makes writable in every confinement shape:
 * `bwrapProfileArgs` mounts `/var/tmp` exactly like `/tmp` (a private tmpfs
 * per command, the real directory for the resident), so a grant below it adds
 * no permission and must be dropped like one below `/tmp` — otherwise it is
 * bound as an extra root with a model-writable parent, the redirectable shape
 * the filtering below exists to refuse.
 */
const TEMP_ROOTS = ["/tmp", "/var/tmp", "/dev/shm"] as const;

/** The refusal a root that normalizes to `/` gets: `--bind / /` after `--ro-bind / /` would make the whole distro writable. */
const ROOT_REFUSAL = "the distro root cannot be a writable directory; grant a directory below /";

/**
 * Whether an absolute Linux spelling names the root once its `.` and empty
 * segments are folded: `/`, `/.`, `//`, `/./`.
 *
 * @param value - an absolute Linux path.
 * @returns true when nothing but the root remains.
 */
function isRootSpelling(value: string): boolean {
  return isPosixAbsolute(value) && value.split("/").every((segment) => segment === "" || segment === ".");
}

/**
 * Expand and normalize one plugin-configured entry. The entry is a distro
 * path, so a Windows or UNC spelling is a configuration mistake rather than a
 * path the plugin could translate.
 *
 * @param value - the configured entry.
 * @param home - the distro home for `~`.
 * @returns the normalized absolute Linux path.
 * @throws {WritableRootError} when the entry is not a distro absolute path or
 *   normalizes to the distro root.
 */
function configuredRoot(value: string, home: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
    throw new WritableRootError(String(value), "must be a non-empty Linux path");
  }
  if (value === "~" || value.startsWith("~/")) {
    if (!isPosixAbsolute(home)) throw new WritableRootError(value, "cannot expand ~ without the distro home");
    return refuseRoot(value, normalizeLinuxPath(value === "~" ? home : `${home}/${value.slice(2)}`));
  }
  if (value.startsWith("~")) throw new WritableRootError(value, "use ~/... or an absolute Linux path; ~user grants are not supported");
  if (!isPosixAbsolute(value)) throw new WritableRootError(value, "must be an absolute Linux path or start with ~/");
  return refuseRoot(value, normalizeLinuxPath(value));
}

/**
 * Refuse a normalized root that is the distro root.
 *
 * @param value - the entry as configured (or the policy's spelling).
 * @param normalized - the normalized Linux path.
 * @returns the normalized path, when it is not `/`.
 * @throws {WritableRootError} when the path is the root.
 */
function refuseRoot(value: string, normalized: string): string {
  if (normalized === "/") throw new WritableRootError(value, ROOT_REFUSAL);
  return normalized;
}

/**
 * Translate one shared-policy entry. The policy carries execution-world
 * spelling, so a same-distro UNC is the workspace coordinate of a Linux path;
 * a Linux path is already right; everything else is a different world.
 *
 * @param value - the policy entry.
 * @param distro - the distro the workspace belongs to.
 * @returns the normalized Linux path.
 * @throws {WritableRootError} when the entry names another world or the root.
 */
function policyRoot(value: string, distro: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
    throw new WritableRootError(String(value), "must be a non-empty path");
  }
  if (isPosixAbsolute(value)) return refuseRoot(value, normalizeLinuxPath(value));
  if (isWslUnc(value)) {
    const parsed = uncToPosix(value);
    if (parsed !== undefined && parsed.distro.toLowerCase() === distro.toLowerCase()) return refuseRoot(value, normalizeLinuxPath(parsed.linuxPath));
  }
  throw new WritableRootError(value, `the workspace is inside distro ${JSON.stringify(distro)}; a Windows-path extra directory cannot be granted there`);
}

/**
 * Validate the shape of a row's `writableRoots` before any distro is known.
 * Called from the providers' constructors so a typo fails at boot instead of
 * at the first command.
 *
 * @param values - the configured entries, if present.
 * @throws {Error} naming the first entry that is not a distro path.
 */
export function validateWritableRootsConfig(values: readonly string[] | undefined): void {
  for (const value of values ?? []) {
    if (typeof value !== "string" || value.length === 0 || value.includes("\u0000")) {
      throw new Error(`writableRoots: every entry must be a non-empty Linux path, got ${JSON.stringify(value)}`);
    }
    if (value === "~" || value.startsWith("~/")) continue;
    if (value.startsWith("~")) throw new Error(`writableRoots: use ~/... or an absolute Linux path, got ${JSON.stringify(value)}`);
    if (!isPosixAbsolute(value)) throw new Error(`writableRoots: every entry must be an absolute Linux path or start with ~/, got ${JSON.stringify(value)}`);
    // `~` forms need the distro home to normalize and are checked at resolve
    // time (`configuredRoot`); an absolute spelling is decidable here.
    if (isRootSpelling(value)) throw new Error(`writableRoots: entry ${JSON.stringify(value)} ${ROOT_REFUSAL}`);
  }
}

/** The longest distro name a `writableRootsByDistro` key may carry. */
const MAX_DISTRO_KEY_LENGTH = 128;
const DISTRO_KEY_RE = /^[A-Za-z0-9._-]+$/u;

/**
 * Validate the shape of a row's `writableRootsByDistro` before any distro is
 * known: every key names one distro and every value is a list the same rules
 * accept.
 *
 * @param map - the configured per-distro overrides, if present.
 * @throws {Error} naming the first key or entry that is not acceptable.
 */
export function validateWritableRootsByDistroConfig(map: Readonly<Record<string, readonly string[]>> | undefined): void {
  for (const [distro, values] of Object.entries(map ?? {})) {
    if (typeof distro !== "string" || distro.length === 0 || distro.length > MAX_DISTRO_KEY_LENGTH || !DISTRO_KEY_RE.test(distro)) {
      throw new Error(`writableRootsByDistro: every key must be a distro name (letters, digits, ".", "_", "-"), got ${JSON.stringify(distro)}`);
    }
    if (!Array.isArray(values)) {
      throw new Error(`writableRootsByDistro: the entry for ${JSON.stringify(distro)} must be a list of Linux paths`);
    }
    validateWritableRootsConfig(values);
  }
}

/**
 * The configured grants one distro sees: its own override when the row names
 * it, the shared `writableRoots` list otherwise. Names match exactly first and
 * case-insensitively after that, so `Ubuntu` in the config and `ubuntu` from
 * `wsl.exe` name the same distro.
 *
 * @param input - the row's configured lists.
 * @param distro - the distro the command runs in.
 * @returns the list to grant in that distro.
 */
export function writableRootsForDistro(
  input: Pick<WritableRootsInput, "configured" | "configuredByDistro">,
  distro: string,
): readonly string[] {
  const byDistro = input.configuredByDistro ?? {};
  const exact = byDistro[distro];
  if (Array.isArray(exact)) return exact;
  const lowered = distro.toLowerCase();
  for (const [key, values] of Object.entries(byDistro)) {
    if (key.toLowerCase() === lowered && Array.isArray(values)) return values;
  }
  return input.configured ?? [];
}

/** One mounted row's configured grants, recorded for the worktree-grant forgeability check. */
export interface ConfiguredWritableRootsSource {
  /** The row's shared `writableRoots` list. */
  writableRoots: readonly string[];
  /** The row's per-distro overrides. */
  writableRootsByDistro?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The row's WSL executable, used only to expand a leading `~`. */
  wslPath: string;
}

const configuredSources = new Set<ConfiguredWritableRootsSource>();

/**
 * Register one live row's configured `writableRoots` so
 * `worktree-grants` can treat a grant covering the shared Git directory as
 * already forgeable — the same rule it applies to the shared policy's
 * `additionalWritableRoots`. The returned disposer removes the record.
 *
 * @param source - the row's root configuration.
 * @returns the unregister function.
 */
export function registerConfiguredWritableRoots(source: ConfiguredWritableRootsSource): () => void {
  configuredSources.add(source);
  return () => { configuredSources.delete(source); };
}

/**
 * The physical Linux roots configured by every live row for one distro.
 * `~` entries are expanded with their own row's distro home; per-distro
 * overrides use the same precedence as command confinement.
 *
 * @param distro - the distro the Session works in.
 * @param signal - optional cancellation for the home lookup.
 * @returns the resolved absolute Linux roots, deduplicated.
 */
export async function configuredWritableRootsForDistro(distro: string, signal?: AbortSignal): Promise<string[]> {
  const roots = new Set<string>();
  for (const source of configuredSources) {
    const configured = writableRootsForDistro({ configured: source.writableRoots, configuredByDistro: source.writableRootsByDistro }, distro);
    if (configured.length === 0) continue;
    const needsHome = configured.some((root) => root === "~" || root.startsWith("~/"));
    const home = needsHome
      ? await linuxHomePath(distro, { wslPath: source.wslPath, ...(signal === undefined ? {} : { signal }) })
      : "";
    for (const value of configured) roots.add(configuredRoot(value, home));
  }
  return [...roots];
}

/**
 * Turn the configured and policy grants into the effective Linux roots.
 *
 * Entries already writable (inside the workspace or a temp area) and
 * entries nested inside another grant are dropped: they add no permission, and
 * binding them would let the model redirect the bind through a symlink. The
 * rest are deduplicated, sorted and returned.
 *
 * @param input - the configured grants, policy grants, home and workspace.
 * @returns the effective roots, in deterministic order.
 * @throws {WritableRootError} for an entry that names another world or is malformed.
 */
export function resolveWritableRoots(input: WritableRootsInput): string[] {
  const candidates: string[] = [];
  // A distro with its own list uses it verbatim: a grant written for one
  // distro must not be demanded of another (the runtime refuses a root that
  // does not exist, so the whole session would be denied there).
  for (const value of writableRootsForDistro(input, input.distro)) candidates.push(configuredRoot(value, input.home));
  for (const value of input.policy ?? []) candidates.push(policyRoot(value, input.distro));

  const workspace = normalizeLinuxPath(input.workspaceRoot);
  const alreadyWritable = [workspace, ...TEMP_ROOTS.map(normalizeLinuxPath)];
  const effective: string[] = [];
  for (const candidate of [...new Set(candidates)].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    if (alreadyWritable.some((root) => linuxPathContains(candidate, root))) continue;
    if (effective.some((root) => linuxPathContains(candidate, root))) continue;
    effective.push(candidate);
  }
  return effective;
}

/** The one-time check script: missing, unreadable and symlinked roots report index|reason. */
const CHECK_SCRIPT = [
  "i=0",
  'for r in "$@"; do',
  '  while [ "$r" != "/" ] && [ "${r%/}" != "$r" ]; do r=${r%/}; done',
  '  if [ ! -d "$r" ]; then printf "%s|missing\\n" "$i"; exit 3; fi',
  '  p=$(cd "$r" 2>/dev/null && pwd -P) || { printf "%s|unreadable\\n" "$i"; exit 4; }',
  '  if [ "$p" != "$r" ]; then printf "%s|symlink -> %s\\n" "$i" "$p"; exit 5; fi',
  "  i=$((i+1))",
  "done",
].join("\n");

/** The argv of the one-time physical-directory check, exported for tests and diagnostics. */
export function writableRootsCheckArgv(wslPath: string, distro: string, roots: readonly string[]): string[] {
  return [wslPath, "-d", distro, "--exec", "sh", "-c", CHECK_SCRIPT, "wsl-writable-roots", ...roots.map((root) => normalizeLinuxPath(root))];
}

/** The successful checks, keyed by the exact root list; a success is durable. */
const checked = new Map<string, Promise<void>>();

/**
 * Check once per process that every effective root exists, is readable and is
 * its own physical directory. A missing root reports the operator-facing
 * failure instead of letting bwrap die with an opaque mount error; a symlinked
 * root is refused with the physical-path rule the peer's extra-root contract
 * uses.
 *
 * A success is remembered for the process lifetime: the effective roots have
 * read-only parents, so the model cannot replace them, and the common roots
 * (`~/.npm`, `~/.cache`, …) are stable. A failed check is not remembered, so a
 * directory the operator creates while the app runs is believed next time —
 * including when the runner throws synchronously rather than rejecting.
 *
 * @param options - the `wsl.exe` path, distro, effective roots and optional run override.
 * @returns resolved when every root is usable.
 * @throws {WritableRootError} naming the first unusable root.
 */
export async function ensureWritableRoots(options: {
  wslPath: string;
  distro: string;
  roots: readonly string[];
  signal?: AbortSignal | undefined;
  /** The runner, overridable in tests; defaults to the shared capture. */
  run?: (argv: string[]) => Promise<string>;
}): Promise<void> {
  if (options.roots.length === 0) return;
  const key = `${options.wslPath}\u0000${options.distro}\u0000${options.roots.join("\u0000")}`;
  const cached = checked.get(key);
  if (cached !== undefined) return raceProbeAbort(cached, options.signal);
  // Do not bind a single caller's signal to the shared single-flight probe:
  // each caller races its own AbortSignal independently via `raceProbeAbort`.
  const run = options.run ?? ((argv: string[]) => runCapture(argv));
  const pending = (async () => {
    try {
      await run(writableRootsCheckArgv(options.wslPath, options.distro, options.roots));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const match = /(\d+)\|(missing|unreadable|symlink)(?: -> (.*))?/u.exec(message);
      const index = match === null ? Number.NaN : Number(match[1]);
      const root = Number.isInteger(index) ? options.roots[index] : undefined;
      if (root === undefined) throw error;
      const reason = match?.[2] === "missing"
        ? "expected an existing directory; create it inside the distro first"
        : match?.[2] === "unreadable"
          ? "cannot read the directory"
          : `use the physical directory path ${JSON.stringify(match?.[3] ?? "")}; symlinked grants are not supported`;
      throw new WritableRootError(root, reason);
    }
  })();
  checked.set(key, pending);
  // A failure is forgotten from the rejection handler, never from the catch
  // above: a runner that throws synchronously rejects `pending` before the
  // `set` on the previous line, so a delete up there ran first and left the
  // rejected promise remembered for the rest of the process — the next caller
  // was refused without the distro ever being asked again. The identity test
  // keeps whatever a later caller has put in the map.
  pending.catch(() => {
    if (checked.get(key) === pending) checked.delete(key);
  });
  return raceProbeAbort(pending, options.signal);
}

/** Test hook: forget the remembered checks. */
export function resetWritableRootsChecks(): void {
  checked.clear();
}

/**
 * Filter POSIX-absolute candidate roots to those not already covered by
 * `alreadyWritable` or an earlier kept candidate, dropping `"/"` and
 * duplicates in deterministic shortest-first order.
 *
 * @param candidates - raw POSIX-absolute directory paths.
 * @param alreadyWritable - directories already writable in the profile.
 * @returns deduplicated external roots.
 */
export function deNestExternalRoots(candidates: readonly string[], alreadyWritable: readonly string[]): string[] {
  const already = alreadyWritable.map(normalizeLinuxPath);
  const normalized = new Set<string>();
  for (const raw of candidates) {
    if (typeof raw !== "string" || !isPosixAbsolute(raw)) continue;
    const norm = normalizeLinuxPath(raw);
    if (norm === "/") continue;
    normalized.add(norm);
  }
  const effective: string[] = [];
  for (const candidate of [...normalized].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    if (already.some((root) => linuxPathContains(candidate, root))) continue;
    if (effective.some((root) => linuxPathContains(candidate, root))) continue;
    effective.push(candidate);
  }
  return effective;
}

const FILTER_PHYSICAL_DIRS_SCRIPT = [
  "i=0",
  'for r in "$@"; do',
  '  while [ "$r" != "/" ] && [ "${r%/}" != "$r" ]; do r=${r%/}; done',
  '  if [ ! -d "$r" ]; then printf "%s|missing\\n" "$i"',
  "  else",
  '    p=$(cd "$r" 2>/dev/null && pwd -P) || p=""',
  '    if [ -z "$p" ]; then printf "%s|unreadable\\n" "$i"',
  '    elif [ "$p" != "$r" ]; then printf "%s|symlink|%s\\n" "$i" "$p"',
  '    else printf "%s|ok\\n" "$i"',
  "    fi",
  "  fi",
  "  i=$((i+1))",
  "done",
].join("\n");

/**
 * Argv for the non-fatal physical-directory filter used for auto-discovered
 * Layer B workspaces (#189). Paths pass as positional args (never interpolated).
 *
 * @param wslPath - the `wsl.exe` path.
 * @param distro - target distro name (empty omits `-d`).
 * @param roots - candidate Linux paths.
 * @returns host argv running the filter script.
 */
export function filterPhysicalWritableDirsArgv(wslPath: string, distro: string, roots: readonly string[]): string[] {
  return [
    wslPath,
    ...(distro.length > 0 ? ["-d", distro] : []),
    "--exec",
    "sh",
    "-c",
    FILTER_PHYSICAL_DIRS_SCRIPT,
    "wsl-auto-workspaces",
    ...roots.map(normalizeLinuxPath),
  ];
}

/** One skipped auto-discovered workspace root. */
export interface SkippedPhysicalWritableDir {
  readonly root: string;
  readonly reason: "missing" | "unreadable" | "symlink" | "probe-failed";
  readonly target?: string;
  readonly detail?: string;
}

/**
 * Verify auto-discovered candidate directories inside the distro without
 * failing the daemon on stale/missing/symlinked/unreadable entries (#189).
 * `AbortSignal` cancellations still propagate; throwing `onSkipped` sinks are
 * isolated.
 *
 * @param options - transport, distro, candidate roots, runner seam, cancellation, and skip reporter.
 * @returns verified physical directory paths safe to pass to `bwrap --bind`.
 */
export async function filterPhysicalWritableDirs(options: {
  wslPath: string;
  distro: string;
  roots: readonly string[];
  signal?: AbortSignal | undefined;
  run?: (argv: string[]) => Promise<string>;
  onSkipped?: (entry: SkippedPhysicalWritableDir) => void;
}): Promise<string[]> {
  options.signal?.throwIfAborted();
  const roots = options.roots.map(normalizeLinuxPath);
  if (roots.length === 0) return [];
  const report = (entry: SkippedPhysicalWritableDir): void => {
    if (options.onSkipped === undefined) return;
    try {
      options.onSkipped(entry);
    } catch {
      // Diagnostic sinks must never break daemon startup.
    }
  };
  const run = options.run ?? ((argv: string[]) => runCapture(argv));
  let output: string;
  try {
    output = await raceProbeAbort(run(filterPhysicalWritableDirsArgv(options.wslPath, options.distro, roots)), options.signal);
    options.signal?.throwIfAborted();
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    for (const root of roots) report({ root, reason: "probe-failed", detail });
    return [];
  }
  const states = new Map<number, { state: string; target?: string }>();
  for (const rawLine of output.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parts = line.split("|");
    const index = Number(parts[0]);
    const state = parts[1];
    if (!Number.isInteger(index) || index < 0 || index >= roots.length || state === undefined) continue;
    states.set(index, parts.length > 2 ? { state, target: parts.slice(2).join("|") } : { state });
  }
  const okRoots: string[] = [];
  for (let i = 0; i < roots.length; i += 1) {
    const root = roots[i];
    if (root === undefined) continue;
    const verdict = states.get(i);
    if (verdict?.state === "ok") {
      okRoots.push(root);
      continue;
    }
    if (verdict?.state === "symlink") {
      report({ root, reason: "symlink", ...(verdict.target === undefined ? {} : { target: verdict.target }) });
    } else if (verdict?.state === "unreadable") {
      report({ root, reason: "unreadable" });
    } else {
      report({ root, reason: "missing" });
    }
  }
  return okRoots;
}
