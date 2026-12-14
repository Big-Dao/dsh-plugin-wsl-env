/**
 * The plugin's update check: notice when a newer release exists, stop there.
 *
 * Upgrading today means re-installing by hand (the Plugins page) and the
 * harness's own plugin-manager already answers
 * "which versions exist and do they fit this DSH" — `listVersions` resolves
 * dist-tags, deprecation, and the `engines.dsh`/peer compatibility of every
 * candidate against the running DSH. This service makes that answer arrive
 * without the user opening the Versions page first: on a slow timer it asks
 * the host's `pluginManager` for this package's version list and, when the
 * stable channel has moved, publishes one fact. Applying the update stays a
 * user action — a plugin that silently replaces its own code under a running
 * harness is a posture this plugin rejects. The sidebar's plugin-update row
 * exposes the same answer and a confirmed one-click upgrade; this module owns
 * the check itself and the fact the shell-env row serves.
 *
 * Delegation is the whole network story: the check spawns nothing and fetches
 * nothing itself. `pluginManager` is read with `ctx.get`, the sanctioned read
 * for a service this row does not inject — a host without it (or a bundle
 * loaded from a linked checkout, which `listVersions` refuses as
 * `not-updatable` because the mirror is managed by `pnpm run sync:windows`)
 * simply means no check ran, at debug level, never a warning.
 *
 * This is a TypeScript source built to `lib/update-check.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/update-check
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";

export const name = "wsl-update-check";

/** The checked package: this plugin, by its npm name. */
export const PACKAGE = "dsh-plugin-wsl-env";

/** The interval the row ships with. */
export const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** The smallest interval a config may ask for; one check spawns `pnpm view` in the profile. */
export const MIN_INTERVAL_MS = 60 * 1000;

export const Config = z.object({
  /** Whether the update check runs at all. */
  enabled: z.boolean().default(true),
  /** How often the registry is asked, in milliseconds; floored at one minute. */
  intervalMs: z.number().default(DEFAULT_INTERVAL_MS),
});

/** The config schema's validated output. */
interface UpdateCheckConfig {
  /** Whether the update check runs at all. */
  enabled?: boolean;
  /** How often the registry is asked, in milliseconds. */
  intervalMs?: number;
}

/** One published version, reduced to what the fact reads (host plugin-manager types). */
export interface ListedVersion {
  readonly version: string;
  readonly publishedAt?: string;
  readonly tags: readonly string[];
  /** Whether the version carries a semver prerelease suffix. */
  readonly prerelease: boolean;
  /** The registry's deprecation message, when the version is deprecated. */
  readonly deprecated?: string;
  /** A version without the bundle manifest cannot replace this bundle. */
  readonly bundle: boolean;
  /** Present when the running DSH rejects this version's engines/peers. */
  readonly incompatible?: { reason?: string } | undefined;
}

/** What one check learned, in the two shapes `listVersions` answers (host plugin-manager types). */
export type VersionList =
  | {
    readonly status: "listed";
    readonly installed: string;
    readonly registry: string | null;
    readonly attempts: readonly unknown[];
    /** Published versions newer than `installed`, newest first. */
    readonly versions: readonly ListedVersion[];
    readonly omitted: number;
  }
  | {
    readonly status: "refused";
    readonly problem: "not-updatable" | "not-found" | "network" | "unknown";
    readonly reason: string;
    readonly attempts: readonly unknown[];
  };

/** Why a check could not produce a version list. */
export type VersionProblem = "no-manager" | Extract<VersionList, { status: "refused" }>["problem"];

/**
 * What one version check learned, for the panel's version card. Unlike
 * {@link UpdateFact}, this keeps the "up to date" answer and the reasons a
 * check learned nothing, so the panel can say which of the three happened.
 */
export type VersionCheck =
  | {
    readonly status: "available";
    readonly installed: string;
    readonly checkedAt: number;
    readonly registry: string | null;
    readonly latest: ListedVersion;
  }
  | {
    readonly status: "current";
    readonly installed: string;
    readonly checkedAt: number;
    readonly registry: string | null;
  }
  | {
    readonly status: "unavailable";
    readonly installed: string;
    readonly checkedAt: number;
    readonly problem: VersionProblem;
    readonly reason: string;
  };

/**
 * The slice of the host's plugin-manager this row calls. The service belongs
 * to the harness and its declaration is not visible to this plugin, so it is
 * spelled structurally; `versions` are newer than the installed one, newest
 * first (see `packages/boot/plugin-manager/src/types.ts` upstream).
 */
export interface PluginManagerSlice {
  listVersions: (name: string) => Promise<VersionList>;
}

/** The update fact one successful check publishes. */
interface UpdateFact {
  /** The version this process runs. */
  installed: string;
  /** The version the stable channel offers. */
  latest: string;
  /** When the registry published it, as an ISO 8601 string. */
  publishedAt?: string;
  /** The running DSH rejects this version; upgrading means upgrading DSH first. */
  incompatible: boolean;
  /** The registry's deprecation message, when the newest release is deprecated. */
  deprecated?: string;
  /** When the check ran, in epoch milliseconds. */
  checkedAt: number;
}

/**
 * The module-level fact store. `shellEnv`'s resolver is synchronous by
 * contract, so the timer-fed fact must live somewhere a plain import can read
 * without await — the same posture as the ports snapshot, and the same
 * module-singleton pattern as the shared agent (`lib/agent-shared.js`).
 */
let fact: UpdateFact | undefined;

/**
 * The row that currently owns the published fact. A newer `apply` replaces
 * it; a disposed old row compares identity before clearing or publishing,
 * so its cleanup cannot wipe or invalidate the replacement's fact/check.
 */
let currentOwner: object | undefined;

/**
 * The newest update fact this process has published, or undefined when no
 * check ran, the registry said "up to date", or the last check learned
 * nothing actionable.
 *
 * @returns the fact, for `shellEnv`'s synchronous resolver.
 */
export function currentUpdateFact(): UpdateFact | undefined {
  return fact;
}

/**
 * Publish (or clear) the update fact. Exported for the tests, which must be
 * able to stage a fact without a host plugin-manager — the same "tests-only"
 * carve-out as `clearNativeBackendCache`.
 *
 * @param next - the fact to publish, or undefined to clear.
 */
export function setUpdateFact(next: UpdateFact | undefined): void {
  fact = next;
}

/**
 * The interval a config asks for, floored at {@link MIN_INTERVAL_MS}. A check
 * spawns `pnpm view` in the profile, so a tight loop would hammer the
 * registry; the floor makes even `0` safe.
 *
 * @param ms - the configured interval, or undefined for the default.
 * @returns the interval the scheduler uses.
 */
export function clampInterval(ms: number | undefined): number {
  return Math.max(ms ?? DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS);
}

/**
 * How long after mount the first check waits: two to ten minutes, jittered.
 * The delay keeps the check off the startup path (a cold start must not wait
 * on a registry round-trip) and off the startup stampede of `pnpm` work the
 * profile is already doing.
 *
 * @param random - the randomness source, injectable for tests.
 * @returns the delay in milliseconds.
 */
export function firstDelayMs(random: () => number = Math.random): number {
  return 120_000 + random() * 480_000;
}

/**
 * Pick the version the fact should name: the stable channel's newest release
 * (`latest` tag) that is still a bundle. Prereleases ship on `next` by the
 * release discipline and never move `latest`, so they are not news; a version
 * that lost the bundle manifest could not be installed as an update. The list
 * is newest-first, so the first match is the newest.
 *
 * @param list - the version list `listVersions` answered with.
 * @returns the target version, or undefined when the stable channel has not moved.
 */
export function updateTarget(list: Extract<VersionList, { status: "listed" }>): ListedVersion | undefined {
  return list.versions.find((version) => version.bundle && version.tags.includes("latest"));
}

/**
 * Run one version check and publish (or clear) the shell-environment fact.
 *
 * The fact is the only observable for the periodic check, so the three
 * outcomes are handled together: an available target publishes it, an
 * up-to-date list clears a stale one, and a non-answer (no manager, a refused
 * list, a throwing service) leaves the previous fact standing. A check must
 * never become the noisiest thing in the app, so none of these throws.
 *
 * @param manager - the host plugin-manager, or undefined when the host has none.
 * @param installed - the installed version to name when the host has no manager.
 * @param now - the check's timestamp, injectable for tests.
 * @returns what the check learned.
 */
export async function inspectVersions(
  manager: PluginManagerSlice | undefined,
  installed: string,
  now: number = Date.now(),
  owner?: object,
): Promise<VersionCheck> {
  const canPublish = () => owner === undefined || owner === currentOwner;
  if (manager === undefined) {
    return {
      status: "unavailable",
      installed,
      checkedAt: now,
      problem: "no-manager",
      reason: "the host has no plugin-manager",
    };
  }
  let list: VersionList;
  try {
    list = await manager.listVersions(PACKAGE);
  } catch (error) {
    // `listVersions` resolves refusals into its result; a throw means the
    // service itself is broken. The next tick retries; nothing is published.
    return {
      status: "unavailable",
      installed,
      checkedAt: now,
      problem: "unknown",
      reason: messageOf(error),
    };
  }
  if (list.status !== "listed") {
    // A linked checkout (`not-updatable`), an unreachable registry, or an
    // unreadable listing is not news; the previous fact stays.
    return {
      status: "unavailable",
      installed,
      checkedAt: now,
      problem: list.problem,
      reason: list.reason,
    };
  }
  const target = updateTarget(list);
  if (target !== undefined) {
    const next: UpdateFact = {
      installed: list.installed,
      latest: target.version,
      ...(target.publishedAt === undefined ? {} : { publishedAt: target.publishedAt }),
      incompatible: target.incompatible !== undefined,
      ...(target.deprecated === undefined ? {} : { deprecated: target.deprecated }),
      checkedAt: now,
    };
    if (canPublish()) setUpdateFact(next);
    return { status: "available", installed: list.installed, checkedAt: now, registry: list.registry, latest: target };
  }
  // A `latest` tag the update could not install is a registry state worth
  // naming: saying "up to date" would imply the installed version is newest.
  const latest = list.versions.find((version) => version.tags.includes("latest"));
  if (latest !== undefined && !latest.bundle) {
    if (canPublish()) setUpdateFact(undefined);
    return {
      status: "unavailable",
      installed: list.installed,
      checkedAt: now,
      problem: "unknown",
      reason: `the registry's latest release ${latest.version} declares no dsh.bundle`,
    };
  }
  if (canPublish()) setUpdateFact(undefined);
  return { status: "current", installed: list.installed, checkedAt: now, registry: list.registry };
}

/** The error text behind an unknown thrown value. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Registry reads in flight, one per owning row (plus one owner-less key). */
const inflightByOwner = new Map<object, Promise<UpdateFact | undefined>>();
const UNOWNED = {};

/**
 * Run one check against the host's plugin-manager and publish the fact.
 * Concurrent callers for the same owner share the one in-flight read, so a
 * slow listing is never queried twice and no stale result overwrites the
 * newer fact. A replacement row has its own map key and is never made to
 * join a disposed owner's old registry read.
 *
 * @param manager - the host plugin-manager, or undefined when the host has none.
 * @param owner - the owning row; defaults to the current row when one is mounted.
 * @returns the published fact, or undefined when the check learned nothing.
 */
export async function checkForUpdate(manager: PluginManagerSlice | undefined, owner?: object): Promise<UpdateFact | undefined> {
  const effectiveOwner = owner ?? currentOwner;
  const key = effectiveOwner ?? UNOWNED;
  const existing = inflightByOwner.get(key);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const check = await inspectVersions(manager, "unknown", Date.now(), effectiveOwner);
    return check.status === "available" ? currentUpdateFact() : undefined;
  })().finally(() => {
    if (inflightByOwner.get(key) === pending) inflightByOwner.delete(key);
  });
  inflightByOwner.set(key, pending);
  return pending;
}

/**
 * The fact as one line, for the managed `DSH_*` variable and the log. The
 * wording is the same the doctor's section reuses, so "available" never
 * drifts between the two surfaces.
 *
 * @param update - the fact, or undefined.
 * @returns the message, or an empty string when there is nothing to say.
 */
export function updateFactMessage(update: UpdateFact | undefined): string {
  if (update === undefined) return "";
  const marks: string[] = [];
  if (update.incompatible) marks.push("requires a newer DSH first");
  if (update.deprecated !== undefined) marks.push(`deprecated: ${update.deprecated}`);
  const tail = marks.length === 0 ? "" : ` — ${marks.join("; ")}`;
  return `${update.latest} available (installed ${update.installed})${tail}`;
}

/**
 * The cordis context extended with the slices this service consumes. `logger`
 * and `pluginManager` belong to the harness, whose declarations are not
 * visible to this plugin, so they are spelled structurally on top of the
 * framework's {@link Context}.
 */
type UpdateCheckContext = Context & {
  logger?: {
    debug?: (message: string) => void,
  },
  pluginManager?: PluginManagerSlice,
};

/**
 * Mount the update check.
 *
 * @param ctx - the cordis context.
 * @param config - the schema-validated plugin config.
 */
export async function apply(ctx: UpdateCheckContext, config: UpdateCheckConfig = {}): Promise<void> {
  if (!(config.enabled ?? true)) return;
  const intervalMs = clampInterval(config.intervalMs);
  const debug = (message: string) => ctx.logger?.debug?.(message);
  const owner = {};
  currentOwner = owner;

  const tick = async (): Promise<void> => {
    try {
      // The read is the cordis-sanctioned one for a service this row does not
      // inject: `ctx.get` answers undefined when the host has no
      // plugin-manager (a headless harness, a bare composition), where a
      // property read would throw and mark the whole component failed.
      const manager = ctx.get("pluginManager") as UpdateCheckContext["pluginManager"];
      if (manager === undefined) {
        debug("wsl-update-check: the host has no plugin-manager; the check is skipped");
        return;
      }
      const published = await checkForUpdate(manager, owner);
      if (published === undefined) {
        debug("wsl-update-check: no newer stable release (or the registry was unreachable)");
        return;
      }
      debug(`wsl-update-check: ${updateFactMessage(published)}`);
    } catch (error) {
      // A check that cannot run is a next tick's business, never a session's
      // error: the timer swallows everything at debug level.
      debug(`wsl-update-check: the check failed (${(error as Error)?.message ?? error})`);
    }
  };

  const first = setTimeout(() => void tick(), firstDelayMs());
  const repeat = setInterval(() => void tick(), intervalMs);
  first.unref?.();
  repeat.unref?.();

  // Disposing matters: a config hot-reload re-runs apply(), and two live
  // timers would double the registry traffic. The published fact goes too —
  // the replacement row must not serve the old row's answer until its own
  // first check.
  ctx.effect(() => () => {
    clearTimeout(first);
    clearInterval(repeat);
    if (currentOwner === owner) {
      currentOwner = undefined;
      setUpdateFact(undefined);
    }
  });
}
