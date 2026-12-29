/**
 * Scoped `subprocess` provider for the Layer B WSL LSP isolation group.
 *
 * The upstream `@deepseek-ai/dsh-lsp-stdio` provider launches each configured
 * language server through `ctx.subprocess.resolveExecutable()` and
 * `ctx.subprocess.spawn()`. This adapter keeps that contract inside the
 * distro:
 *
 * - Executables are validated as POSIX absolute paths or bare PATH names and
 *   resolved inside the distro, never on the Windows host.
 * - `spawn()` accepts only the piped stdin/stdout plus collected stderr shape
 *   the LSP provider asks for, derives the distro and Linux cwd from the WSL
 *   UNC `cwd` returned by the sibling `lsp-fs-wsl` adapter, and launches
 *   `wsl.exe -d <distro> --cd <cwd> --exec bwrap ... -- <command> args` under
 *   the plugin's read-only bwrap profile (private writable `/tmp`).
 * - Explicit env entries are forwarded through `WSLENV`; the host PATH and
 *   credential-shaped ambient variables never enter the distro process.
 * - Anything outside this shape fails closed with a subprocess error.
 *
 * @module dsh-plugin-wsl-env/lsp-subprocess-wsl
 */

import { spawn as nodeSpawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import z from "@deepseek-ai/schemastery";
import { SubprocessError, scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";
import type {
  SubprocessCollectedOutputs,
  SubprocessHandle,
  SubprocessOutputRead,
  SubprocessOutcome,
  SubprocessSpawnSpec,
  SubprocessTerminalEnvironment,
} from "@deepseek-ai/dsh-subprocess";
import type { Context } from "@deepseek-ai/cordis";
import { bwrapArgvPrefix, type BwrapDenyMasks } from "./bwrap.js";
import { isDeniedReadPath } from "./deny-reads.js";
import {
  filterMasksUnderPrivateTmp,
  getCachedWslLspConfinement,
  prepareWslLspConfinement,
  resolveLspWslPath,
  type ResolvedWslLspConfinement,
  type WslLspEnvironmentPolicy,
} from "./lsp-confinement.js";
import { DEFAULT_WSL_PATH } from "./wsl.js";
import { isWslUnc, uncToPosix } from "./paths.js";

/** Loader row identity. */
export const name = "lsp-subprocess-wsl";
/** No eager service reads; the adapter only serves lsp-stdio in its isolate group. */
export const inject: string[] = [];
/** @param ctx - isolated preset context. @param config - wsl.exe path. */
export const Config = z.object({ wslPath: z.string().default(DEFAULT_WSL_PATH) });

/** Configuration slice this row reads. */
export interface WslLspSubprocessConfig {
  wslPath: string;
}

/** Optional confinement options mirrored into the LSP bwrap profile. */
export interface WslLspConfinementOptions {
  readonly maskWindowsDrive?: boolean;
  readonly unshareNet?: boolean;
  readonly denyMasks?: BwrapDenyMasks;
  readonly socketMasks?: readonly string[];
  readonly maskInterop?: boolean;
}

/** Validate a configured language-server command without resolving it on the host. */
export function validateWslLspCommand(command: unknown): string {
  if (typeof command !== "string" || command.length === 0 || command.includes("\0") || /[\r\n]/u.test(command)) {
    throw new SubprocessError("WSL LSP command must be a non-empty single-line executable", "SUBPROCESS_INVALID_ARGV");
  }
  if (command.includes("\\")) {
    throw new SubprocessError("WSL LSP command must use POSIX syntax, not Windows backslashes", "SUBPROCESS_INVALID_ARGV");
  }
  if (/^[A-Za-z]:/u.test(command)) {
    throw new SubprocessError("WSL LSP command must not be a Windows drive path", "SUBPROCESS_INVALID_ARGV");
  }
  if (command.startsWith("/")) {
    if (command.split("/").some((part) => part === "..")) {
      throw new SubprocessError("WSL LSP command must not contain '..' segments", "SUBPROCESS_INVALID_ARGV");
    }
    return command;
  }
  if (!/^[A-Za-z0-9._+-]+$/u.test(command) || command.startsWith("-")) {
    throw new SubprocessError(
      `WSL LSP command must be an absolute POSIX path or a bare executable name: ${JSON.stringify(command)}`,
      "SUBPROCESS_INVALID_ARGV",
    );
  }
  return command;
}

function validateEnvName(key: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
    throw new SubprocessError(`WSL LSP env name is not a POSIX identifier: ${JSON.stringify(key)}`, "SUBPROCESS_INVALID_ARGV");
  }
}

/** Fully built host-side launch request for one WSL language server. */
export interface WslLspLaunch {
  readonly file: string;
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly distro: string;
  readonly linuxCwd: string;
  readonly mode: "read-only";
}

/**
 * Build the `wsl.exe` argv, environment, and working directory for one LSP
 * language-server launch. Pure and exported for unit tests.
 */
export function buildWslLspLaunch(
  config: WslLspSubprocessConfig,
  spec: SubprocessSpawnSpec,
  allowedCommands: ReadonlySet<string>,
  confinement: WslLspConfinementOptions = {},
): WslLspLaunch {
  if (!Array.isArray(spec.argv) || spec.argv.length === 0) {
    throw new SubprocessError("WSL LSP spawn requires a non-empty argv", "SUBPROCESS_INVALID_ARGV");
  }
  const argv = spec.argv.map((part) => {
    if (typeof part !== "string" || part.includes("\0") || /[\r\n]/u.test(part)) {
      throw new SubprocessError("WSL LSP argv entries must be NUL-free single-line strings", "SUBPROCESS_INVALID_ARGV");
    }
    return part;
  });
  const command = argv[0];
  if (command === undefined || !allowedCommands.has(command)) {
    throw new SubprocessError(
      `WSL LSP spawn command was not resolved by this provider: ${JSON.stringify(command)}`,
      "SUBPROCESS_EXECUTABLE_NOT_FOUND",
    );
  }
  if (!isWslUnc(spec.cwd)) {
    throw new SubprocessError(
      `WSL LSP spawn cwd must be a WSL UNC workspace path, got ${JSON.stringify(spec.cwd)}`,
      "SUBPROCESS_INVALID_ARGV",
    );
  }
  const parsed = uncToPosix(spec.cwd);
  if (parsed === undefined || parsed.distro.trim().length === 0) {
    throw new SubprocessError(`WSL LSP spawn cwd cannot be parsed: ${JSON.stringify(spec.cwd)}`, "SUBPROCESS_INVALID_ARGV");
  }
  const distro = parsed.distro;
  const linuxCwd = parsed.linuxPath;
  if (confinement.denyMasks !== undefined && isDeniedReadPath(linuxCwd, confinement.denyMasks)) {
    throw new SubprocessError(
      `WSL LSP spawn refused: workspace ${JSON.stringify(linuxCwd)} is hidden by denyReads`,
      "SUBPROCESS_SPAWN_FAILED",
    );
  }
  if (spec.stdio.stdin !== "pipe" || spec.stdio.stdout !== "pipe") {
    throw new SubprocessError("WSL LSP spawn supports only piped stdin and stdout", "SUBPROCESS_INVALID_ARGV");
  }
  if (typeof spec.stdio.stderr !== "object" || spec.stdio.stderr === null
    || typeof (spec.stdio.stderr as { maxBytes?: unknown }).maxBytes !== "number"
    || (spec.stdio.stderr as { maxBytes: number }).maxBytes <= 0) {
    throw new SubprocessError("WSL LSP spawn requires collected stderr with a positive maxBytes", "SUBPROCESS_INVALID_ARGV");
  }
  if (spec.stdio.control !== undefined) {
    throw new SubprocessError("WSL LSP spawn does not support a control channel", "SUBPROCESS_INVALID_ARGV");
  }
  const filtered = filterMasksUnderPrivateTmp({
    maskWindowsDrive: confinement.maskWindowsDrive === true,
    unshareNet: confinement.unshareNet === true,
    denyMasks: {
      dirs: confinement.denyMasks?.dirs ?? [],
      files: confinement.denyMasks?.files ?? [],
    },
    socketMasks: confinement.socketMasks ?? [],
    maskInterop: confinement.maskInterop === true,
  });
  const prefix = bwrapArgvPrefix(
    { mode: "read-only", workspaceRoot: linuxCwd },
    {
      readOnlyPrivateRunDir: "/tmp",
      maskWindowsDrive: filtered.maskWindowsDrive,
      unshareNet: filtered.unshareNet,
      denyMasks: filtered.denyMasks,
      socketMasks: filtered.socketMasks,
      maskInterop: filtered.maskInterop,
    },
  );
  const args = ["-d", distro, "--cd", linuxCwd, "--exec", ...prefix, ...argv];
  const explicit: Record<string, string> = {};
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    if (value === undefined) continue;
    validateEnvName(key);
    explicit[key] = String(value);
  }
  const env: NodeJS.ProcessEnv = {
    ...scrubbedParentEnv(),
    ...explicit,
    WSL_UTF8: "1",
  };
  if (Object.keys(explicit).length > 0) {
    env.WSLENV = `${Object.keys(explicit).join(":")}:WSL_UTF8`;
  }
  return {
    file: config.wslPath || DEFAULT_WSL_PATH,
    args,
    env,
    cwd: process.cwd(),
    distro,
    linuxCwd,
    mode: "read-only",
  };
}

class StderrTailCollector {
  private chunks: Buffer[] = [];
  private retained = 0;
  private total = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length;
    this.chunks.push(chunk);
    this.retained += chunk.length;
    while (this.retained > this.maxBytes && this.chunks.length > 0) {
      const first = this.chunks[0];
      if (first === undefined) break;
      const overflow = this.retained - this.maxBytes;
      if (first.length <= overflow) {
        this.chunks.shift();
        this.retained -= first.length;
      } else {
        this.chunks[0] = first.subarray(overflow);
        this.retained -= overflow;
      }
    }
  }

  readFrom(fromByte: number): SubprocessOutputRead {
    const text = Buffer.concat(this.chunks).toString("utf8");
    return {
      text,
      nextOffset: this.total,
      lossy: fromByte < this.total - this.retained || (fromByte === 0 && this.total > this.retained),
    };
  }
}

/** Subprocess provider subset serving the isolated WSL LSP group. */
export class WslLspSubprocess {
  private readonly ctx: Context;
  private readonly config: WslLspSubprocessConfig;
  private readonly allowedCommands = new Set<string>();
  /** Test hook: replace the host-side process spawn (production uses node:child_process). */
  spawnImpl: typeof nodeSpawn = nodeSpawn;
  /** Test hook: override the in-distro `denyReads` probe runner. */
  probeDenyReads?: (argv: string[]) => Promise<string>;
  /** Test hook: override the in-distro `socketIsolation` probe runner. */
  probeSockets?: (argv: string[]) => Promise<string>;

  constructor(ctx: Context, config: WslLspSubprocessConfig) {
    this.ctx = ctx;
    this.config = config;
  }

  private environmentPolicy(): WslLspEnvironmentPolicy | undefined {
    const lookup = (this.ctx as { get?: (name: string) => unknown }).get;
    if (typeof lookup !== "function") return undefined;
    try {
      const value = lookup.call(this.ctx, "wslEnvironmentPolicy");
      return value !== null && typeof value === "object" ? value as WslLspEnvironmentPolicy : undefined;
    } catch {
      return undefined;
    }
  }

  /** Asynchronously probe and cache LSP confinement masks for `distro`. */
  async prepareConfinement(distro: string, signal?: AbortSignal): Promise<ResolvedWslLspConfinement> {
    const policy = this.environmentPolicy();
    return prepareWslLspConfinement({
      wslPath: resolveLspWslPath(this.config.wslPath, policy),
      distro,
      policy,
      signal,
      ...(this.probeDenyReads === undefined ? {} : { runDenyReads: this.probeDenyReads }),
      ...(this.probeSockets === undefined ? {} : { runSockets: this.probeSockets }),
    });
  }

  async resolveExecutable(command: string, _env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const validated = validateWslLspCommand(command);
    this.allowedCommands.add(validated);
    return validated;
  }

  async terminalEnvironment(_signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    return { platform: "posix", defaultShell: "/bin/bash" };
  }

  spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    const policy = this.environmentPolicy();
    const effectiveWslPath = resolveLspWslPath(this.config.wslPath, policy);
    const distro = isWslUnc(spec.cwd) ? (uncToPosix(spec.cwd)?.distro ?? "") : "";
    let confinement: WslLspConfinementOptions = {};
    if (distro.length > 0) {
      let resolved: ResolvedWslLspConfinement | undefined;
      try {
        resolved = getCachedWslLspConfinement(effectiveWslPath, distro, policy);
      } catch (error) {
        throw new SubprocessError(
          `WSL LSP confinement failed: ${error instanceof Error ? error.message : String(error)}`,
          "SUBPROCESS_SPAWN_FAILED",
          error instanceof Error ? { cause: error } : undefined,
        );
      }
      if (resolved === undefined) {
        const reasons: string[] = [];
        if (Array.isArray(policy?.denyReads) && policy.denyReads.length > 0) reasons.push("denyReads");
        if (typeof policy?.socketIsolation === "string" && policy.socketIsolation !== "off") {
          reasons.push(`socketIsolation: ${policy.socketIsolation}`);
        }
        const label = reasons.length > 0 ? reasons.join(" and ") : "confinement policy";
        throw new SubprocessError(
          `WSL LSP confinement masks for ${label} are not yet resolved or have expired for distro "${distro}"; refusing to start an unmasked language server.`,
          "SUBPROCESS_SPAWN_FAILED",
        );
      }
      confinement = resolved;
    }
    const launch = buildWslLspLaunch({ wslPath: effectiveWslPath }, spec, this.allowedCommands, confinement);
    let child;
    try {
      child = this.spawnImpl(launch.file, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      throw new SubprocessError(
        `cannot start WSL language server: ${error instanceof Error ? error.message : String(error)}`,
        "SUBPROCESS_SPAWN_FAILED",
        { cause: error },
      );
    }
    const stderrMax = (spec.stdio.stderr as { maxBytes: number }).maxBytes;
    const stderrTail = new StderrTailCollector(stderrMax);
    child.stderr?.on("data", (chunk: Buffer) => stderrTail.push(chunk));
    let settled = false;
    let resolveDone: (outcome: SubprocessOutcome) => void = () => {};
    let rejectDone: (error: unknown) => void = () => {};
    const done = new Promise<SubprocessOutcome>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    const terminate = (): void => {
      if (settled) return;
      try {
        child.kill("SIGTERM");
      } catch {
        // Best effort; the process may already be gone.
      }
    };
    const onAbort = (): void => { terminate(); };
    child.once("error", (error: Error) => {
      if (settled) return;
      settled = true;
      spec.signal?.removeEventListener("abort", onAbort);
      rejectDone(error);
    });
    child.once("close", (code: number | null, signalName: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      spec.signal?.removeEventListener("abort", onAbort);
      resolveDone({ exitCode: code, signal: signalName });
    });
    if (spec.signal !== undefined) {
      if (spec.signal.aborted) terminate();
      else spec.signal.addEventListener("abort", onAbort, { once: true });
    }
    const collected: SubprocessCollectedOutputs = {
      stderr: { readFrom: (offset: number) => stderrTail.readFrom(offset) },
    };
    return {
      stdin: child.stdin as Writable,
      stdout: child.stdout as Readable,
      stderr: undefined,
      control: undefined,
      collected,
      done,
      terminate,
      waitForExit: async (signal?: AbortSignal): Promise<boolean> => {
        if (settled) return true;
        if (signal?.aborted === true) return false;
        return await new Promise<boolean>((resolve) => {
          let finished = false;
          const finish = (value: boolean): void => {
            if (finished) return;
            finished = true;
            signal?.removeEventListener("abort", onWaitAbort);
            resolve(value);
          };
          const onWaitAbort = (): void => finish(false);
          signal?.addEventListener("abort", onWaitAbort, { once: true });
          done.then(() => finish(true), () => finish(true));
        });
      },
    };
  }

  spawnTerminal(): Promise<never> {
    return Promise.reject(new SubprocessError("WSL LSP subprocess adapter does not provide terminals", "SUBPROCESS_PTY_UNAVAILABLE"));
  }
}

/** Cordis row apply. */
export function apply(ctx: Context, config: WslLspSubprocessConfig): void {
  ctx.provide("subprocess", new WslLspSubprocess(ctx, config));
}

export default class WslLspSubprocessRow {
  static Config = Config;
  constructor(ctx: Context, config: WslLspSubprocessConfig) {
    apply(ctx, config);
  }
}
