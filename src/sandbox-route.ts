/**
 * Which spawns carry a distro-side `bwrap` profile, and the argv they become
 * there.
 *
 * The root-plane `ctx.sandbox` hands a confined command back as a DISTRO argv —
 * `["bwrap", …profile…, "--", program, …args…]` — because that is the only
 * confinement this plugin can apply to a distro workspace. The root
 * `subprocess` provider is the one that knows how to launch a distro argv, so
 * it recognises the shape here and routes it: the agent runs it in the distro
 * (fast path, the same resident the git and ripgrep routes use), and a one-shot
 * `wsl.exe -d <distro> --cd <dir> --exec bwrap …` covers an agent that is out.
 *
 * ## The scratch grants
 *
 * A routed git spawn carries its private index and object store through
 * `GIT_INDEX_FILE` / `GIT_OBJECT_DIRECTORY` / `GIT_ALTERNATE_OBJECT_DIRECTORIES`.
 * The caller creates them under the host temp root, so their distro spelling is
 * `/mnt/c/…` — outside the workspace a `workspace-write` profile binds. The
 * `bwrap` profile was composed before this module sees the environment, so the
 * binds are inserted here: bwrap applies later `--bind` entries over the
 * earlier `--ro-bind / /`, and the arguments still precede the profile's
 * closing `--`.
 *
 * Only the directories of the explicit scratch-write `GIT_*` values
 * (`GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`) are granted — the caller's own
 * scratch, never arbitrary `GIT_*` paths or the whole temp root.
 *
 * This is a TypeScript source built to `lib/sandbox-route.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/sandbox-route
 */

import { isPosixAbsolute, isWslUnc, normalizeLinuxPath, uncToPosix, windowsToLinuxMount } from "./paths.js";
import { translateGitEnvValue } from "./git-route.js";

/** The program a distro-side confinement argv starts with. */
const SANDBOX_PROGRAM = "bwrap";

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
 * The only `GIT_*` environment variables whose translated host paths receive a
 * writable scratch `--bind`. Read-only or repository-selecting variables
 * (`GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_CONFIG_GLOBAL`, `GIT_DIR`, …)
 * must not widen a sandbox's writable surface.
 */
const SCRATCH_BIND_ENV_NAMES = new Set(["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]);

/**
 * Translate one program argument that is WHOLLY a host coordinate into its
 * distro spelling. The upstream worktree service passes host-canonical paths
 * (the root filesystem's `processPath` answers UNC) as git/node argv; the
 * distro program would read a UNC as a relative name and create a literal
 * `\\wsl.localhost\...` directory. Only whole-argument matches translate:
 * a command string or pattern that merely CONTAINS a UNC is data, not a
 * coordinate, and passes through byte for byte. Multi-value drive lists
 * (`;`-separated) are left alone, as the env translation leaves them.
 *
 * @param value - one program argument after the profile's separator.
 * @returns the distro spelling, or the input unchanged.
 */
function translateArgCoordinate(value: string): string {
  if (isWslUnc(value)) {
    const parsed = uncToPosix(value);
    return parsed === undefined ? value : parsed.linuxPath.length > 0 ? parsed.linuxPath : "/";
  }
  if (/^[A-Za-z]:[\\/]/.test(value) && !value.includes(";")) {
    const mounted = windowsToLinuxMount(value);
    if (mounted !== undefined) return mounted;
  }
  return value;
}

/** One routed sandbox spawn. */
export interface SandboxSpawnRewrite {
  /** The distro the profile runs in. */
  distro: string;
  /** The Linux working directory. */
  linuxCwd: string;
  /**
   * The distro-side argv to execute inside the distro: the profile with the
   * scratch binds inserted before its separator.
   */
  argv: string[];
  /** The one-shot host argv: `wsl.exe -d <distro> --cd <linuxCwd> --exec <argv>`. */
  wslArgv: string[];
  /** The environment with its path-shaped values in distro spelling. */
  env: Record<string, string | undefined>;
  /** The names that must ride `WSLENV` on the one-shot launch. */
  wslenv: string[];
  /** The extra directories bound read-write for this spawn's environment. */
  binds: string[];
}

/**
 * Whether one argv is a distro-side confinement profile this plugin produced.
 *
 * @param argv - the spawn's program and arguments.
 * @returns true when the argv starts with bwrap and carries a separator.
 */
export function isSandboxArgv(argv: readonly unknown[] | undefined): boolean {
  if (!Array.isArray(argv)) return false;
  const program = argv[0];
  if (typeof program !== "string") return false;
  const base = program.slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1);
  if (base !== SANDBOX_PROGRAM) return false;
  return argv.includes(SEPARATOR);
}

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
function takeProfileDistro(argv: readonly string[]): { argv: string[], distro?: string } {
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

/**
 * The directory one translated `GIT_*` value's grant covers.
 *
 * @param translated - the distro spelling of the value.
 * @returns the directory to bind, or undefined when nothing should be granted.
 */
function bindFor(translated: string): string | undefined {
  if (!isPosixAbsolute(translated)) return undefined;
  const normalized = normalizeLinuxPath(translated);
  if (normalized === "/") return undefined;
  const cut = normalized.lastIndexOf("/");
  if (cut <= 0) return undefined;
  const directory = normalized.slice(0, cut);
  return directory.length === 0 || directory === "/" ? undefined : directory;
}

/**
 * The scratch directories a routed spawn's environment names, translated into
 * distro paths.
 *
 * @param env - the spawn's environment.
 * @returns the directories to bind read-write, in first-seen order.
 */
export function sandboxScratchBinds(env: Record<string, string | undefined> | undefined): string[] {
  const binds: string[] = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!SCRATCH_BIND_ENV_NAMES.has(name) || typeof value !== "string" || value.includes(";")) continue;
    const translated = translateGitEnvValue(value);
    if (translated === undefined || translated === value) continue;
    const directory = bindFor(translated);
    if (directory !== undefined && !binds.includes(directory)) binds.push(directory);
  }
  return binds;
}

const TWO_ARG_BWRAP_OPTS = new Set([
  "--ro-bind", "--bind", "--ro-bind-try", "--bind-try",
  "--dev-bind", "--dev-bind-try", "--setenv", "--symlink",
]);
const ONE_ARG_BWRAP_OPTS = new Set([
  "--tmpfs", "--dev", "--proc", "--remount-ro", "--chdir",
  "--unsetenv", "--dir", "--hostname", "--uid", "--gid",
  "--size", "--perms", "--seccomp",
]);

/**
 * Find where scratch `--bind` mounts should be inserted in `argv` before `sep`:
 * directly before the first post-root protective or mask option (`--ro-bind`
 * other than `/`, `--ro-bind-try`, `--remount-ro`, or any `--tmpfs` other than
 * `/tmp` and `/dev/shm`), or at `sep` when the profile carries none.
 */
function findBindInsertIndex(argv: readonly string[], separator: number): number {
  let i = 1;
  while (i < separator) {
    const opt = argv[i] ?? "";
    if (opt === "--ro-bind") {
      const src = argv[i + 1];
      const dest = argv[i + 2];
      if (src === "/" && dest === "/") {
        i += 3;
        continue;
      }
      return i;
    }
    if (opt === "--ro-bind-try" || opt === "--remount-ro") {
      return i;
    }
    if (opt === "--tmpfs") {
      const target = argv[i + 1];
      if (target !== "/tmp" && target !== "/dev/shm") {
        return i;
      }
      i += 2;
      continue;
    }
    if (TWO_ARG_BWRAP_OPTS.has(opt)) {
      i += 3;
    } else if (ONE_ARG_BWRAP_OPTS.has(opt)) {
      i += 2;
    } else {
      i += 1;
    }
  }
  return separator;
}

/**
 * Insert scratch `--bind` mounts in bwrap mount order BEFORE any post-root
 * read-only subpath or mask option (`denyReads`, `maskWindowsDrive`, socket
 * masks, `readonlySubpaths`), and otherwise immediately before `--`.
 *
 * bwrap evaluates mount operations sequentially: placing a `--bind` after a
 * `denyReads` tmpfs mask either re-exposes a masked path under an ancestor bind
 * or aborts bwrap on `--remount-ro` descendants (`Can't mkdir ...: Read-only
 * file system`). Inserting before the first post-root mask preserves every
 * protective overlay while granting scratch access to git index/object temp dirs.
 *
 * @param argv - the profile argv (`bwrap ... -- program ...`).
 * @param binds - the directories to bind read-write.
 * @returns the argv with the binds added, or the input when there is nothing to add.
 */
function withBinds(argv: readonly string[], binds: readonly string[]): string[] {
  if (binds.length === 0) return [...argv];
  const separator = argv.indexOf(SEPARATOR);
  const insertAt = findBindInsertIndex(argv, separator);
  const inserted = binds.flatMap((directory) => ["--bind", directory, directory]);
  return [...argv.slice(0, insertAt), ...inserted, ...argv.slice(insertAt)];
}

/**
 * Rewrite one sandbox spawn into the calls that run it inside the distro.
 *
 * @param object - the spawn's argv, working directory and environment.
 * @returns the rewrite, or undefined when the spawn is not a routed sandbox
 *   launch (another program, or a working directory outside the distro).
 */
export function sandboxSpawnRewrite({ argv, cwd, wslPath, env }: {
  /** The spawn's program and arguments. */
  argv?: readonly string[],
  /** The spawn's working directory. */
  cwd?: string,
  /** The `wsl.exe` path the one-shot launch uses. */
  wslPath: string,
  /** The spawn's environment. */
  env?: Record<string, string | undefined>,
}): SandboxSpawnRewrite | undefined {
  if (!Array.isArray(argv) || !isSandboxArgv(argv)) return undefined;
  if (typeof cwd !== "string" || !isWslUnc(cwd)) return undefined;
  const target = uncToPosix(cwd);
  if (target === undefined) return undefined;
  const provenance = takeProfileDistro(argv);
  if (provenance.distro !== undefined && provenance.distro.toLowerCase() !== target.distro.toLowerCase()) {
    throw new Error(
      `dsh-plugin-wsl-env: refusing to run a confined profile built for distro "${provenance.distro}" `
      + `with a working directory in distro "${target.distro}": the policy workspace and the launch directory name different WSL distros`,
    );
  }
  const linuxCwd = target.linuxPath.length > 0 ? target.linuxPath : "/";
  const binds = sandboxScratchBinds(env);
  const routedArgv = withBinds(provenance.argv, binds);
  // The profile's own arguments are already distro coordinates; the program
  // arguments after the separator may carry host-canonical paths (the
  // worktree service's git/node argv), translated whole-argument only.
  const separator = routedArgv.indexOf(SEPARATOR);
  const argvInDistro = routedArgv.map((arg, index) => index > separator ? translateArgCoordinate(arg) : arg);
  const translated: Record<string, string | undefined> = {};
  const wslenv: string[] = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    if (name.startsWith("GIT_")) {
      translated[name] = translateGitEnvValue(value);
      // Only defined values ride WSLENV: wsl.exe materializes a listed but
      // unset variable as an empty string, and GIT_DIR='' is fatal to git
      // (the upstream worktree clears selectors with undefined values).
      if (typeof translated[name] === "string") wslenv.push(name);
    }
  }
  return {
    distro: target.distro,
    linuxCwd,
    argv: argvInDistro,
    wslArgv: [wslPath, "-d", target.distro, "--cd", linuxCwd, "--exec", ...argvInDistro],
    env: translated,
    wslenv,
    binds,
  };
}
