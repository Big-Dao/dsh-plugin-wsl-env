/**
 * Peer-free Host-side multiplexing bridge for `WSL_PTC_LAUNCHER_SOURCE` plus
 * the ref-counted active marker read by `run-code-guard`, `wsl-doctor-tool`,
 * and `cwd-prompt`.
 *
 * This is a TypeScript source built to `lib/ptc-wsl-bridge.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/ptc-wsl-bridge
 */
import { spawn } from "node:child_process";
import { Duplex, PassThrough } from "node:stream";
import { pinnedWindowsEnv } from "./agent.js";
import { unwrapCordisTarget } from "./facade-method-stack.js";
import { wslCommand } from "./environment-installer-primitives.js";
import { createPtcFrameDecoder, encodePtcFrame, FRAME_CONTROL, FRAME_CONTROL_EOF, FRAME_EXIT, FRAME_HOST_CONTROL, FRAME_HOST_CONTROL_END, FRAME_HOST_TERMINATE, FRAME_SPAWN_ERROR, FRAME_STDERR, FRAME_STDOUT, MAX_PTC_FRAME_BYTES, PTC_BRIDGE_MAGIC, PTC_WRITE_CHUNK_BYTES, } from "./ptc-wsl-launcher.js";
const MAGIC_BYTES = Buffer.from(PTC_BRIDGE_MAGIC, "utf8");
const STDERR_TAIL_LIMIT = 4096;
const WATCHDOG_MARGIN_MS = 1500;
function makeSpawnError(payload) {
    let parsed = {};
    try {
        const raw = JSON.parse(payload.toString("utf8"));
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw))
            parsed = raw;
    }
    catch {
        const text = payload.toString("utf8").trim();
        return new Error(text.length > 0 ? text : "ptc-wsl-bridge: child failed to spawn");
    }
    const message = typeof parsed.message === "string" && parsed.message.length > 0
        ? parsed.message
        : "ptc-wsl-bridge: child failed to spawn";
    const err = new Error(message);
    if (typeof parsed.code === "string")
        err.code = parsed.code;
    if (typeof parsed.errno === "number")
        err.errno = parsed.errno;
    if (typeof parsed.syscall === "string")
        err.syscall = parsed.syscall;
    if (typeof parsed.path === "string")
        err.path = parsed.path;
    return err;
}
function parseExitOutcome(payload) {
    try {
        const raw = JSON.parse(payload.toString("utf8"));
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            const record = raw;
            return {
                exitCode: typeof record.code === "number" ? record.code : null,
                signal: typeof record.signal === "string" ? record.signal : null,
            };
        }
    }
    catch {
        // Fall through to null exit status.
    }
    return { exitCode: null, signal: null };
}
function writeRaw(stream, bytes) {
    if (stream === null)
        return false;
    const writable = stream;
    if (writable.destroyed || writable.writableEnded)
        return false;
    try {
        stream.write(bytes);
        return true;
    }
    catch {
        return false;
    }
}
function endRaw(stream) {
    if (stream === null)
        return;
    const writable = stream;
    if (writable.destroyed || writable.writableEnded)
        return;
    try {
        stream.end();
    }
    catch {
        // Already closed.
    }
}
/**
 * Spawn `WSL_PTC_LAUNCHER_SOURCE` inside WSL and expose the multiplexed
 * `stdout`, `stderr`, `control` (fd 7), and lifecycle handle expected by
 * upstream `NodePtcRuntime`.
 *
 * @param options - distro target, launcher path, child argv, and optional seams.
 * @returns live subprocess handle.
 */
export function spawnWslPtcBridgeProcess(options) {
    const graceMs = options.graceMs !== undefined && Number.isFinite(options.graceMs) && options.graceMs > 0
        ? Math.floor(options.graceMs)
        : 3000;
    const maxFrameBytes = options.maxFrameBytes ?? MAX_PTC_FRAME_BYTES;
    const [cmd, ...prefix] = wslCommand(options.wslPath);
    if (cmd === undefined) {
        throw new Error("ptc-wsl-bridge: missing wsl executable");
    }
    const args = [
        ...prefix,
        ...(options.distro.length > 0 ? ["-d", options.distro] : []),
        "--cd",
        options.linuxCwd,
        "--exec",
        options.linuxNodePath,
        options.stagedLauncherPath,
        "--grace-ms",
        String(graceMs),
        "--",
        ...options.childArgv,
    ];
    const env = {
        ...pinnedWindowsEnv(process.env),
        WSL_UTF8: "1",
        WSLENV: "",
    };
    const spawnFn = options.spawnProcess
        ?? ((command, argv, spawnOpts) => spawn(command, [...argv], spawnOpts));
    const proc = spawnFn(cmd, args, {
        ...(options.hostCwd === undefined ? {} : { cwd: options.hostCwd }),
        windowsHide: true,
        env,
        stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let controlEndedRead = false;
    let terminated = false;
    let procClosed = false;
    let settled = false;
    let magicBuffer = Buffer.alloc(0);
    let magicVerified = false;
    let stderrTail = "";
    let watchdog;
    let resolveDone = () => { };
    let rejectDone = () => { };
    const done = new Promise((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
    });
    let resolveExit = () => { };
    const exitPromise = new Promise((resolve) => {
        resolveExit = resolve;
    });
    const clearWatchdog = () => {
        if (watchdog !== undefined) {
            clearTimeout(watchdog);
            watchdog = undefined;
        }
    };
    const endOutputs = () => {
        if (!stdout.writableEnded && !stdout.destroyed)
            stdout.end();
        if (!stderr.writableEnded && !stderr.destroyed)
            stderr.end();
    };
    const pushControlEof = () => {
        if (controlEndedRead || control.destroyed)
            return;
        controlEndedRead = true;
        control.push(null);
    };
    const settleSuccess = (outcome) => {
        if (settled)
            return;
        settled = true;
        clearWatchdog();
        endOutputs();
        pushControlEof();
        resolveDone(outcome);
    };
    const settleFailure = (error) => {
        if (settled)
            return;
        settled = true;
        clearWatchdog();
        endOutputs();
        pushControlEof();
        if (!control.destroyed)
            control.destroy();
        rejectDone(error);
    };
    const control = new Duplex({
        read() {
            // Push-driven by incoming FRAME_CONTROL packets.
        },
        write(chunk, _encoding, callback) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
            if (procClosed) {
                callback(new Error("ptc-wsl-bridge: control channel is closed"));
                return;
            }
            const stdin = proc.stdin;
            if (stdin === null) {
                callback(new Error("ptc-wsl-bridge: launcher stdin is unavailable"));
                return;
            }
            try {
                for (let offset = 0; offset < buf.length; offset += PTC_WRITE_CHUNK_BYTES) {
                    const slice = buf.subarray(offset, Math.min(offset + PTC_WRITE_CHUNK_BYTES, buf.length));
                    if (!writeRaw(stdin, encodePtcFrame(FRAME_HOST_CONTROL, slice, maxFrameBytes))) {
                        callback(new Error("ptc-wsl-bridge: launcher stdin is closed"));
                        return;
                    }
                }
                callback();
            }
            catch (error) {
                callback(error instanceof Error ? error : new Error(String(error)));
            }
        },
        final(callback) {
            if (!procClosed) {
                writeRaw(proc.stdin, encodePtcFrame(FRAME_HOST_CONTROL_END));
            }
            callback();
        },
        destroy(error, callback) {
            if (!procClosed) {
                writeRaw(proc.stdin, encodePtcFrame(FRAME_HOST_CONTROL_END));
            }
            callback(error);
        },
    });
    const decoder = createPtcFrameDecoder({
        maxFrameBytes,
        onFrame(type, payload) {
            if (type === FRAME_STDOUT) {
                if (!stdout.writableEnded && !stdout.destroyed)
                    stdout.write(payload);
            }
            else if (type === FRAME_STDERR) {
                if (!stderr.writableEnded && !stderr.destroyed)
                    stderr.write(payload);
            }
            else if (type === FRAME_CONTROL) {
                if (!controlEndedRead && !control.destroyed)
                    control.push(payload);
            }
            else if (type === FRAME_CONTROL_EOF) {
                pushControlEof();
            }
            else if (type === FRAME_SPAWN_ERROR) {
                settleFailure(makeSpawnError(payload));
            }
            else if (type === FRAME_EXIT) {
                settleSuccess(parseExitOutcome(payload));
            }
            else {
                settleFailure(new Error(`ptc-wsl-bridge: unknown frame type 0x${type.toString(16)}`));
            }
        },
        onError(error) {
            settleFailure(error);
        },
    });
    const onStdoutData = (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        if (magicVerified) {
            decoder.push(buf);
            return;
        }
        magicBuffer = magicBuffer.length === 0 ? buf : Buffer.concat([magicBuffer, buf]);
        if (magicBuffer.length < MAGIC_BYTES.length)
            return;
        const header = magicBuffer.subarray(0, MAGIC_BYTES.length);
        if (!header.equals(MAGIC_BYTES)) {
            const preview = JSON.stringify(header.toString("utf8"));
            settleFailure(new Error(`ptc-wsl-bridge: unexpected launcher banner ${preview} (expected ${JSON.stringify(PTC_BRIDGE_MAGIC)})`));
            return;
        }
        magicVerified = true;
        const rest = magicBuffer.subarray(MAGIC_BYTES.length);
        magicBuffer = Buffer.alloc(0);
        if (rest.length > 0)
            decoder.push(rest);
    };
    proc.stdin?.on("error", () => {
        // Ignore EPIPE when launcher exits while writes are draining.
    });
    proc.stderr?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
        stderrTail = (stderrTail + buf.toString("utf8")).slice(-STDERR_TAIL_LIMIT);
        if (!stderr.writableEnded && !stderr.destroyed)
            stderr.write(buf);
    });
    proc.stdout?.on("data", onStdoutData);
    proc.stdout?.on("end", () => {
        if (magicVerified)
            decoder.end();
    });
    proc.on("error", (error) => {
        procClosed = true;
        clearWatchdog();
        settleFailure(error instanceof Error ? error : new Error(String(error)));
        resolveExit(true);
    });
    proc.once("close", (code, signal) => {
        procClosed = true;
        clearWatchdog();
        if (!settled) {
            const tail = stderrTail.trim();
            const suffix = tail.length > 0 ? `: ${tail}` : "";
            const message = !magicVerified
                ? `ptc-wsl-bridge: launcher exited before sending protocol banner (code ${String(code ?? null)}, signal ${String(signal ?? null)})${suffix}`
                : `ptc-wsl-bridge: launcher exited unexpectedly without exit frame (code ${String(code ?? null)}, signal ${String(signal ?? null)})${suffix}`;
            settleFailure(new Error(message));
        }
        resolveExit(true);
    });
    const terminate = () => {
        if (terminated || procClosed)
            return;
        terminated = true;
        writeRaw(proc.stdin, encodePtcFrame(FRAME_HOST_TERMINATE));
        endRaw(proc.stdin);
        watchdog = setTimeout(() => {
            if (!procClosed) {
                try {
                    proc.kill("SIGKILL");
                }
                catch {
                    // Process may have already exited.
                }
            }
        }, graceMs + WATCHDOG_MARGIN_MS);
        if (typeof watchdog.unref === "function")
            watchdog.unref();
    };
    return {
        stdout,
        stderr,
        control,
        done,
        terminate,
        waitForExit: () => (procClosed ? Promise.resolve(true) : exitPromise),
    };
}
/** Shared global symbol tracking active `ptc-runtime-wsl` registrations. */
export const WSL_PTC_ACTIVE_SYMBOL = Symbol.for("dsh-plugin-wsl-env/wslPtcRuntime");
/** Cordis exposes the composition root on contexts under this global symbol (`Context.root`). */
const CORDIS_ROOT_SYMBOL = Symbol.for("cordis.root");
function markerCarrier(ctx) {
    if (typeof ctx !== "object" || ctx === null)
        return undefined;
    let candidate;
    // A real Cordis Context proxy throws `cannot get property "root" without
    // inject` on a string read of `.root`; the root context lives under the
    // `cordis.root` symbol, and symbol reads are exempt from that check. Plain
    // test doubles keep exposing `.root` as an ordinary property, so that read
    // stays as a guarded fallback.
    try {
        candidate = ctx[CORDIS_ROOT_SYMBOL];
    }
    catch {
        candidate = undefined;
    }
    if (typeof candidate !== "object" || candidate === null) {
        try {
            candidate = ctx.root ?? ctx;
        }
        catch {
            candidate = ctx;
        }
    }
    if (typeof candidate !== "object" || candidate === null)
        return undefined;
    return unwrapCordisTarget(candidate);
}
/**
 * Increment the ref-counted active marker on the composition root so HMR
 * reloads never drop the active state while a replacement row is alive.
 *
 * @param ctx - plugin context or root object.
 * @returns idempotent disposer releasing this registration.
 */
export function markWslPtcRuntimeActive(ctx) {
    const carrier = markerCarrier(ctx);
    if (carrier === undefined)
        return () => { };
    const current = typeof carrier[WSL_PTC_ACTIVE_SYMBOL] === "number" ? carrier[WSL_PTC_ACTIVE_SYMBOL] : 0;
    carrier[WSL_PTC_ACTIVE_SYMBOL] = current + 1;
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        const prev = typeof carrier[WSL_PTC_ACTIVE_SYMBOL] === "number" ? carrier[WSL_PTC_ACTIVE_SYMBOL] : 0;
        if (prev <= 1) {
            try {
                delete carrier[WSL_PTC_ACTIVE_SYMBOL];
            }
            catch {
                carrier[WSL_PTC_ACTIVE_SYMBOL] = 0;
            }
        }
        else {
            carrier[WSL_PTC_ACTIVE_SYMBOL] = prev - 1;
        }
    };
}
/**
 * Check whether at least one `ptc-runtime-wsl` provider is active in this
 * composition root.
 *
 * @param ctx - plugin context or root object.
 * @returns true when WSL PTC execution is active and allowed.
 */
export function isWslPtcRuntimeActive(ctx) {
    const carrier = markerCarrier(ctx);
    if (carrier === undefined)
        return false;
    const count = carrier[WSL_PTC_ACTIVE_SYMBOL];
    return typeof count === "number" && count > 0;
}
