/**
 * Peer-free multiplexed in-distro file watcher and adaptive polling fallback
 * for Layer B (`WslRoutingFileSystem.watch`).
 *
 * Layer B remote-workspace UI surfaces observe files and directories through
 * the root `ctx.fs.watch()`. Polling through the exec-host daemon costs
 * multiple RPCs per second and occupies worker threads. When possible this
 * module runs one shared Node/Electron `fs.watch` event hub process per WSL
 * distro, multiplexing refcounted directory handles across all active watches
 * with leading + coalesced trailing invalidations and zero steady-state daemon
 * RPCs. Whenever the hub cannot arm (missing parent, inotify limit, missing
 * runtime, or test fakes), callers fall back to {@link startAdaptiveRemotePoll}
 * over a single-RPC remote fingerprint.
 *
 * This is a TypeScript source built to `lib/remote-watch.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/remote-watch
 */

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { DEFAULT_WSL_PATH } from "./wsl.js";

/** Prepared in-distro Node or Electron runtime reused by the watch hub. */
export interface WslWatchRuntime {
  readonly nodeBinary: string;
  readonly runtimePrefix: readonly string[];
}

const runtimeCache = new Map<string, WslWatchRuntime>();

function runtimeCacheKey(wslPath: string, distro: string): string {
  const effectiveWsl = wslPath.trim().length > 0 ? wslPath.trim() : DEFAULT_WSL_PATH;
  return `${effectiveWsl}\u0000${distro.trim().toLowerCase()}`;
}

/** Remember a verified Node/Electron runtime for `(wslPath, distro)`. */
export function rememberWslWatchRuntime(wslPath: string, distro: string, runtime: WslWatchRuntime): void {
  const normalizedDistro = distro.trim();
  const nodeBinary = runtime.nodeBinary.trim();
  if (normalizedDistro.length === 0 || nodeBinary.length === 0) return;
  runtimeCache.set(runtimeCacheKey(wslPath, normalizedDistro), {
    nodeBinary,
    runtimePrefix: [...runtime.runtimePrefix],
  });
}

/** Retrieve the cached watch runtime for `(wslPath, distro)`, if any. */
export function getCachedWslWatchRuntime(wslPath: string, distro: string): WslWatchRuntime | undefined {
  const normalizedDistro = distro.trim();
  if (normalizedDistro.length === 0) return undefined;
  const cached = runtimeCache.get(runtimeCacheKey(wslPath, normalizedDistro));
  if (cached === undefined) return undefined;
  return {
    nodeBinary: cached.nodeBinary,
    runtimePrefix: [...cached.runtimePrefix],
  };
}

/** Clear cached watch runtimes (tests). */
export function resetWslWatchRuntimeCache(): void {
  runtimeCache.clear();
}

function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/**
 * Self-contained CommonJS program run inside the distro by
 * {@link WslRemoteWatchHub}. Speaks newline-delimited JSON over stdio:
 *   - Host -> child: `add` (`{op, id, path, kind}`), `remove` (`{op, id}`), `shutdown`
 *   - Child -> host: `hello` (`{type, pid}`), `ready`, `change`, `error`, `hb`
 *
 * Uses one refcounted `fs.watch` handle per unique directory. Directory watches
 * observe direct entries and also best-effort watch the parent directory so
 * delete/recreate swaps re-attach the primary handle to the new inode.
 */
export function remoteWatchScript(options: { coalesceMs?: number; heartbeatMs?: number } = {}): string {
  const coalesceMs = clampInteger(options.coalesceMs, 150, 10, 5_000);
  const heartbeatMs = clampInteger(options.heartbeatMs, 15_000, 500, 120_000);
  return [
    '"use strict";',
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    'const readline = require("node:readline");',
    `const COALESCE_MS = ${String(coalesceMs)};`,
    `const HEARTBEAT_MS = ${String(heartbeatMs)};`,
    "const dirHandles = new Map();",
    "const subs = new Map();",
    "let shuttingDown = false;",
    "let hb = null;",
    "let rl = null;",
    "const write = (msg) => {",
    "  if (shuttingDown) return;",
    "  try {",
    '    process.stdout.write(JSON.stringify(msg) + "\\n");',
    "  } catch {",
    "    shutdown(0);",
    "  }",
    "};",
    "const shutdown = (code) => {",
    "  if (shuttingDown) return;",
    "  shuttingDown = true;",
    "  if (hb !== null) { clearInterval(hb); hb = null; }",
    "  for (const sub of subs.values()) {",
    "    try { sub.cleanup(); } catch {}",
    "  }",
    "  subs.clear();",
    "  for (const entry of dirHandles.values()) {",
    "    try { entry.watcher.close(); } catch {}",
    "  }",
    "  dirHandles.clear();",
    "  if (rl !== null) { try { rl.close(); } catch {} }",
    "  process.exit(code);",
    "};",
    "const attach = (dirPath, onEvent, onErr) => {",
    "  let entry = dirHandles.get(dirPath);",
    "  if (!entry) {",
    "    const watcher = fs.watch(dirPath, { persistent: true });",
    "    entry = { watcher, listeners: new Set(), errors: new Set() };",
    "    dirHandles.set(dirPath, entry);",
    '    watcher.on("change", (ev, name) => {',
    "      for (const fn of [...entry.listeners]) fn(ev, name);",
    "    });",
    '    watcher.on("error", (err) => {',
    "      if (dirHandles.get(dirPath) === entry) {",
    "        dirHandles.delete(dirPath);",
    "        try { entry.watcher.close(); } catch {}",
    "      }",
    "      for (const fn of [...entry.errors]) fn(err);",
    "    });",
    "  }",
    "  entry.listeners.add(onEvent);",
    "  entry.errors.add(onErr);",
    "  let active = true;",
    "  return () => {",
    "    if (!active) return;",
    "    active = false;",
    "    entry.listeners.delete(onEvent);",
    "    entry.errors.delete(onErr);",
    "    if (entry.listeners.size === 0) {",
    "      if (dirHandles.get(dirPath) === entry) dirHandles.delete(dirPath);",
    "      try { entry.watcher.close(); } catch {}",
    "    }",
    "  };",
    "};",
    "const errInfo = (err, fallbackCode) => ({",
    "  code: (err && typeof err.code === \"string\" && err.code.length > 0) ? err.code : fallbackCode,",
    "  message: (err && typeof err.message === \"string\" && err.message.length > 0) ? err.message : String(err),",
    "});",
    "const statKey = (targetPath) => {",
    "  try {",
    "    const st = fs.lstatSync(targetPath);",
    '    return String(st.dev) + ":" + String(st.ino);',
    "  } catch {",
    "    return null;",
    "  }",
    "};",
    "const removeSub = (id) => {",
    "  const existing = subs.get(id);",
    "  if (!existing) return;",
    "  subs.delete(id);",
    "  existing.cleanup();",
    "};",
    "const addSub = (msg) => {",
    "  const id = msg.id;",
    "  const targetPath = msg.path;",
    "  const kind = msg.kind;",
    '  if (typeof id !== "number" || !Number.isInteger(id) || typeof targetPath !== "string" || targetPath.length === 0 || (kind !== "file" && kind !== "directory")) {',
    '    write({ type: "error", id, code: "WATCH_INVALID", message: "invalid watch subscription" });',
    "    return;",
    "  }",
    "  removeSub(id);",
    "  let active = true;",
    "  let timer = null;",
    "  let dirty = false;",
    "  const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };",
    "  const scheduleCooldown = () => {",
    "    timer = setTimeout(() => {",
    "      timer = null;",
    "      if (!active) return;",
    "      if (dirty) {",
    "        dirty = false;",
    '        write({ type: "change", id });',
    "        scheduleCooldown();",
    "      }",
    "    }, COALESCE_MS);",
    "  };",
    "  const trigger = () => {",
    "    if (!active) return;",
    "    if (timer === null) {",
    '      write({ type: "change", id });',
    "      scheduleCooldown();",
    "    } else {",
    "      dirty = true;",
    "    }",
    "  };",
    "  const matchesName = (base, name) => name == null || String(name) === \"\" || String(name) === base;",
    '  if (kind === "file") {',
    "    const parent = path.dirname(targetPath);",
    "    const base = path.basename(targetPath);",
    "    let detach;",
    "    try {",
    "      detach = attach(",
    "        parent,",
    "        (_ev, name) => { if (matchesName(base, name)) trigger(); },",
    "        (err) => {",
    "          if (!active) return;",
    "          removeSub(id);",
    '          const info = errInfo(err, "WATCH_ERROR");',
    '          write({ type: "error", id, code: info.code, message: info.message });',
    "        },",
    "      );",
    "    } catch (err) {",
    '      const info = errInfo(err, "WATCH_FAILED");',
    '      write({ type: "error", id, code: info.code, message: info.message });',
    "      return;",
    "    }",
    "    subs.set(id, { cleanup: () => { active = false; clearTimer(); detach(); } });",
    '    write({ type: "ready", id });',
    "    return;",
    "  }",
    "  const parent = path.dirname(targetPath);",
    "  const base = path.basename(targetPath);",
    "  let primary = null;",
    "  let primaryKey = null;",
    "  let secondary = null;",
    "  const detachPrimary = () => {",
    "    if (primary !== null) { const fn = primary; primary = null; primaryKey = null; fn(); }",
    "  };",
    "  const attachPrimary = () => {",
    "    detachPrimary();",
    "    primary = attach(",
    "      targetPath,",
    "      () => { trigger(); },",
    "      (err) => {",
    "        primary = null;",
    "        primaryKey = null;",
    "        if (!active) return;",
    "        if (secondary === null) {",
    "          removeSub(id);",
    '          const info = errInfo(err, "WATCH_ERROR");',
    '          write({ type: "error", id, code: info.code, message: info.message });',
    "        } else {",
    "          trigger();",
    "        }",
    "      },",
    "    );",
    "    primaryKey = statKey(targetPath);",
    "  };",
    "  try {",
    "    attachPrimary();",
    "  } catch (err) {",
    '    const info = errInfo(err, "WATCH_FAILED");',
    '    write({ type: "error", id, code: info.code, message: info.message });',
    "    return;",
    "  }",
    "  if (parent !== targetPath) {",
    "    try {",
    "      secondary = attach(",
    "        parent,",
    "        (_ev, name) => {",
    "          if (!matchesName(base, name)) return;",
    "          trigger();",
    "          const nextKey = statKey(targetPath);",
    "          if (nextKey === null) {",
    "            detachPrimary();",
    "          } else if (primary === null || nextKey !== primaryKey) {",
    "            try { attachPrimary(); } catch {}",
    "          }",
    "        },",
    "        () => { secondary = null; },",
    "      );",
    "    } catch {",
    "      secondary = null;",
    "    }",
    "  }",
    "  subs.set(id, { cleanup: () => { active = false; clearTimer(); detachPrimary(); if (secondary !== null) { const fn = secondary; secondary = null; fn(); } } });",
    '  write({ type: "ready", id });',
    "};",
    "rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    'rl.on("line", (line) => {',
    "  if (!line || shuttingDown) return;",
    "  let msg;",
    "  try { msg = JSON.parse(line); } catch { return; }",
    '  if (!msg || typeof msg !== "object") return;',
    '  if (msg.op === "add") { addSub(msg); return; }',
    '  if (msg.op === "remove") { removeSub(msg.id); return; }',
    '  if (msg.op === "shutdown") { shutdown(0); }',
    "});",
    'process.stdin.on("end", () => shutdown(0));',
    'process.stdin.on("close", () => shutdown(0));',
    'process.stdout.on("error", () => shutdown(0));',
    'process.on("SIGTERM", () => shutdown(0));',
    'process.on("SIGINT", () => shutdown(0));',
    'process.on("SIGHUP", () => shutdown(0));',
    'hb = setInterval(() => write({ type: "hb" }), HEARTBEAT_MS);',
    "hb.unref();",
    'write({ type: "hello", pid: process.pid });',
  ].join("\n");
}

/** Build the command and argv used to launch one distro watch hub. */
export function buildRemoteWatchSpawn(options: {
  readonly wslPath: string;
  readonly distro: string;
  readonly runtime?: WslWatchRuntime | undefined;
  readonly script?: string | undefined;
}): { command: string; args: string[] } {
  const script = options.script ?? remoteWatchScript();
  const isMjsSeam = options.wslPath.endsWith(".mjs");
  const command = isMjsSeam ? process.execPath : options.wslPath;
  const execPrefix = [...(isMjsSeam ? [options.wslPath] : []), "-d", options.distro, "--exec"];
  if (options.runtime !== undefined) {
    return {
      command,
      args: [...execPrefix, ...options.runtime.runtimePrefix, options.runtime.nodeBinary, "-e", script],
    };
  }
  return {
    command,
    args: [
      ...execPrefix,
      "sh",
      "-c",
      'if command -v node >/dev/null 2>&1; then exec node -e "$1"; fi; exit 127',
      "dsh-wsl-watch",
      script,
    ],
  };
}

/** Options for {@link WslRemoteWatchHub}. */
export interface RemoteWatchHubOptions {
  readonly wslPath: string;
  readonly distro: string;
  readonly runtime?: WslWatchRuntime | undefined;
  readonly coalesceMs?: number | undefined;
  readonly heartbeatMs?: number | undefined;
  readonly startTimeoutMs?: number | undefined;
  readonly idleShutdownMs?: number | undefined;
  readonly closeGraceMs?: number | undefined;
  readonly spawn?: ((command: string, args: string[]) => ChildProcess) | undefined;
}

/** One subscription registered on a {@link WslRemoteWatchHub} or {@link WslRemoteWatchPool}. */
export interface RemoteWatchRequest {
  readonly linuxPath: string;
  readonly kind: "file" | "directory";
  readonly onChange: () => void;
  readonly onError: (error: Error) => void;
  /** Aborts and disposes the subscription both while arming and after it is armed. */
  readonly signal: AbortSignal;
}

interface ActiveSub {
  readonly onChange: () => void;
  readonly onError: (error: Error) => void;
}

interface PendingAdd {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

interface HubMessage {
  readonly type?: unknown;
  readonly id?: unknown;
  readonly code?: unknown;
  readonly message?: unknown;
}

function asWatchError(message: string, code?: unknown): Error {
  const error = new Error(message);
  if (typeof code === "string" && code.length > 0) {
    Object.assign(error, { code });
  }
  return error;
}

function toError(value: unknown, fallback: string): Error {
  return value instanceof Error ? value : new Error(typeof value === "string" && value.length > 0 ? value : fallback);
}

/**
 * One multiplexed in-distro Node `fs.watch` child process serving any number
 * of file and directory subscriptions for a single WSL distro.
 */
export class WslRemoteWatchHub {
  private readonly options: RemoteWatchHubOptions;
  private readonly script: string;
  private readonly startTimeoutMs: number;
  private readonly idleShutdownMs: number;
  private readonly closeGraceMs: number;
  private readonly doSpawn: (command: string, args: string[]) => ChildProcess;
  private child: ChildProcess | undefined;
  private startPromise: Promise<void> | undefined;
  private startResolve: (() => void) | undefined;
  private startReject: ((error: Error) => void) | undefined;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private lines: ReturnType<typeof createInterface> | undefined;
  private readonly subs = new Map<number, ActiveSub>();
  private readonly pendingAdds = new Map<number, PendingAdd>();
  private startWaiters = 0;
  private nextId = 1;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private stderrTail = "";
  private childReady = false;
  private closing: Promise<void> | undefined;

  constructor(options: RemoteWatchHubOptions) {
    this.options = options;
    this.script = remoteWatchScript({
      ...(options.coalesceMs === undefined ? {} : { coalesceMs: options.coalesceMs }),
      ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
    });
    this.startTimeoutMs = options.startTimeoutMs ?? 8_000;
    this.idleShutdownMs = options.idleShutdownMs ?? 5_000;
    this.closeGraceMs = options.closeGraceMs ?? 1_500;
    this.doSpawn = options.spawn ?? ((command, args) => spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }));
  }

  private describe(message: string): string {
    const detail = this.stderrTail.trim();
    return detail.length > 0 ? `${message}: ${detail}` : message;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private scheduleIdleShutdown(): void {
    if (this.subs.size > 0 || this.pendingAdds.size > 0 || this.startWaiters > 0) return;
    if (this.child === undefined || this.idleTimer !== undefined) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.subs.size === 0 && this.pendingAdds.size === 0 && this.startWaiters === 0) {
        void this.close();
      }
    }, this.idleShutdownMs);
    this.idleTimer.unref?.();
  }

  private sendLine(payload: Record<string, unknown>): boolean {
    const stdin = this.child?.stdin;
    if (stdin === null || stdin === undefined || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private handleChildGone(error: Error): void {
    if (this.startTimer !== undefined) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    const pendingStartReject = this.startReject;
    this.startPromise = undefined;
    this.startResolve = undefined;
    this.startReject = undefined;
    this.childReady = false;
    this.clearIdleTimer();
    const lines = this.lines;
    this.lines = undefined;
    lines?.close();
    const child = this.child;
    this.child = undefined;
    child?.stdout?.destroy();
    child?.stderr?.destroy();
    child?.stdin?.destroy();

    if (pendingStartReject !== undefined) pendingStartReject(error);
    const adds = [...this.pendingAdds.values()];
    this.pendingAdds.clear();
    for (const add of adds) add.reject(error);

    const active = [...this.subs.values()];
    this.subs.clear();
    for (const sub of active) {
      try {
        sub.onError(error);
      } catch {
        // Isolate subscriber errors while failing over remaining watches.
      }
    }
  }

  private handleMessage(raw: string): void {
    if (raw.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (parsed === null || typeof parsed !== "object") return;
    const msg = parsed as HubMessage;
    const type = msg.type;
    if (type === "hello") {
      if (this.startTimer !== undefined) {
        clearTimeout(this.startTimer);
        this.startTimer = undefined;
      }
      this.childReady = true;
      const resolve = this.startResolve;
      this.startResolve = undefined;
      this.startReject = undefined;
      resolve?.();
      return;
    }
    if (type === "hb") return;
    const id = typeof msg.id === "number" ? msg.id : undefined;
    if (id === undefined) return;
    if (type === "ready") {
      const pending = this.pendingAdds.get(id);
      if (pending !== undefined) {
        this.pendingAdds.delete(id);
        pending.resolve();
      }
      return;
    }
    if (type === "change") {
      const sub = this.subs.get(id);
      sub?.onChange();
      return;
    }
    if (type === "error") {
      const message = typeof msg.message === "string" && msg.message.length > 0 ? msg.message : "remote watch error";
      const err = asWatchError(message, msg.code);
      const pending = this.pendingAdds.get(id);
      if (pending !== undefined) {
        this.pendingAdds.delete(id);
        pending.reject(err);
        this.scheduleIdleShutdown();
        return;
      }
      const sub = this.subs.get(id);
      if (sub !== undefined) {
        this.subs.delete(id);
        sub.onError(err);
        this.scheduleIdleShutdown();
      }
    }
  }

  private ensureStarted(): Promise<void> {
    if (this.childReady && this.child !== undefined) return Promise.resolve();
    if (this.startPromise !== undefined) return this.startPromise;
    this.stderrTail = "";
    const { command, args } = buildRemoteWatchSpawn({
      wslPath: this.options.wslPath,
      distro: this.options.distro,
      runtime: this.options.runtime,
      script: this.script,
    });
    const child = this.doSpawn(command, args);
    if (child.stdin === null || child.stdout === null || child.stderr === null) {
      child.kill();
      return Promise.reject(new Error("remote watch hub spawn did not provide piped stdio"));
    }
    this.child = child;
    this.childReady = false;
    const startPromise = new Promise<void>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
    });
    // Attach a no-op rejection handler so an abort race does not trigger an unhandledRejection.
    void startPromise.catch(() => {});
    this.startPromise = startPromise;

    this.startTimer = setTimeout(() => {
      this.startTimer = undefined;
      const err = new Error(this.describe(`remote watch hub for "${this.options.distro}" did not report hello within ${this.startTimeoutMs} ms`));
      const target = this.child;
      this.handleChildGone(err);
      target?.kill();
    }, this.startTimeoutMs);
    this.startTimer.unref?.();

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4096);
    });
    child.stdin.on("error", () => {});

    const lines = createInterface({ input: child.stdout });
    this.lines = lines;
    lines.on("line", (line) => {
      this.handleMessage(line);
    });
    child.once("error", (error) => {
      if (this.child !== child) return;
      this.handleChildGone(asWatchError(this.describe(`remote watch hub failed to start for "${this.options.distro}": ${error.message}`), (error as { code?: unknown }).code));
    });
    child.once("exit", (code, signalName) => {
      if (this.child !== child) return;
      const err = asWatchError(
        this.describe(`remote watch hub exited for "${this.options.distro}" (code=${String(code)} signal=${signalName ?? "none"})`),
        code === 127 ? "ENOENT" : undefined,
      );
      this.handleChildGone(err);
    });
    return startPromise;
  }

  private awaitStartWithAbort(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(toError(signal.reason, "watch aborted"));
    const started = this.ensureStarted();
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        reject(toError(signal.reason, "watch aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      started.then(
        () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(toError(error, "remote watch hub failed to start"));
        },
      );
    });
  }

  /** Arm one file or directory watch on this distro's shared hub process. */
  async watch(request: RemoteWatchRequest): Promise<() => Promise<void>> {
    if (request.signal.aborted) {
      throw toError(request.signal.reason, "watch aborted");
    }
    if (this.closing !== undefined) {
      await this.closing;
    }
    this.clearIdleTimer();
    this.startWaiters += 1;
    try {
      await this.awaitStartWithAbort(request.signal);
    } catch (error) {
      this.startWaiters -= 1;
      if (this.subs.size === 0 && this.pendingAdds.size === 0 && this.startWaiters === 0 && this.child !== undefined) {
        await this.close();
      }
      throw error;
    }
    this.startWaiters -= 1;
    if (request.signal.aborted) {
      if (this.subs.size === 0 && this.pendingAdds.size === 0 && this.startWaiters === 0 && this.child !== undefined) {
        await this.close();
      }
      throw toError(request.signal.reason, "watch aborted");
    }

    const id = this.nextId;
    this.nextId += 1;
    let disposed = false;
    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      request.signal.removeEventListener("abort", onAbort);
      const hadPending = this.pendingAdds.delete(id);
      const hadSub = this.subs.delete(id);
      if (hadPending || hadSub) {
        this.sendLine({ op: "remove", id });
      }
      this.scheduleIdleShutdown();
    };

    const onAbort = (): void => {
      const pending = this.pendingAdds.get(id);
      void dispose();
      pending?.reject(toError(request.signal.reason, "watch aborted"));
    };

    const addPromise = new Promise<void>((resolve, reject) => {
      this.pendingAdds.set(id, { resolve, reject });
    });
    this.subs.set(id, {
      onChange: () => {
        if (!disposed) request.onChange();
      },
      onError: (error) => {
        if (!disposed) {
          disposed = true;
          request.signal.removeEventListener("abort", onAbort);
          request.onError(error);
        }
      },
    });
    request.signal.addEventListener("abort", onAbort, { once: true });
    if (!this.sendLine({ op: "add", id, path: request.linuxPath, kind: request.kind })) {
      this.pendingAdds.delete(id);
      this.subs.delete(id);
      request.signal.removeEventListener("abort", onAbort);
      this.scheduleIdleShutdown();
      throw new Error(`remote watch hub stdin closed for "${this.options.distro}"`);
    }

    try {
      await addPromise;
    } catch (error) {
      request.signal.removeEventListener("abort", onAbort);
      disposed = true;
      this.subs.delete(id);
      this.scheduleIdleShutdown();
      throw error;
    }
    if (request.signal.aborted) {
      await dispose();
      throw toError(request.signal.reason, "watch aborted");
    }
    return dispose;
  }

  /** Stop the hub process gracefully, escalating to `kill()` after `closeGraceMs`. */
  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.clearIdleTimer();
    if (this.startTimer !== undefined) {
      clearTimeout(this.startTimer);
      this.startTimer = undefined;
    }
    const child = this.child;
    if (child === undefined) {
      this.handleChildGone(new Error(`remote watch hub closed for "${this.options.distro}"`));
      return Promise.resolve();
    }
    const done = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        this.handleChildGone(new Error(`remote watch hub closed for "${this.options.distro}"`));
        resolve();
        return;
      }
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener("exit", finish);
        child.removeListener("error", finish);
        this.handleChildGone(new Error(`remote watch hub closed for "${this.options.distro}"`));
        resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* Best effort teardown. */ }
        finish();
      }, this.closeGraceMs);
      timer.unref?.();
      child.once("exit", finish);
      child.once("error", finish);
      this.sendLine({ op: "shutdown" });
      try { child.stdin?.end(); } catch { /* Already closed. */ }
    });
    this.closing = done;
    void done.finally(() => {
      if (this.closing === done) this.closing = undefined;
    });
    return done;
  }
}

/** Shared defaults for {@link WslRemoteWatchPool}. */
export interface RemoteWatchPoolDefaults {
  readonly coalesceMs?: number | undefined;
  readonly heartbeatMs?: number | undefined;
  readonly startTimeoutMs?: number | undefined;
  readonly idleShutdownMs?: number | undefined;
  readonly closeGraceMs?: number | undefined;
  readonly spawn?: ((command: string, args: string[]) => ChildProcess) | undefined;
}

/** Pool owning at most one {@link WslRemoteWatchHub} per `(wslPath, distro)`. */
export class WslRemoteWatchPool {
  private readonly defaults: RemoteWatchPoolDefaults;
  private readonly hubs = new Map<string, WslRemoteWatchHub>();

  constructor(defaults: RemoteWatchPoolDefaults = {}) {
    this.defaults = defaults;
  }

  /** Watch one remote path on the hub serving `(wslPath, distro)`. */
  watch(request: RemoteWatchRequest & {
    readonly wslPath: string;
    readonly distro: string;
    readonly runtime?: WslWatchRuntime | undefined;
  }): Promise<() => Promise<void>> {
    const key = runtimeCacheKey(request.wslPath, request.distro);
    let hub = this.hubs.get(key);
    if (hub === undefined) {
      hub = new WslRemoteWatchHub({
        wslPath: request.wslPath,
        distro: request.distro,
        runtime: request.runtime,
        coalesceMs: this.defaults.coalesceMs,
        heartbeatMs: this.defaults.heartbeatMs,
        startTimeoutMs: this.defaults.startTimeoutMs,
        idleShutdownMs: this.defaults.idleShutdownMs,
        closeGraceMs: this.defaults.closeGraceMs,
        spawn: this.defaults.spawn,
      });
      this.hubs.set(key, hub);
    }
    return hub.watch(request);
  }

  /** Close every active hub and clear the pool. */
  async dispose(): Promise<void> {
    const active = [...this.hubs.values()];
    this.hubs.clear();
    await Promise.all(active.map((hub) => hub.close()));
  }
}

/** Idle backoff schedule used by the single-RPC polling fallback. */
export const REMOTE_WATCH_POLL_STEPS_MS = [1_000, 2_000, 4_000, 5_000] as const;
/** Error backoff schedule used by the single-RPC polling fallback. */
export const REMOTE_WATCH_ERROR_STEPS_MS = [2_000, 4_000, 8_000, 15_000] as const;

/**
 * Non-overlapping single-RPC polling fallback with idle and error backoff.
 * Registers exactly one `{ once: true }` abort listener on `signal` and
 * removes it on disposal.
 */
export function startAdaptiveRemotePoll(options: {
  readonly probe: (signal: AbortSignal) => Promise<string>;
  readonly initial: string;
  readonly onChange: () => void;
  readonly onError: (error: unknown) => void;
  readonly signal: AbortSignal;
  readonly pollStepsMs?: readonly number[] | undefined;
  readonly errorStepsMs?: readonly number[] | undefined;
  readonly pollTimeoutMs?: number | undefined;
}): () => Promise<void> {
  const pollSteps = options.pollStepsMs !== undefined && options.pollStepsMs.length > 0
    ? options.pollStepsMs
    : REMOTE_WATCH_POLL_STEPS_MS;
  const errorSteps = options.errorStepsMs !== undefined && options.errorStepsMs.length > 0
    ? options.errorStepsMs
    : REMOTE_WATCH_ERROR_STEPS_MS;
  const pollTimeoutMs = options.pollTimeoutMs ?? 10_000;

  let last = options.initial;
  let idleIndex = 0;
  let errorIndex = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;

  const schedule = (delayMs: number): void => {
    if (disposed) return;
    timer = setTimeout(tick, delayMs);
    timer.unref?.();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    options.signal.removeEventListener("abort", dispose);
    inFlight?.abort(new Error("remote watch disposed"));
  };

  const tick = (): void => {
    if (disposed) return;
    timer = undefined;
    const poll = new AbortController();
    inFlight = poll;
    const deadline = setTimeout(() => poll.abort(new Error("remote watch poll timed out")), pollTimeoutMs);
    deadline.unref?.();
    void options.probe(poll.signal).then(
      (current) => {
        if (disposed) return;
        errorIndex = 0;
        if (current !== last) {
          last = current;
          idleIndex = 0;
          options.onChange();
        } else {
          idleIndex = Math.min(idleIndex + 1, pollSteps.length - 1);
        }
        const delay = pollSteps[idleIndex] ?? REMOTE_WATCH_POLL_STEPS_MS[0];
        schedule(delay);
      },
      (error: unknown) => {
        if (disposed) return;
        options.onError(error);
        const delay = errorSteps[errorIndex] ?? REMOTE_WATCH_ERROR_STEPS_MS[0];
        errorIndex = Math.min(errorIndex + 1, errorSteps.length - 1);
        schedule(delay);
      },
    ).finally(() => {
      clearTimeout(deadline);
      if (inFlight === poll) inFlight = undefined;
    });
  };

  options.signal.addEventListener("abort", dispose, { once: true });
  if (options.signal.aborted) {
    dispose();
  } else {
    const initialDelay = pollSteps[0] ?? REMOTE_WATCH_POLL_STEPS_MS[0];
    schedule(initialDelay);
  }
  return async () => {
    dispose();
  };
}
