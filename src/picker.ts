/**
 * WSL-aware directory picker: the `ctx.directoryPicker` backend that makes the
 * Web GUI's "Select Workspace Directory" dialog open inside a distro.
 *
 * ## Why this serves `kind: 'browse'` instead of declaring a `wsl` kind
 *
 * The seam's capability is a merge-extensible discriminated union, so adding a
 * `wsl` kind looks like the natural move. It does not work, and the reason is
 * worth stating plainly: the capability is **not** what crosses the wire.
 * `dsh-api-workspace-controller` exposes exactly three Remote verbs and pins
 * each to a literal kind —
 *
 *     pick(signal)             -> requireCapability('native', 'pick')
 *     list(path, signal)       -> requireCapability('browse', 'list')
 *     createDirectory(...)     -> requireCapability('browse', 'createDirectory')
 *
 * — and refuses anything else with `directory-picker/unavailable`. A backend
 * reporting `{ kind: 'wsl', ... }` would therefore break the very verbs it
 * needs, because `requireCapability('browse', ...)` would no longer match. The
 * wire vocabulary lives in a shipped, versioned package inside `app.asar`, so
 * adding a third kind means patching an asar package that the next app update
 * overwrites.
 *
 * Serving `browse` is not a workaround, it is the fit: `browse`'s primitives are
 * "list one absolute directory level" and "create one child directory", which is
 * exactly what browsing a distro needs. The only thing the shipped browse
 * backend lacks is *discoverability* of WSL — it opens at the Windows home
 * directory. This backend closes that gap:
 *
 *   - the root level lists the installed distros (`wsl.exe -l -q`), so WSL is
 *     the entry point rather than something you must know a UNC path for;
 *   - the breadcrumb "WSL" row jumps back to that distro list;
 *   - the dialog's Home affordance targets the preferred distro's Linux `$HOME`;
 *   - every other level inside a distro is listed BY THE DISTRO — the resident
 *     agent's `ls` when it is up, a one-shot `wsl.exe --exec ls` when it is
 *     out — because the host's own listing used to walk the 9p share in its
 *     slow direction, one metadata round trip per entry; a Windows path keeps
 *     the host's own walk, which is native there.
 *
 * Because the client surface is unchanged, this row composes with the **shipped**
 * `@deepseek-ai/dsh-client-ui-directory-picker-browse` dialog: no client code,
 * no wire change, no asar patch.
 *
 * This is a TypeScript source built to `lib/picker.js`; edit THIS file and run
 * `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/picker
 */

import { mkdir, opendir, stat } from "node:fs/promises";
import { PLUGIN_PROVIDER } from "./provider-marker.js";
import type { Dir } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { DirectoryPicker, DirectoryPickerError } from "@deepseek-ai/dsh-host-directory-picker";
import type { Context } from "@deepseek-ai/cordis";
import type { DirectoryEntry, DirectoryListing, DirectoryPickerBrowseCapability } from "@deepseek-ai/dsh-host-directory-picker";
import { UNC_PROVIDER_ROOT, distroRoot, isProviderRoot, isWslUnc, stripTrailingSeparators, stripTrailingSlashes, uncToPosix } from "./paths.js";
import { breadcrumbs, boundedInsert, dirListingArgv, distroMkdirArgv, fullyQualified, parseDirListing } from "./listing.js";
import { installMessagesLocale, t } from "./messages.js";
import { linuxHome, listDistros, partitionWslDistros, runCapture, runCaptureRaw } from "./wsl.js";
import { sharedAgent } from "./agent-shared.js";
import { mountTakeover } from "./service-takeover.js";
import { AgentUnavailableError, CwdError, SpawnError } from "./agent-errors.js";

/** How long a resolved distro list stays fresh before it is queried again. */
const DEFAULT_DISTRO_CACHE_MS = 5_000;
/**
 * Capture ceiling for one distro level's `find` output. A bounded listing is
 * far below this; the cap only keeps a hostile or broken walk from buffering
 * a protocol-sized line in the Host.
 */
const LIST_OUTPUT_CAP_BYTES = 4_000_000;
/** Capture ceiling for `mkdir`'s diagnostics. */
const MKDIR_OUTPUT_CAP_BYTES = 64_000;

/**
 * Virtual root of the picker's category level: the Windows world and the WSL
 * world. It is a sentinel, never a filesystem path; `list` recognises it and
 * answers the two-category listing.
 */
export const PICKER_ROOT = "\\\\dsh.localhost\\picker";

/**
 * Virtual root of the Windows branch: the host's drive roots. Start the
 * Windows walk at the drives rather than at one user's home, so the branch
 * covers every volume and every account.
 */
export const HOST_ROOT = "\\\\dsh.localhost\\windows";

/** The breadcrumb jump targets every listing shares. */
const PICKER_ROOTS = { picker: PICKER_ROOT, windows: HOST_ROOT, wsl: UNC_PROVIDER_ROOT } as const;

/**
 * A directory-only listing that does not follow symlinks. Used only as the
 * retry probe after `find -L` exits non-zero: a bad link can make GNU find
 * return 1 even when the directory itself is perfectly readable.
 *
 * @param linuxDir - the absolute Linux directory to list.
 * @returns the argv for the non-following listing.
 */
function nonFollowingListingArgv(linuxDir: string): string[] {
  return ["find", linuxDir, "-maxdepth", "1", "-mindepth", "1", "-type", "d", "-print0"];
}

/**
 * The resolved service configuration, as {@link WslDirectoryPicker.Config} yields.
 */
interface PickerConfig {
  /** Path to `wsl.exe`; overridable for a non-standard install. */
  wslPath: string;
  /**
   * Distro listed first and used for the Home affordance; empty means WSL's
   * own default distro.
   */
  preferredDistro: string;
  /**
   * Whether the picker offers the Windows path branch. That branch starts at
   * the drive roots, so it covers every volume and account; without it the
   * category level carries the WSL branch alone.
   */
  includeHostHome: boolean;
  /**
   * Bound on the directory rows one `list` call may return; the level is
   * flagged truncated beyond it.
   */
  maxEntries: number;
  /** How long a resolved distro list stays fresh. */
  distroCacheMs: number;
}

/**
 * Await `operation`, but reject with the signal's reason the moment it aborts.
 * Node's filesystem reads are not retractable, so the operation itself keeps
 * running against a handle the caller then closes; its late settlement is
 * swallowed so an abandoned read cannot surface as an unhandled rejection.
 *
 * @template T
 * @param operation - the in-flight filesystem step.
 * @param signal - caller lifetime; absent means plain awaiting.
 * @returns the operation's value.
 */
function raceAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === void 0) return operation;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      operation.catch(() => {});
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (reason) => {
        signal.removeEventListener("abort", onAbort);
        reject(reason instanceof Error ? reason : new Error(String(reason)));
      },
    );
  });
}

/**
 * Await one probe with both a caller abort and a per-probe deadline, cleaning
 * up the timer and abort listener whichever way it settles. The underlying
 * operation is not retractable; its late settlement is ignored.
 *
 * @template T
 * @param operation - the probe promise.
 * @param signal - caller lifetime.
 * @param timeoutMs - per-probe deadline in milliseconds.
 * @param label - error label for the deadline.
 * @returns the operation's value.
 */
function raceTimeoutAbort<T>(operation: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      action();
    };
    const onAbort = (): void => {
      finish(() => {
        reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted")));
      });
    };
    if (signal?.aborted) {
      onAbort();
      operation.catch(() => {});
      return;
    }
    timer = setTimeout(() => {
      finish(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}

/**
 * Message text of an unknown thrown value.
 *
 * @param error - the thrown value.
 * @returns its message text.
 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One listing row for a dirent, following symlinks to directories; null for
 * non-directories and broken or cyclic links, which cannot be entered.
 *
 * @param parent - the directory being listed.
 * @param name - the dirent's base name.
 * @param isDirectory - whether the dirent reports a directory.
 * @param isSymbolicLink - whether the dirent is a symlink.
 * @param signal - caller lifetime.
 * @returns the row, or null when unenterable.
 */
async function directoryRow(parent: string, name: string, isDirectory: boolean, isSymbolicLink: boolean, signal?: AbortSignal): Promise<DirectoryEntry | null> {
  const path = join(parent, name);
  let enterable = isDirectory;
  if (!enterable && isSymbolicLink) {
    try {
      enterable = (await raceAbort(stat(path), signal)).isDirectory();
    } catch {
      if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
      return null;
    }
  }
  if (!enterable) return null;
  return { name, path, hidden: name.startsWith(".") };
}

/**
 * The `ctx.directoryPicker` WSL implementation.
 *
 * The capability object is built once per service lifetime because consumers may
 * capture it across calls.
 */
export class WslDirectoryPicker extends DirectoryPicker {
  /** Brand for the in-app takeover report; see `provider-marker`. */
  get [PLUGIN_PROVIDER](): "directoryPicker" {
    return "directoryPicker";
  }

  static Config = z.object({
    /** Path to `wsl.exe`; overridable for a non-standard install. */
    wslPath: z.string().default("wsl.exe"),
    /**
     * Distro listed first and used for the Home affordance. Empty means WSL's
     * own default distro.
     */
    preferredDistro: z.string().default(""),
    /**
     * Offer the Windows path branch, starting at the drive roots, so every
     * volume and account stays reachable without typing a path. Without it the
     * category level carries the WSL branch alone; the dialog's editable path
     * zone accepts any Windows path either way.
     */
    includeHostHome: z.boolean().default(true),
    /** Bound on the directory rows one `list` call may return; the level is flagged truncated. */
    maxEntries: z.natural().min(1).default(1_000),
    /** How long a resolved distro list stays fresh. */
    distroCacheMs: z.natural().default(DEFAULT_DISTRO_CACHE_MS),
  });

  /** The resolved {@link WslDirectoryPicker.Config}. */
  declare config: PickerConfig;
  /** Last distro listing, so navigating to the root does not spawn `wsl.exe` every time. */
  declare distroCache: { at: number, value: string[] } | undefined;
  /** Per-distro Linux home, resolved once (a distro's default user does not change under a running session). */
  declare homeCache: Map<string, string>;
  /** Per-drive metadata probe; tests replace it to model hung or failing shares. */
  declare driveProbe: (path: string) => Promise<unknown>;
  /** Per-drive probe deadline in milliseconds. */
  declare driveProbeTimeoutMs: number;
  /** Maximum number of drive probes in flight at once. */
  declare driveProbeConcurrency: number;

  /**
   * @param ctx - the owning context.
   * @param config - the resolved {@link WslDirectoryPicker.Config}.
   */
  constructor(ctx: Context, config: PickerConfig) {
    super(ctx);
    installMessagesLocale(ctx);
    this.config = config;
    this.distroCache = undefined;
    this.homeCache = new Map();
    this.driveProbe = (path) => stat(path);
    this.driveProbeTimeoutMs = 2_000;
    this.driveProbeConcurrency = 4;
  }

  /**
   * The browse interaction capability.
   *
   * Deliberately `browse` and not a `wsl` kind: see the module comment. The
   * distro listing is exposed as {@link WslDirectoryPicker.distros} for
   * programmatic callers instead of through the capability union, because a
   * capability kind the wire controller does not recognise would disable the
   * verbs above rather than add a new one.
   *
   * @returns the stable `browse` capability object.
   */
  capability(): DirectoryPickerBrowseCapability {
    return this.browseCapability;
  }

  browseCapability: DirectoryPickerBrowseCapability = {
    kind: "browse",
    list: (path, signal) => this.list(path, signal),
    createDirectory: (path, name) => this.createDirectory(path, name),
  };

  /**
   * Installed distros, cached briefly.
   *
   * @param signal - optional cancellation.
   * @returns distro names, default distro first.
   */
  async distros(signal?: AbortSignal): Promise<string[]> {
    const ttl = this.config.distroCacheMs;
    const now = Date.now();
    if (this.distroCache !== undefined && now - this.distroCache.at < ttl) return this.distroCache.value;
    const raw = await listDistros({ wslPath: this.config.wslPath, signal });
    const partitioned = partitionWslDistros(raw);
    const value = partitioned.distros.length > 0 ? partitioned.distros : raw;
    this.distroCache = { at: now, value };
    return value;
  }

  /**
   * The distro this picker leads with: the configured one when installed, else
   * WSL's default, else the first installed.
   *
   * @param signal - optional cancellation.
   * @returns a distro name, or empty when none is installed.
   */
  async preferredDistro(signal?: AbortSignal): Promise<string> {
    const distros = await this.distros(signal);
    const configured = this.config.preferredDistro;
    if (configured.length > 0 && distros.includes(configured)) return configured;
    return distros[0] ?? "";
  }

  /**
   * A distro's Linux home directory as a UNC path, best effort: a distro that
   * cannot be queried (stopped, and unable to start) falls back to its root so
   * the dialog still opens somewhere real. Only a real answer is cached; the
   * fallback is retried on the next call.
   *
   * @param distro - distro name.
   * @param signal - optional cancellation.
   * @returns the UNC home path.
   */
  async homeOf(distro: string, signal?: AbortSignal): Promise<string> {
    const cached = this.homeCache.get(distro);
    if (cached !== undefined) return cached;
    let home: string;
    try {
      home = await linuxHome(distro, { wslPath: this.config.wslPath, signal });
    } catch {
      // A failed probe is not an answer: caching the root fallback made a
      // distro that was briefly unavailable look home-less for the rest of the
      // process. Return the fallback this once and probe again next time.
      return distroRoot(distro);
    }
    this.homeCache.set(distro, home);
    return home;
  }

  /**
   * The category level: the Windows world and the WSL world.
   *
   * `path` is the Windows home — a real directory — so adopting the level with
   * nothing selected still yields something adoptable; the entries are the two
   * branches, and the workspace crumb returns here from either one.
   *
   * @param signal - optional cancellation.
   * @returns the category listing.
   */
  async categoryLevel(signal?: AbortSignal): Promise<DirectoryListing> {
    const preferred = await this.preferredDistro(signal);
    const home = preferred.length > 0 ? await this.homeOf(preferred, signal) : homedir();
    // Build every label after the awaits: installMessagesLocale can learn the
    // app's stored preference while this call waits, and labels captured on
    // either side of that switch used to render one level in two languages.
    const entries: DirectoryEntry[] = [];
    // The key historically meant "also offer Windows paths"; it now gates the
    // whole Windows branch, whose walk starts at the drives.
    if (this.config.includeHostHome) entries.push({ name: t("pickerWindowsPaths", {}), path: HOST_ROOT, hidden: false });
    entries.push({ name: t("pickerWslDistros", {}), path: UNC_PROVIDER_ROOT, hidden: false });
    return {
      path: homedir(),
      home,
      crumbs: [{ name: t("pickerWorkspace", {}), path: PICKER_ROOT, hidden: false }],
      entries,
      truncated: false,
    };
  }

  /**
   * The WSL branch: one row per installed distro. `path` is the preferred
   * distro's root rather than the share root, so adopting the level with
   * nothing selected still yields a real directory.
   *
   * @param signal - optional cancellation.
   * @returns the distro listing.
   */
  async distroLevel(signal?: AbortSignal): Promise<DirectoryListing> {
    const distros = await this.distros(signal);
    const preferred = await this.preferredDistro(signal);
    const entries: DirectoryEntry[] = distros.map((distro) => ({
      name: distro,
      path: distroRoot(distro),
      hidden: false,
    }));
    const home = preferred.length > 0 ? await this.homeOf(preferred, signal) : homedir();
    return {
      path: preferred.length > 0 ? distroRoot(preferred) : homedir(),
      home,
      crumbs: [
        { name: t("pickerWorkspace", {}), path: PICKER_ROOT, hidden: false },
        { name: t("pickerWslDistros", {}), path: UNC_PROVIDER_ROOT, hidden: false },
      ],
      entries,
      truncated: false,
    };
  }

  /**
   * The Windows branch: the host's drive roots, so the walk starts at every
   * volume rather than at one account's home.
   *
   * @returns the drive listing.
   */
  async driveLevel(signal?: AbortSignal): Promise<DirectoryListing> {
    const letters = [..."CDEFGHIJKLMNOPQRSTUVWXYZ"];
    const probe = this.driveProbe ?? ((path: string) => stat(path));
    const timeoutMs = Number.isFinite(this.driveProbeTimeoutMs) && this.driveProbeTimeoutMs > 0 ? this.driveProbeTimeoutMs : 2_000;
    const concurrency = Math.max(1, Math.min(
      letters.length,
      Number.isFinite(this.driveProbeConcurrency) && this.driveProbeConcurrency >= 1 ? Math.floor(this.driveProbeConcurrency) : 4,
    ));
    const found: string[] = [];
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted"));
        const index = cursor;
        cursor += 1;
        const letter = letters[index];
        if (letter === undefined) return;
        const path = `${letter}:\\`;
        try {
          await raceTimeoutAbort(Promise.resolve().then(() => probe(path)), signal, timeoutMs, `drive probe ${path}`);
          found.push(path);
        } catch (error) {
          if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted"));
          }
          // A missing, unreadable or timed-out share is simply not offered.
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    found.sort();
    const entries: DirectoryEntry[] = found.map((path) => ({ name: path, path, hidden: false }));
    const home = homedir();
    return {
      path: home,
      home,
      crumbs: [
        { name: t("pickerWorkspace", {}), path: PICKER_ROOT, hidden: false },
        { name: t("pickerWindowsPaths", {}), path: HOST_ROOT, hidden: false },
      ],
      entries,
      truncated: false,
    };
  }

  /**
   * Breadcrumb rows for a level: the category root, its world, then the path.
   *
   * @param target - the directory being listed.
   * @returns breadcrumb rows.
   */
  crumbsFor(target: string): DirectoryEntry[] {
    return breadcrumbs(target, PICKER_ROOTS);
  }

  /**
   * List one directory level.
   *
   * @param path - absent, the picker root or the WSL share root selects a
   *   virtual level (categories, distros or drives); anything else is a real
   *   directory.
   * @param signal - caller lifetime.
   * @returns the level's listing with its ancestry.
   * @throws DirectoryPickerError with code `directory-unreadable`.
   */
  async list(path?: string, signal?: AbortSignal): Promise<DirectoryListing> {
    // Sentinel comparison trims trailing separators; the real-path branch keeps
    // the spelling it was given — `C:\` must stay a volume root, not `C:`.
    const sentinel = path === undefined ? "" : stripTrailingSeparators(path);
    if (path === undefined || sentinel === "" || sentinel === PICKER_ROOT) return this.categoryLevel(signal);
    if (sentinel === HOST_ROOT) return this.driveLevel(signal);
    if (isProviderRoot(sentinel)) return this.distroLevel(signal);
    if (!fullyQualified(path)) {
      throw new DirectoryPickerError("directory-unreadable", path, `cannot list "${path}": not a fully qualified path`);
    }
    const target = resolve(path);
    // The listing and the Home affordance are independent: the distro query
    // (and the home probe behind it) only feeds `home`, and awaiting it first
    // made every level wait for the distro enumeration before the walk even
    // started. A broken WSL still must not stop a host directory from
    // listing, so the preferred-distro failure is swallowed here; a cancelled
    // call still cancels.
    const levelPromise = isWslUnc(target) ? this.listDistroLevel(target, signal) : this.listHostLevel(target, signal);
    const preferredPromise = this.preferredDistro(signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return "";
    });
    const homePromise = preferredPromise.then((preferred) => (
      preferred.length > 0 ? this.homeOf(preferred, signal) : homedir()
    ));
    // The listing can fail first; the background Home lookup must not become
    // an unhandled rejection when nobody awaits it.
    homePromise.catch(() => {});
    let level: { rows: DirectoryEntry[], truncated: boolean };
    try {
      level = await levelPromise;
    } catch (error) {
      preferredPromise.catch(() => {});
      throw error;
    }
    const home = await homePromise;
    return {
      path: target,
      home,
      crumbs: this.crumbsFor(target),
      entries: level.rows,
      truncated: level.truncated,
    };
  }

  /**
   * List one level inside the distro, where the files live.
   *
   * The resident agent answers in one round trip; when it is out — distro
   * stopped, or the resident's rebuild budget spent — the same `ls` runs
   * through a one-shot `wsl.exe`. Neither path touches the 9p share, which is
   * what the host walk it replaces used: one metadata round trip per entry,
   * in the share's slow direction, plus one more per symlink.
   *
   * @param target - the absolute UNC directory to list.
   * @param signal - caller lifetime.
   * @returns the level's rows and truncation flag.
   * @throws DirectoryPickerError with code `directory-unreadable`.
   */
  async listDistroLevel(target: string, signal?: AbortSignal): Promise<{ rows: DirectoryEntry[], truncated: boolean }> {
    // The only caller gates on `isWslUnc`, so the parse cannot miss.
    const parsed = uncToPosix(target) as import("./paths.js").DistroPath;
    const linuxDir = parsed.linuxPath.length > 0 ? parsed.linuxPath : "/";
    let stdout: string | Buffer;
    try {
      const agent = sharedAgent(parsed.distro, this.config.wslPath);
      const result = await agent.exec({
        cwd: linuxDir,
        argv: dirListingArgv(linuxDir),
        timeoutMs: 15_000,
        maxOutputBytes: LIST_OUTPUT_CAP_BYTES,
        signal,
      });
      if (result.exitCode !== 0) {
        // `find -L` exits 1 when one entry is an unreadable/cyclic symlink,
        // yet it still emits every readable directory before/after it. Keep
        // those rows instead of failing the whole level for one bad link.
        if (result.stdout.length > 0 && result.stdout.toString("utf8").includes("\0")) {
          stdout = result.stdout;
        } else {
          // An empty result may mean the level held only a bad link. Probe
          // without following links: a readable directory answers exit 0 and
          // its rows are the complete listing; an unreadable one still fails
          // and keeps the original diagnostic.
          const retry = await agent.exec({
            cwd: linuxDir,
            argv: nonFollowingListingArgv(linuxDir),
            timeoutMs: 15_000,
            maxOutputBytes: LIST_OUTPUT_CAP_BYTES,
            signal,
          });
          if (retry.exitCode !== 0) {
            const detail = result.stderr.toString("utf8").trim();
            throw new DirectoryPickerError(
              "directory-unreadable",
              target,
              `cannot list "${target}": ${detail.length > 0 ? detail : `ls exited ${result.exitCode}`}`,
            );
          }
          stdout = retry.stdout;
        }
      } else {
        stdout = result.stdout;
      }
    } catch (error) {
      if (error instanceof AgentUnavailableError) {
        try {
          // `find -print0` output is NUL-separated; the generic capture strips
          // NULs for UTF-16 diagnostics and would collapse the rows into one.
          stdout = await runCaptureRaw(
            [this.config.wslPath, "-d", parsed.distro, "--cd", linuxDir, "--exec", ...dirListingArgv(linuxDir)],
            signal,
          );
        } catch (fallbackError) {
          // execFile reports the captured stdout on its error object too: a
          // non-zero `find -L` may still have emitted readable rows.
          const partial = (fallbackError as { stdout?: unknown }).stdout;
          if (typeof partial === "string" && partial.includes("\0")) {
            stdout = partial;
          } else {
            try {
              stdout = await runCaptureRaw(
                [this.config.wslPath, "-d", parsed.distro, "--cd", linuxDir, "--exec", ...nonFollowingListingArgv(linuxDir)],
                signal,
              );
            } catch {
              throw new DirectoryPickerError("directory-unreadable", target, `cannot list "${target}": ${messageOf(fallbackError)}`);
            }
          }
        }
      } else if (error instanceof CwdError || error instanceof SpawnError) {
        // The agent could not enter the directory (or start the program): a
        // picker failure with the path, not an opaque provider error.
        throw new DirectoryPickerError("directory-unreadable", target, `cannot list "${target}": ${messageOf(error)}`);
      } else {
        throw error;
      }
    }
    return parseDirListing(stdout, linuxDir, target, this.config.maxEntries);
  }

  /**
   * List one Windows level with the host's own walk — native I/O on a native
   * filesystem, unchanged from the shipped browse behaviour.
   *
   * @param target - the absolute Windows directory to list.
   * @param signal - caller lifetime.
   * @returns the level's rows and truncation flag.
   * @throws DirectoryPickerError with code `directory-unreadable`.
   */
  async listHostLevel(target: string, signal?: AbortSignal): Promise<{ rows: DirectoryEntry[], truncated: boolean }> {
    const maxEntries = this.config.maxEntries;
    const keep = maxEntries + 1;
    const window: Array<{ name: string, isDirectory: boolean, isSymbolicLink: boolean }> = [];
    let evicted = false;
    let level: Dir | undefined;
    try {
      const opening = opendir(target);
      level = await raceAbort(opening, signal).catch((error) => {
        opening.then((dir) => dir.close().catch(() => {}), () => {});
        throw error;
      });
      for (;;) {
        const dirent = await raceAbort(level.read(), signal);
        if (dirent === null) break;
        if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
        if (boundedInsert(window, { name: dirent.name, isDirectory: dirent.isDirectory(), isSymbolicLink: dirent.isSymbolicLink() }, keep)) {
          evicted = true;
        }
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw new DirectoryPickerError("directory-unreadable", target, `cannot list "${target}": ${messageOf(error)}`);
    } finally {
      if (level !== undefined) await level.close().catch(() => {});
    }

    const rows: DirectoryEntry[] = [];
    let truncated = evicted;
    for (const candidate of window) {
      signal?.throwIfAborted();
      const row = await directoryRow(target, candidate.name, candidate.isDirectory, candidate.isSymbolicLink, signal);
      if (row === null) continue;
      if (rows.length === maxEntries) {
        truncated = true;
        break;
      }
      rows.push(row);
    }
    return { rows, truncated };
  }

  /**
   * Create one child directory inside the listed level.
   *
   * @param path - absolute existing parent directory.
   * @param name - single non-blank path segment.
   * @returns the created directory's absolute path.
   * @throws DirectoryPickerError with code `directory-exists` or `directory-create-failed`.
   */
  async createDirectory(path: string, name: string): Promise<string> {
    if (!fullyQualified(path)) {
      throw new DirectoryPickerError("directory-create-failed", path, `cannot create under "${path}": not a fully qualified parent path`);
    }
    const parent = resolve(path);
    if (name.trim() === "" || name === "." || name === ".." || /[/\\]/.test(name)) {
      throw new DirectoryPickerError("directory-create-failed", join(parent, name), `"${name}" is not a single path segment`);
    }
    const target = join(parent, name);
    if (isWslUnc(parent)) return this.createDistroDirectory(parent, name, target);
    try {
      await mkdir(target);
      return target;
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "EEXIST") {
        throw new DirectoryPickerError("directory-exists", target, `${target} already exists`);
      }
      throw new DirectoryPickerError("directory-create-failed", target, `cannot create "${target}": ${messageOf(error)}`);
    }
  }

  /**
   * Whether one distro path exists, checked with a status-only probe instead
   * of parsing the localized text `mkdir` prints. Failure to answer reads as
   * "does not exist"; a missing command is genuinely not an existing target.
   *
   * @param distro - the distro to probe.
   * @param linuxParent - the parent directory for the command's cwd.
   * @param linuxTarget - the absolute Linux path to check.
   * @returns true when `stat` reports the path present.
   */
  private async distroTargetExists(distro: string, linuxParent: string, linuxTarget: string): Promise<boolean> {
    const argv = ["stat", "--", linuxTarget];
    try {
      const result = await sharedAgent(distro, this.config.wslPath).exec({
        cwd: linuxParent,
        argv,
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
      });
      return result.exitCode === 0;
    } catch (error) {
      if (!(error instanceof AgentUnavailableError)) return false;
    }
    try {
      await runCapture([this.config.wslPath, "-d", distro, "--cd", linuxParent, "--exec", ...argv], undefined, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Create one child directory inside the distro — the resident agent's
   * `mkdir` when it is up, a one-shot `wsl.exe --exec mkdir` when it is out;
   * the host's `mkdir` over the 9p share is what this replaces.
   *
   * @param parent - the absolute UNC parent directory.
   * @param name - the validated single path segment to create.
   * @param target - the UNC path the caller receives on success.
   * @returns the created directory's absolute path.
   * @throws DirectoryPickerError with code `directory-exists` or `directory-create-failed`.
   */
  async createDistroDirectory(parent: string, name: string, target: string): Promise<string> {
    // The only caller gates on `isWslUnc`, so the parse cannot miss.
    const parsed = uncToPosix(parent) as import("./paths.js").DistroPath;
    const linuxParent = parsed.linuxPath.length > 0 ? parsed.linuxPath : "/";
    try {
      const result = await sharedAgent(parsed.distro, this.config.wslPath).exec({
        cwd: linuxParent,
        argv: distroMkdirArgv(linuxParent, name),
        timeoutMs: 10_000,
        maxOutputBytes: MKDIR_OUTPUT_CAP_BYTES,
      });
      if (result.exitCode === 0) return target;
      const detail = result.stderr.toString("utf8");
      const linuxTarget = distroMkdirArgv(linuxParent, name).at(-1) ?? `${stripTrailingSlashes(linuxParent)}/${name}`;
      if (/File exists/i.test(detail) || await this.distroTargetExists(parsed.distro, linuxParent, linuxTarget)) {
        throw new DirectoryPickerError("directory-exists", target, `${target} already exists`);
      }
      throw new DirectoryPickerError(
        "directory-create-failed",
        target,
        `cannot create "${target}": ${detail.trim().length > 0 ? detail.trim() : `mkdir exited ${result.exitCode}`}`,
      );
    } catch (error) {
      if (error instanceof DirectoryPickerError) throw error;
      if (error instanceof AgentUnavailableError) {
        try {
          // Absolute target: a `--cd` that silently fell back to `/` must not
          // turn this into a creation somewhere else.
          await runCapture([this.config.wslPath, "-d", parsed.distro, "--cd", linuxParent, "--exec", ...distroMkdirArgv(linuxParent, name)]);
          return target;
        } catch (fallbackError) {
          const message = messageOf(fallbackError);
          const linuxTarget = distroMkdirArgv(linuxParent, name).at(-1) ?? `${stripTrailingSlashes(linuxParent)}/${name}`;
          if (/File exists/i.test(message) || await this.distroTargetExists(parsed.distro, linuxParent, linuxTarget)) {
            throw new DirectoryPickerError("directory-exists", target, `${target} already exists`);
          }
          throw new DirectoryPickerError("directory-create-failed", target, `cannot create "${target}": ${message}`);
        }
      }
      if (error instanceof CwdError || error instanceof SpawnError) {
        throw new DirectoryPickerError("directory-create-failed", target, `cannot create "${target}": ${messageOf(error)}`);
      }
      throw error;
    }
  }
}

/**
 * The row the loader mounts: registers {@link WslDirectoryPicker} under the
 * `directoryPicker` name now, or after an outgoing provision releases (see
 * {@link mountTakeover}).
 */
export default class WslDirectoryPickerRow {
  static Config = WslDirectoryPicker.Config;

  /**
   * @param ctx - the row's context; it owns the provider's provision.
   * @param config - the schema-validated row config.
   */
  constructor(ctx: Context, config: PickerConfig) {
    mountTakeover(ctx, "directoryPicker", () => { new WslDirectoryPicker(ctx, config); });
  }
}
