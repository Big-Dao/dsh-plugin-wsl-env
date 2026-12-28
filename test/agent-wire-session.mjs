/**
 * Shared stdio protocol driver for resident agent tests (`wsl-agent.sh` and
 * `dsh-wsl-agent`). Reuses the production codecs from `lib/agent-protocol.js`.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  encodeExecFrame,
  encodeFsbFrame,
  encodeFsFrame,
  encodeKill,
  encodeSetEnv,
  parseAgentLine,
} from "../lib/agent-protocol.js";
import { shutdownChild, swallowStdinErrors } from "./child-lifecycle.mjs";

/** @typedef {import("../lib/agent-protocol.js").HelloMessage} HelloMessage */
/** @typedef {{ exitCode: number, stdout: Buffer, stderr: Buffer, truncated: { stdout: boolean, stderr: boolean }, reason?: string }} AgentResult */
/** @typedef {{ resolve: (r: AgentResult) => void, reject: (e: Error) => void, ack: () => void }} PendingEntry */

/** Minimal stdio driver for one resident agent process. */
export class AgentWireSession {
  /**
   * @param {string} command - executable path.
   * @param {string[]} args - command arguments.
   * @param {Record<string, string>} [env] - extra environment entries.
   * @param {{ requestTimeoutMs?: number, helloTimeoutMs?: number }} [options] - timeout overrides.
   */
  constructor(command, args, env = {}, options = {}) {
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    const helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
    swallowStdinErrors(this.child);
    /** @type {Buffer[]} */
    this.stderrChunks = [];
    this.child.stderr.on("data", (chunk) => this.stderrChunks.push(chunk));
    this.nextId = 0;
    /** @type {Map<string, PendingEntry>} */
    this.pending = new Map();
    /** Abandoned requests kept until their late response lands. @type {Map<string, PendingEntry>} */
    this.late = new Map();
    /** @type {Array<() => void>} */
    this.pongWaiters = [];
    /** Reasons of request-less `ERR||protocol` lines observed. @type {string[]} */
    this.protocolErrors = [];
    /** @type {Array<(reason: string) => void>} */
    this.protocolErrorWaiters = [];
    this.lines = createInterface({ input: this.child.stdout });
    /** @type {Promise<HelloMessage>} */
    this.hello = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`agent did not emit HELLO within ${helloTimeoutMs}ms: ${Buffer.concat(this.stderrChunks).toString("utf8")}`));
      }, helloTimeoutMs);
      timer.unref();
      this.lines.on("line", (line) => {
        if (line.startsWith("FSERR|")) {
          const [, id = "", reason = "", msgB64 = ""] = line.split("|");
          const entry = this.pending.get(id) ?? this.late.get(id);
          if (entry === undefined) return;
          this.pending.delete(id);
          this.late.delete(id);
          entry.resolve({
            exitCode: 1,
            stdout: Buffer.alloc(0),
            stderr: Buffer.from(Buffer.from(msgB64, "base64").toString("utf8")),
            truncated: { stdout: false, stderr: false },
            reason,
          });
          return;
        }
        const msg = parseAgentLine(line);
        if (msg === undefined) return;
        if (msg.type === "hello") {
          clearTimeout(timer);
          resolve(msg);
        } else if (msg.type === "pong") {
          this.pongWaiters.shift()?.();
        } else if (msg.type === "ack") {
          (this.pending.get(msg.id) ?? this.late.get(msg.id))?.ack();
        } else if (msg.type === "result") {
          const entry = this.pending.get(msg.id) ?? this.late.get(msg.id);
          if (entry === undefined) return;
          this.pending.delete(msg.id);
          this.late.delete(msg.id);
          entry.resolve({
            exitCode: msg.exitCode,
            stdout: msg.stdout,
            stderr: msg.stderr,
            truncated: msg.truncated,
          });
        } else if (msg.type === "agentError") {
          if (msg.id === "") {
            this.protocolErrors.push(msg.reason);
            const waiters = this.protocolErrorWaiters;
            this.protocolErrorWaiters = [];
            for (const waiter of waiters) waiter(msg.reason);
            return;
          }
          const entry = this.pending.get(msg.id) ?? this.late.get(msg.id);
          if (entry === undefined) return;
          this.pending.delete(msg.id);
          this.late.delete(msg.id);
          entry.reject(new Error(`${msg.reason}: ${msg.message}`));
        }
      });
      this.child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`agent exited (${code}) before HELLO`));
        for (const entry of this.pending.values()) entry.reject(new Error(`agent exited (${code})`));
        this.pending.clear();
      });
    });
  }

  /**
   * Register a pending request BEFORE writing its lines to avoid reply races.
   * @param {string[]} lines - complete frame lines without trailing newline.
   * @param {string} id - request id.
   * @param {number} [timeoutMs] - request timeout in milliseconds.
   * @returns {{ result: Promise<AgentResult>, acked: Promise<void> }} result and ack promises.
   */
  start(lines, id, timeoutMs = this.requestTimeoutMs) {
    let ack = () => {};
    const acked = new Promise((resolve) => {
      ack = () => resolve(undefined);
    });
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${id} timed out`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (res) => { clearTimeout(timer); resolve(res); },
        reject: (err) => { clearTimeout(timer); reject(err); },
        ack: () => ack(),
      });
    });
    this.child.stdin.write(`${lines.join("\n")}\n`);
    return { result, acked };
  }

  /**
   * Send a frame and await its result.
   * @param {string[]} lines - complete frame lines without trailing newline.
   * @param {string} id - request id.
   * @param {number} [timeoutMs] - request timeout in milliseconds.
   * @returns {Promise<AgentResult>}
   */
  sendRequest(lines, id, timeoutMs) {
    return this.start(lines, id, timeoutMs).result;
  }

  /**
   * Send an EXEC frame and return its id, result promise, and ack promise.
   * @param {string} cwd - working directory.
   * @param {string[]} argv - command argv.
   * @param {{ timeoutMs?: number, maxOutputBytes?: number, stdin?: Uint8Array }} [opts] - frame options.
   * @returns {{ id: string, result: Promise<AgentResult>, acked: Promise<void> }}
   */
  startExec(cwd, argv, opts = {}) {
    const id = `r${++this.nextId}`;
    const frame = encodeExecFrame({
      id,
      cwd,
      argv,
      timeoutMs: opts.timeoutMs ?? 0,
      maxOutputBytes: opts.maxOutputBytes ?? 0,
      ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
    });
    const { result, acked } = this.start(frame, id);
    return { id, result, acked };
  }

  /**
   * @param {string} cwd - working directory.
   * @param {string[]} argv - command argv.
   * @param {number} [timeoutMs] - exec timeout.
   * @param {Uint8Array} [stdin] - optional stdin bytes.
   * @returns {Promise<AgentResult>}
   */
  exec(cwd, argv, timeoutMs = 0, stdin) {
    return this.startExec(cwd, argv, { timeoutMs, ...(stdin === undefined ? {} : { stdin }) }).result;
  }

  /**
   * @param {string} op - FS op name.
   * @param {Array<string | Uint8Array>} args - FS op arguments.
   * @returns {Promise<AgentResult>}
   */
  fs(op, args) {
    const id = `r${++this.nextId}`;
    return this.sendRequest(encodeFsFrame({ id, op, args }), id);
  }

  /**
   * @param {Array<{ op: string, args: string[] }>} ops - batch ops.
   * @returns {Promise<AgentResult>}
   */
  fsb(ops) {
    const id = `r${++this.nextId}`;
    return this.sendRequest(encodeFsbFrame({ id, ops }), id);
  }

  /** @param {string} key @param {string} value */
  setEnv(key, value) {
    this.child.stdin.write(`${encodeSetEnv(key, value)}\n`);
  }

  /** @param {string} id */
  kill(id) {
    this.child.stdin.write(`${encodeKill(id)}\n`);
  }

  /**
   * Stop waiting on a request's result as the caller while still tracking it
   * until the agent finishes with the frame.
   * @param {string} id - request id to abandon.
   */
  abandon(id) {
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    this.late.set(id, entry);
  }

  /** @param {string} line - raw protocol line without trailing newline. */
  sendRaw(line) {
    this.child.stdin.write(`${line}\n`);
  }

  /**
   * Wait until one unsolicited `ERR||protocol|...` frame is observed or timeout passes.
   * @param {string} line - frame line to send.
   * @param {number} [timeoutMs] - wait limit.
   * @returns {Promise<string | undefined>} error reason when emitted.
   */
  sendProtocolExpectError(line, timeoutMs = 1_000) {
    return new Promise((resolve) => {
      /** @param {string} reason */
      const waiter = (reason) => {
        clearTimeout(timer);
        resolve(reason);
      };
      const timer = setTimeout(() => {
        const index = this.protocolErrorWaiters.indexOf(waiter);
        if (index !== -1) this.protocolErrorWaiters.splice(index, 1);
        resolve(undefined);
      }, timeoutMs);
      timer.unref();
      this.protocolErrorWaiters.push(waiter);
      this.child.stdin.write(`${line}\n`);
    });
  }

  /**
   * @param {number} [timeoutMs] - wait limit.
   * @returns {Promise<void>}
   */
  ping(timeoutMs = 3_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("PING timed out")), timeoutMs);
      timer.unref();
      this.pongWaiters.push(() => { clearTimeout(timer); resolve(); });
      this.child.stdin.write("PING\n");
    });
  }

  /** @returns {Promise<void>} */
  async close() {
    await shutdownChild(this.child, "SHUTDOWN\n", { end: true });
    this.lines.close();
  }
}
