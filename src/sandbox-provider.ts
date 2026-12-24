/**
 * `ctx.sandbox` for a composition whose host plane runs on Windows while its
 * sessions work inside a distro: a distro UNC workspace is confined in the
 * distro by the same `bwrap` profile the model's own commands get, and every
 * other workspace is delegated unchanged to the shipped provider.
 *
 * ## Why this row exists
 *
 * The model-facing shell and filesystem live inside the `wsl` preset, but the
 * composition-root rows are host-plane consumers: the forge panel's Git status
 * (`client-ui-forge`'s `inspectCheckout`), the worktree service, the terminal
 * controller's agent launches and `ptc-runtime` resolve
 * `ctx.sandboxPolicy.resolve({ session })` and hand that workspace to
 * `ctx.sandbox.confine`. For a distro session the path is a
 * `\\wsl.localhost\<distro>\...` UNC identity, and the shipped win32 chain then
 * materialized a windows-acl write grant on it: `GetNamedSecurityInfoW` on the
 * 9P share answers Win32 1 (`ERROR_INVALID_FUNCTION`), so the command never ran
 * and the session panel reported `sandbox-local: windows-acl workspace grant
 * failed`.
 *
 * ## What replaces it
 *
 * For a distro root, `confine` returns a DISTRO argv — `bwrap … -- <program>
 * <args>` — because that is the only confinement that can govern a command
 * reading and writing that workspace. Two facts make it executable:
 *
 *   1. the program is normalized into distro coordinates: a git executable
 *      (host path, bare name, or the `DISTRO_GIT_SENTINEL` the root subprocess
 *      falls back to) becomes `git`, an absolute Linux path passes through, and
 *      any other program — a host-only binary, a `powershell.exe` — is refused
 *      with `SANDBOX_UNAVAILABLE`, because it can never run inside the distro;
 *   2. the root `subprocess` provider recognises the shape
 *      (`lib/sandbox-route.js`) and launches it in the distro, inserting the
 *      spawn's own scratch grants into the profile first. `enforcement` is the
 *      core's honest `partial`, with bwrap's denial dialect and runner-failure
 *      rules, so a denial reads like any other confined command.
 *
 * The delegation for a host root is untouched, which keeps the shipped platform
 * chain, its windows-acl grants and the ACL diagnosis skill for host sessions.
 *
 * This is a TypeScript source built to `lib/sandbox-provider.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/sandbox-provider
 */

import z from "@deepseek-ai/schemastery";
import type Schema from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { LocalSandboxProvider } from "@deepseek-ai/dsh-sandbox-local";
import { SandboxUnavailableError } from "@deepseek-ai/dsh-sandbox";
import type { ConfinedArgv, SandboxBackendDescription, SandboxPolicy } from "@deepseek-ai/dsh-sandbox";
import { WslSandbox } from "./sandbox.js";
import { PLUGIN_PROVIDER } from "./provider-marker.js";
import { mountTakeover } from "./service-takeover.js";
import { distroOfUnc } from "./distro-route.js";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { isGitProgram } from "./git-route.js";
import { isPosixAbsolute, posixToUnc } from "./paths.js";
import { distroFromWslHandle } from "./remote-terminal.js";
import { mapRemoteWorkspaceLocalPathSync, resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { effectiveDenyMasks, effectiveMaskWindowsDrive, effectiveWritableRoots } from "./provider-common.js";
import { masksInterop, SOCKET_ISOLATION_VALUES, SocketIsolationError, socketMasksFor as resolveSocketMasks, type SocketIsolation } from "./socket-isolation.js";
import { registerConfiguredWritableRoots } from "./configured-writable-roots.js";
import { validateWritableRootsByDistroConfig, validateWritableRootsConfig, writableRootsForDistro } from "./writable-roots.js";
import { linuxHomePath, runCapture } from "./wsl.js";
import { markSandboxProfileDistro } from "./sandbox-profile-distro.js";

/** The program git is launched as inside the distro. */
const DISTRO_GIT = "git";

/** The row's schema-validated configuration. */
export interface SandboxProviderConfig {
  /** The host chain's runner override, forwarded to `LocalSandboxProvider`. */
  runnerCommand: string[];
  /** The host runner's failure signatures, forwarded to `LocalSandboxProvider`. */
  runnerFailureSignatures: string[];
  /** The host chain's per-probe timeout, forwarded to `LocalSandboxProvider`. */
  probeTimeoutMs: number;
  /** The `wsl.exe` path the probe and the workspace check spawn. */
  wslPath: string;
  /** Extra write grants under `workspace-write`, in distro spelling. */
  writableRoots: string[];
  /**
   * Per-distro overrides of {@link writableRoots}: a distro named here grants
   * exactly that list instead, and an empty list grants nothing extra there.
   */
  writableRootsByDistro?: Record<string, string[]>;
  /** Distro paths hidden inside confined sessions. */
  denyReads?: string[];
  /** Socket masking stance inside distro `bwrap`. */
  socketIsolation?: SocketIsolation;
  /** WSL interop visibility stance; overrides `maskWindowsDrive` when set. */
  interopVisibility?: "visible" | "masked" | "disabled";
  /** Shadow `/mnt` inside distro `bwrap`. */
  maskWindowsDrive?: boolean;
  /** Official remote-workspace placeholder store; empty uses the default store. */
  remoteWorkspaceStore?: string;
}

/** Interactive Linux shell launch used when confining a bare `wsl.exe` terminal request. */
const WSL_INTERACTIVE_SHELL_ARGV = [
  "/bin/sh",
  "-c",
  'if [ -n "${SHELL:-}" ] && [ -x "$SHELL" ]; then exec "$SHELL" -i; elif [ -x /bin/bash ]; then exec /bin/bash -i; else exec /bin/sh -i; fi',
] as const;

/**
 * Whether `argv` is a bare `wsl.exe` terminal shell request (optionally with
 * `-i`/`-l`) rather than a host binary or explicit `wsl.exe --exec ...` call.
 */
export function isWslTerminalShellLaunch(argv: readonly string[]): boolean {
  if (argv.length < 1) return false;
  const program = argv[0];
  if (typeof program !== "string" || program.length === 0) return false;
  const base = program.slice(Math.max(program.lastIndexOf("/"), program.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.exe$/u, "");
  if (base !== "wsl") return false;
  return argv.slice(1).every((arg) => arg === "-i" || arg === "-l");
}

/**
 * The distro spelling of one command's program.
 *
 * @param program - the argv's program, as the caller resolved it.
 * @returns the program to run inside the distro.
 */
function distroProgram(program: string): string {
  if (isGitProgram(program)) return DISTRO_GIT;
  return program;
}

/**
 * Whether a program can run inside the distro at all.
 *
 * @param program - the argv's program.
 * @returns true for a git launch or an absolute Linux path.
 */
function isDistroProgram(program: string): boolean {
  return isGitProgram(program) || isPosixAbsolute(program);
}

/**
 * The two-world sandbox provider: a distro workspace gets the `bwrap` profile,
 * a host workspace the shipped platform chain.
 */
export class WslSandboxProvider extends LocalSandboxProvider {
  /** The brand the in-app doctor's takeover report matches. */
  get [PLUGIN_PROVIDER](): "sandbox" {
    return "sandbox";
  }

  private readonly routeContext: Context;
  private readonly config: SandboxProviderConfig;
  private readonly wsl: InstanceType<typeof WslSandbox>;
  private readonly denyReads: readonly string[];
  private readonly socketIsolation: SocketIsolation;

  /**
   * @param ctx - the row's context; it owns the provision.
   * @param config - the schema-validated row config.
   */
  constructor(ctx: Context, config: SandboxProviderConfig) {
    // The upstream constructor applies the platform runner chain and its
    // windows-acl grant bookkeeping; the row supplies the same defaults the
    // loader would, because this call does not go through the shipped schema.
    super(ctx, {
      runnerCommand: config.runnerCommand,
      runnerFailureSignatures: config.runnerFailureSignatures,
      probeTimeoutMs: config.probeTimeoutMs,
    });
    this.routeContext = ctx;
    validateWritableRootsConfig(config.writableRoots);
    validateWritableRootsByDistroConfig(config.writableRootsByDistro);
    ctx.effect(() => registerConfiguredWritableRoots({ writableRoots: config.writableRoots ?? [], writableRootsByDistro: config.writableRootsByDistro, wslPath: config.wslPath }));
    const denyReads = config.denyReads ?? [];
    validateDenyReadsConfig(denyReads);
    this.config = config;
    this.denyReads = denyReads;
    this.socketIsolation = config.socketIsolation ?? "off";
    this.wsl = new WslSandbox({
      wslPath: config.wslPath,
      maskWindowsDrive: effectiveMaskWindowsDrive(config),
    });
  }

  /**
   * Run one in-distro probe. The shared probe caches (`socketMasksFor`,
   * `resolveDenyMasks`, `ensureWritableRoots`) each race a caller's own signal
   * around the shared promise, so this runner must never capture one caller's
   * signal — its cancellation would fail the probe for every other caller.
   */
  private runProbe(argv: readonly string[]): Promise<string> {
    const launch = this.config.wslPath.endsWith(".mjs") && argv[0] === this.config.wslPath
      ? [process.execPath, this.config.wslPath, ...argv.slice(1)]
      : [...argv];
    return runCapture(launch);
  }

  private async socketMasksFor(distro: string, mode: SandboxPolicy["mode"], signal?: AbortSignal): Promise<string[]> {
    if (this.socketIsolation === "off") return [];
    try {
      return await resolveSocketMasks({
        mode: this.socketIsolation,
        wslPath: this.config.wslPath,
        distro,
        run: (argv) => this.runProbe(argv),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (error instanceof SocketIsolationError) throw new SandboxUnavailableError(mode, error.message);
      throw error;
    }
  }

  private resolveDistroFromHost(hostId: string): string {
    try {
      const registry = this.routeContext.get?.("execHosts") as {
        get?: (handle: string) => { displayName?: unknown } | undefined;
        list?: () => Array<{ handle?: unknown; displayName?: unknown }>;
      } | undefined;
      const entry = registry?.get?.(hostId)
        ?? registry?.list?.().find((candidate) => String(candidate.handle) === hostId);
      const display = typeof entry?.displayName === "string" ? entry.displayName.trim() : "";
      if (display.length > 0 && !/\s/u.test(display)) return display;
    } catch {
      // Fall through to the default handle suffix convention.
    }
    return distroFromWslHandle(hostId);
  }

  private resolveWorkspaceRoot(rawRoot: string): { distro: string; workspaceRoot: string } | undefined {
    const direct = distroOfUnc(rawRoot);
    if (direct !== undefined) return { distro: direct, workspaceRoot: rawRoot };
    const store = resolveRemoteWorkspaceStore(this.config.remoteWorkspaceStore);
    if (store.length === 0) return undefined;
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(store, rawRoot);
      if (mapped === undefined) return undefined;
      const distro = this.resolveDistroFromHost(mapped.host);
      if (distro.length === 0) return undefined;
      return { distro, workspaceRoot: posixToUnc(distro, mapped.remotePath) };
    } catch {
      return undefined;
    }
  }

  /**
   * Wrap one argv under the policy, in the world the policy's workspace names.
   *
   * @param argv - the exact argv the caller is about to spawn. For a distro
   *   root it must carry a distro-runnable program or bare `wsl.exe` shell
   *   request; the root subprocess resolved it (a host git path normalizes, a
   *   host-only binary is refused).
   * @param policy - the per-call file-effect policy.
   * @param signal - cancellation while the distro is probed and checked.
   * @returns the argv to spawn instead, in the seam's `ConfinedArgv` shape.
   * @throws {SandboxUnavailableError} when the policy is a distro one and the
   *   command cannot be confined there (no usable `bwrap`, or a host-only
   *   program).
   */
  override async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    const resolvedRoot = this.resolveWorkspaceRoot(policy.workspaceRoot);
    if (resolvedRoot === undefined) return super.confine(argv, policy, signal);
    const { distro, workspaceRoot } = resolvedRoot;
    const program = argv[0];
    if (typeof program !== "string" || program.length === 0) {
      throw new SandboxUnavailableError(policy.mode, "the confined command names no program, so it cannot run inside the distro");
    }
    const isTerminalShell = isWslTerminalShellLaunch(argv);
    if (!isTerminalShell && !isDistroProgram(program)) {
      throw new SandboxUnavailableError(
        policy.mode,
        `this command's program ("${program}") is a host program, and the workspace is inside WSL distro "${distro}" `
        + `(${workspaceRoot}). A host process cannot be confined around a 9P share: Windows ACLs do not exist there, `
        + "and bwrap governs only distro processes. Run the command through the session's WSL environment, or switch this "
        + "session to danger-full-access.",
      );
    }
    signal?.throwIfAborted();
    const mappedAdditional = policy.additionalWritableRoots?.map((root) => {
      const mapped = this.resolveWorkspaceRoot(root);
      if (mapped !== undefined && mapped.distro.toLowerCase() === distro.toLowerCase()) {
        return mapped.workspaceRoot;
      }
      return root;
    });
    const effectivePolicy: SandboxPolicy = {
      ...policy,
      workspaceRoot,
      ...(mappedAdditional === undefined ? {} : { additionalWritableRoots: mappedAdditional }),
    };
    const writableRoots = await this.writableRootsFor(distro, effectivePolicy, signal);
    const socketMasks = await this.socketMasksFor(distro, effectivePolicy.mode, signal);
    // Keyed on the list, not the stance: strict lists `/run/WSL` only when the
    // distro has the directory (bwrap cannot create its mount point).
    const maskInterop = masksInterop(socketMasks);
    const denyMasks = await effectiveDenyMasks({
      entries: this.denyReads,
      sandbox: true,
      mode: effectivePolicy.mode,
      distro,
      workspaceRoot: effectivePolicy.workspaceRoot,
      writableRoots,
      wslPath: this.config.wslPath,
      run: (argv) => this.runProbe(argv),
      signal,
    });
    const distroArgv = isTerminalShell
      ? [...WSL_INTERACTIVE_SHELL_ARGV]
      : [distroProgram(program), ...argv.slice(1)];
    const confined = await this.wsl.confine(distroArgv, {
      mode: effectivePolicy.mode,
      workspaceRoot: effectivePolicy.workspaceRoot,
    }, {
      distro,
      writableRoots,
      socketMasks,
      maskInterop,
      denyMasks,
      ...(signal === undefined ? {} : { signal }),
    });
    return {
      argv: markSandboxProfileDistro(confined.argv, distro),
      enforcement: confined.enforcement,
      denialSignatures: confined.denialSignatures,
      runnerFailureRules: confined.runnerFailureRules,
    };
  }

  /**
   * Report no single backend: this provider confines a distro workspace with
   * `bwrap` inside the distro and a host workspace with the shipped platform
   * chain. `describe()` carries no policy, so the inherited local
   * implementation would name the host runner (for example `windows-acl`) even
   * for a call that will run `bwrap` in the distro. Returning `undefined` is the
   * seam's "not deterministically known" answer and never misreports the world.
   *
   * @param signal - checks cancellation before returning the unknown answer.
   * @returns always `undefined`.
   */
  override describe(signal?: AbortSignal): Promise<SandboxBackendDescription | undefined> {
    return Promise.resolve().then(() => {
      signal?.throwIfAborted();
      return undefined;
    });
  }

  /**
   * The extra write grants for one distro call: the row's `writableRoots` plus
   * the policy's `additionalWritableRoots`, resolved to distro paths and
   * physically checked once per process — the shell provider's own policy, so
   * both planes grant the same table. The caller's git scratch is NOT here: it
   * is declared by the spawn's environment and granted by the spawn route.
   *
   * @param distro - the distro the command runs in.
   * @param policy - the per-call file-effect policy.
   * @param signal - optional cancellation for the one-time checks.
   * @returns the roots to bind read-write; empty outside `workspace-write`.
   * @throws {SandboxInvalidRootError} when an entry cannot be granted.
   */
  private async writableRootsFor(distro: string, policy: SandboxPolicy, signal?: AbortSignal): Promise<string[]> {
    if (policy.mode !== "workspace-write") return [];
    const configured = writableRootsForDistro({ configured: this.config.writableRoots, configuredByDistro: this.config.writableRootsByDistro }, distro);
    if (configured.length === 0 && (policy.additionalWritableRoots?.length ?? 0) === 0) return [];
    // Only a `~` entry needs the distro home; absolute entries need no probe.
    const needsHome = configured.some((root) => root === "~" || root.startsWith("~/"));
    const home = needsHome ? await linuxHomePath(distro, { wslPath: this.config.wslPath, ...(signal === undefined ? {} : { signal }) }) : "";
    return effectiveWritableRoots({
      configured: this.config.writableRoots,
      configuredByDistro: this.config.writableRootsByDistro,
      policy,
      distro,
      home,
      wslPath: this.config.wslPath,
      ...(signal === undefined ? {} : { signal }),
      run: (rootArgv) => this.runProbe(rootArgv),
    });
  }
}

/**
 * The row the loader mounts: registers {@link WslSandboxProvider} under the
 * `sandbox` name now, or after an outgoing provision releases (see
 * {@link mountTakeover}).
 */
export default class WslSandboxProviderRow {
  static Config = z.object({
    /** The host chain's runner override, forwarded to `LocalSandboxProvider`. */
    runnerCommand: z.array(z.string()).default([]),
    /** The host runner's failure signatures, forwarded to `LocalSandboxProvider`. */
    runnerFailureSignatures: z.array(z.string()).default([]),
    /** The host chain's per-probe timeout, forwarded to `LocalSandboxProvider`. */
    probeTimeoutMs: z.natural().default(5_000),
    /** The `wsl.exe` path the probe and the workspace check spawn. */
    wslPath: z.string().default("wsl.exe"),
    /** Extra write grants under `workspace-write`, in distro spelling. */
    writableRoots: z.array(z.string()).default([]),
    /**
     * Per-distro overrides of `writableRoots`, the same shape and rules as
     * `wsl-shell`'s key. A distro with its own list grants it verbatim, so a
     * cache list written for one distro stops refusing commands in another.
     */
    writableRootsByDistro: z.dict(z.array(z.string())).default({}) as unknown as Schema<Record<string, string[]>>,
    /** Distro paths hidden inside confined sessions. */
    denyReads: z.array(z.string()).default([]),
    /** Socket masking stance inside distro `bwrap`. */
    socketIsolation: z.union([...SOCKET_ISOLATION_VALUES]).default("off"),
    /** WSL interop visibility stance; overrides `maskWindowsDrive` when set. */
    interopVisibility: z.union(["visible", "masked", "disabled"]),
    /** Shadow `/mnt` inside distro `bwrap`. */
    maskWindowsDrive: z.boolean().default(false),
    /** Official remote-workspace placeholder store; empty uses the default store. */
    remoteWorkspaceStore: z.string().default(""),
  });

  /**
   * @param ctx - the row's context; it owns the provider's provision.
   * @param config - the schema-validated row config.
   */
  constructor(ctx: Context, config: SandboxProviderConfig) {
    mountTakeover(ctx, "sandbox", () => { new WslSandboxProvider(ctx, config); });
  }
}
