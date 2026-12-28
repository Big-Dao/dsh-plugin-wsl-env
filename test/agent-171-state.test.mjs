/**
 * Regression tests for #171 item 3: WslAgent strict ready write gate, handshake
 * state machine, exit/close stream drain, close-vs-rebuild generation guard,
 * and empty RES exit-code handling end to end.
 *
 *   node --test test/agent-171-state.test.mjs
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { AGENT_NAME, PROTOCOL_VERSION, encodeB64 } from "../lib/agent-protocol.js";
import { AgentRequestStateUnknownError, AgentUnavailableError, CwdError } from "../lib/agent-errors.js";
import { WslAgent } from "../lib/agent.js";

const TEST_DIGEST = "6f".repeat(32);

/** @param {{ distro: string, scriptPath: string, idleMs: number, expectedDigest: string, serialRequests: boolean, spawnTransport: () => import("node:child_process").ChildProcess, dispatchTimeoutMs?: number, revivalBackoffMs?: number }} config - the config. */
const makeAgent = (config) => new WslAgent(config);

/** Two event-loop turns. */
const flush = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/**
 * A scripted transport child with real PassThrough stdio.
 */
class FakeChild extends EventEmitter {
  /**
   * @param {object} [options] - behaviour knobs.
   * @param {boolean} [options.hello] - write HELLO on a microtask.
   * @param {string} [options.digest] - HELLO digest.
   * @param {number} [options.version] - HELLO version.
   * @param {number} [options.pid] - HELLO pid.
   * @param {string} [options.caps] - HELLO capability list.
   * @param {boolean} [options.reply] - answer EXEC and FS frames.
   * @param {boolean} [options.killExit] - emit exit from kill().
   */
  constructor({ hello = true, digest = TEST_DIGEST, version = PROTOCOL_VERSION, pid = undefined, caps = "", reply = true, killExit = true } = {}) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    /** @type {string[]} */
    this.frames = [];
    this.killed = false;
    this.exited = false;
    this.reply = reply;
    this.killExit = killExit;
    /** @type {(line: string) => void} */
    this.onLine = (line) => this.defaultLine(line);
    let buffer = "";
    this.stdin.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.length === 0) continue;
        this.frames.push(line);
        this.onLine(line);
      }
    });
    if (hello) {
      queueMicrotask(() => {
        if (this.exited) return;
        let line = `HELLO|${AGENT_NAME}|${version}|${digest}`;
        if (pid !== undefined || caps.length > 0) line += `|${pid ?? 0}`;
        if (caps.length > 0) line += `|${caps}`;
        this.stdout.write(`${line}\n`);
      });
    }
  }

  /**
   * @param {string} line - one protocol request line from the host.
   */
  defaultLine(line) {
    if (line === "SHUTDOWN") {
      if (!this.exited) {
        this.exited = true;
        this.emit("exit", 0, null);
        queueMicrotask(() => this.emit("close", 0, null));
      }
      return;
    }
    if (!this.reply || this.exited) return;
    if (line.startsWith("EXEC|")) {
      const id = line.split("|")[1] ?? "";
      this.stdout.write(`ACK|${id}\nRES|${id}|0|${encodeB64(Buffer.from("ok\n"))}|${encodeB64(Buffer.alloc(0))}|0|0\n`);
    } else if (line.startsWith("FS|")) {
      const parts = line.split("|");
      const id = parts[1] ?? "";
      this.stdout.write(`ACK|${id}\nRES|${id}|0|${encodeB64(Buffer.from("hello-bytes\n"))}|${encodeB64(Buffer.alloc(0))}\n`);
    }
  }

  /**
   * @param {string} [signal] - signal to simulate.
   * @returns {boolean} true.
   */
  kill(signal = "SIGTERM") {
    this.killed = true;
    if (this.killExit && !this.exited) {
      this.exited = true;
      const sig = typeof signal === "string" ? signal : "SIGTERM";
      this.emit("exit", null, sig);
      queueMicrotask(() => this.emit("close", null, sig));
    }
    return true;
  }
}

/**
 * @param {FakeChild[]} children - transports to hand out in order (last repeats).
 */
const scriptedFactory = (children) => {
  /** @type {FakeChild[]} */
  const made = [];
  return {
    made,
    /** @returns {import("node:child_process").ChildProcess} the next child. */
    factory: () => {
      const child = children.length > 1 ? children.shift() : children[0];
      if (child === undefined) throw new Error("no scripted child left");
      made.push(child);
      return /** @type {import("node:child_process").ChildProcess} */ (/** @type {unknown} */ (child));
    },
  };
};

const BASE_CONFIG = {
  distro: "ubuntu",
  scriptPath: "/mnt/c/pkg/agent/wsl-agent.sh",
  idleMs: 0,
  expectedDigest: TEST_DIGEST,
  serialRequests: false,
};

test("write gate: exec and ping never leak frames to a rebuild child before HELLO verification (#171 3.1)", { timeout: 5000 }, async (t) => {
  const dying = new FakeChild();
  const unverified = new FakeChild({ hello: false, reply: false });
  const { factory } = scriptedFactory([dying, unverified]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory, dispatchTimeoutMs: 500 });
  t.after(() => agent.close());

  await agent.fs({ op: "stat", args: ["/tmp/warm"] });
  assert.equal(agent.state, "ready");
  dying.reply = false; // keep the next read in flight so its crash spends a rebuild
  const relayedRead = agent.fs({ op: "read", args: ["/tmp/r", "0", "16"] }).then(
    (r) => r,
    (error) => error,
  );
  await flush();
  assert.equal(agent.pending.size, 1);

  // exec() and ping() pass `await this.start()` while ready and resume on the
  // microtask queue. Crashing `dying` synchronously right after calling them
  // puts the host in the rebuild gap (state "starting", process = unverified)
  // before their continuations run.
  const duringExec = agent.exec({ cwd: "/", argv: ["echo", "leak"], timeoutMs: 0 }).then(
    () => "resolved",
    (error) => error,
  );
  const duringPing = agent.ping().then(
    () => "resolved",
    (error) => error,
  );
  dying.emit("exit", 1, null);
  await flush();

  assert.equal(agent.state, "starting", "the rebuild child is still handshaking (precondition)");
  assert.equal(agent.process === /** @type {unknown} */ (unverified), true, "the unverified child is current (precondition)");
  assert.deepEqual(
    unverified.frames.filter((line) => line.startsWith("EXEC|") || line.startsWith("FS|") || line.startsWith("FSB|")),
    [],
    "no EXEC/FS frames may be written before HELLO verification",
  );
  assert.ok((await duringExec) instanceof AgentUnavailableError, "exec queued across the rebuild gap refuses as unavailable");
  assert.ok((await duringPing) instanceof AgentUnavailableError, "ping queued across the rebuild gap refuses as unavailable");

  // Let the rebuild finish: the read-only read rides it and is answered.
  dying.reply = true;
  unverified.reply = true;
  unverified.stdout.write(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}|${TEST_DIGEST}\n`);
  assert.equal(await relayedRead.then((r) => (typeof r === "string" ? r : r.exitCode)), 0, "the replayable read completes on the verified rebuild");
  assert.equal(agent.state, "ready");
});

test("write gate: requests never leak to a child whose HELLO digest was refused (#171 3.1)", { timeout: 5000 }, async (t) => {
  // killExit false: like a real wsl.exe, the child takes time to die after
  // kill(), so after the refusal this.process still points at that child.
  const bad = new FakeChild({ digest: "ff".repeat(32), killExit: false });
  const { factory } = scriptedFactory([bad]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(async () => {
    bad.emit("exit", 1, null);
    await agent.close();
  });

  await assert.rejects(agent.exec({ cwd: "/", argv: ["true"] }), /digest mismatch/);
  assert.notEqual(agent.state, "ready");
  assert.equal(agent.process === /** @type {unknown} */ (bad), true, "refused child still referenced while it shuts down");
  assert.equal(bad.frames.some((line) => line.startsWith("EXEC|")), false, "refused child received no EXEC frame");
});

test("handshake: startup ERR fails the handshake immediately with its reason (#171 3.2)", { timeout: 2500 }, async (t) => {
  // killExit false so only our ERR handling can settle before the 15 s timeout.
  const child = new FakeChild({ hello: false, killExit: false });
  const { factory } = scriptedFactory([child]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(async () => {
    child.emit("exit", 1, null);
    await agent.close();
  });

  const starting = agent.start();
  child.stdout.write(`ERR||startup|${encodeB64("cannot create the agent run directory under /run/user/1000")}\n`);
  await assert.rejects(starting, (error) => {
    assert.ok(error instanceof AgentUnavailableError);
    assert.match(error.message, /startup/);
    assert.match(error.message, /cannot create the agent run directory under \/run\/user\/1000/);
    return true;
  });
  assert.equal(child.killed, true, "a failing handshake closes the transport");
  assert.notEqual(agent.state, "ready");
});

test("handshake: non-HELLO frames before HELLO fail fast instead of being dropped (#171 3.2)", { timeout: 4000 }, async (t) => {
  for (const line of ["total garbage before hello", "PONG", "ACK|r0"]) {
    // killExit false so pre-fix code hangs until the test's timeout rather than exiting cleanly.
    const child = new FakeChild({ hello: false, killExit: false });
    const { factory } = scriptedFactory([child]);
    const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
    const starting = agent.start();
    child.stdout.write(`${line}\n`);
    await assert.rejects(starting, /handshake protocol violation|expected HELLO/);
    assert.equal(child.killed, true, `transport killed for pre-HELLO ${line}`);
    child.emit("exit", 1, null);
    await agent.close();
  }
});

test("handshake: a second HELLO after ready is a protocol violation, never re-initializes (#171 3.2)", { timeout: 5000 }, async (t) => {
  const child = new FakeChild({ pid: 101, caps: "conc,batch" });
  const replacement = new FakeChild();
  const { factory } = scriptedFactory([child, replacement]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  await agent.start();
  assert.equal(agent.state, "ready");
  assert.equal(agent.protocolVersion, PROTOCOL_VERSION);
  assert.equal(agent.agentPid, 101);
  assert.deepEqual([...agent.caps].sort(), ["batch", "conc"]);

  child.reply = false;
  const inflight = agent.exec({ cwd: "/", argv: ["git", "commit"], timeoutMs: 0 }).then(
    () => "resolved",
    (error) => error,
  );
  await flush();
  assert.equal(agent.pending.size, 1, "precondition: a command is in flight");

  // A syntactically valid older-protocol HELLO with the right digest: pre-fix code ACCEPTED
  // it, silently rewriting version, caps and pid on a live resident.
  const olderVersion = PROTOCOL_VERSION - 1;
  child.stdout.write(`HELLO|${AGENT_NAME}|${olderVersion}|${TEST_DIGEST}|202\n`);
  await flush();

  assert.equal(child.killed, true, "second HELLO closes the transport");
  assert.notEqual(agent.protocolVersion, olderVersion, "protocol version was not rewritten by a re-entrant HELLO");
  assert.notEqual(agent.agentPid, 202, "pid was not rewritten by a re-entrant HELLO");
  const result = await inflight;
  assert.ok(result instanceof AgentRequestStateUnknownError, "the in-flight command on the closed transport fails with its state unknown");
});

test("exit/close drain: a final FSERR arriving after exit and before close settles its request (#171 3.3)", { timeout: 5000 }, async (t) => {
  const dying = new FakeChild({ reply: false });
  const replacement = new FakeChild();
  const { factory } = scriptedFactory([dying, replacement]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  const read = agent.fs({ op: "read", args: ["/tmp/f", "0", "16"] });
  await flush();
  assert.equal(dying.frames.filter((line) => line.startsWith("FS|")).length, 1, "precondition: FS read is in flight");

  // Real pipe drain shape: 'exit' lands first, then the pipe's final buffered
  // frame arrives as 'data', then 'close' follows. PassThrough stdout models
  // the pipe (streams are NOT destroyed by exit).
  dying.emit("exit", 1, null);
  assert.equal(dying.stdout.destroyed, false, "stdout must NOT be destroyed on exit");
  assert.equal(dying.stderr.destroyed, false, "stderr must NOT be destroyed on exit");
  dying.stderr.write("final diagnostic before close\n");
  dying.stdout.write(`FSERR|r0|stale|${encodeB64("file changed before exit")}\n`);
  dying.emit("close", 1, null);

  const result = await read;
  assert.equal(result.reason, "stale", "the final FSERR reason reaches the caller, not a generic exit failure");
  assert.equal(result.stderr.toString(), "file changed before exit");
  assert.equal(dying.stdout.destroyed, true, "stdout IS destroyed once close fires");
  assert.equal(dying.stderr.destroyed, true, "stderr IS destroyed once close fires");
  await flush();
  assert.equal(replacement.frames.filter((line) => line.startsWith("FS|")).length, 0, "an already-answered read is NOT re-sent on the rebuild");
});

test("exit/close drain: final FSERR and ERR before exit settle before close (#171 3.3)", { timeout: 5000 }, async (t) => {
  const first = new FakeChild({ reply: false });
  const { factory } = scriptedFactory([first]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  const missing = agent.fs({ op: "delete", args: ["/gone"] });
  await flush();
  first.stdout.write(`FSERR|r0|notfound|${encodeB64("no such file")}\n`);
  first.emit("exit", 0, null);
  first.emit("close", 0, null);
  const r = await missing;
  assert.equal(r.reason, "notfound");
  assert.equal(r.exitCode, 1);

  await agent.close();
});

test("exit without close: exit-only transports still fail and rebuild without waiting for close (#171 3.3)", { timeout: 5000 }, async (t) => {
  const dying = new FakeChild({ reply: false });
  const next = new FakeChild();
  const { factory } = scriptedFactory([dying, next]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  const running = agent.exec({ cwd: "/", argv: ["sleep", "30"], timeoutMs: 0 }).then(
    () => "resolved",
    (error) => error,
  );
  await flush();
  dying.emit("exit", null, "SIGKILL"); // no 'close' ever arrives (orphan holds pipe open)
  const error = await running;
  assert.ok(error instanceof AgentRequestStateUnknownError, "in-flight command fails promptly on exit without waiting for close");
  await agent.start();
  assert.equal(agent.state, "ready", "agent rebuilds after an exit-only crash");
});

test("close during rebuild rejects carried requests but never marks the closed agent dead (#171 3.4)", { timeout: 5000 }, async (t) => {
  const first = new FakeChild({ reply: true });
  const broken = new FakeChild({ hello: false, reply: false });
  const third = new FakeChild();
  const { factory, made } = scriptedFactory([first, broken, third]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  await agent.start();
  first.reply = false;
  const carried = agent.fs({ op: "read", args: ["/tmp/f", "0", "16"] }).then(
    () => "resolved",
    (error) => error,
  );
  await flush();
  first.emit("exit", 1, null); // spends the rebuild
  await flush();
  assert.equal(agent.state, "starting", "precondition: rebuild handshake in flight on `broken`");
  assert.equal(made.length, 2);

  await agent.close(); // operator close during the rebuild
  const carriedError = await carried;
  assert.ok(carriedError instanceof Error, "the carried relayed request settled rather than hanging");
  await flush();

  assert.equal(agent.state, "idle", "close leaves the agent idle, not dead");
  assert.equal(agent.unavailable, false);
  assert.equal(agent.status().deaths, 0, "a deliberate close during rebuild is not counted as a death");

  // And it can be reused immediately for a fresh start.
  const fresh = await agent.exec({ cwd: "/", argv: ["true"], timeoutMs: 0 });
  assert.equal(fresh.exitCode, 0);
  assert.equal(agent.state, "ready");
});

test("parseAgentLine -1 reaches WslAgent.exec results for empty exit codes (#171 3.5)", { timeout: 5000 }, async (t) => {
  const child = new FakeChild();
  child.onLine = (line) => {
    if (line === "SHUTDOWN") {
      child.defaultLine(line);
      return;
    }
    if (line.startsWith("EXEC|")) {
      const id = line.split("|")[1] ?? "";
      child.stdout.write(`RES|${id}||${encodeB64("")}|${encodeB64("")}\n`);
    }
  };
  const { factory } = scriptedFactory([child]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  const result = await agent.exec({ cwd: "/", argv: ["true"], timeoutMs: 0 });
  assert.equal(result.exitCode, -1, "an empty exit code on the wire resolves as -1, never success 0");

  child.onLine = (line) => {
    if (line.startsWith("EXEC|")) {
      const id = line.split("|")[1] ?? "";
      child.stdout.write(`RES|${id}|   |${encodeB64("")}|${encodeB64("")}\n`);
    } else child.defaultLine(line);
  };
  const ws = await agent.exec({ cwd: "/", argv: ["true"], timeoutMs: 0 });
  assert.equal(ws.exitCode, -1, "a whitespace-only exit code on the wire resolves as -1");
});

test("exit/close drain: ERR cwd before exit stays a CwdError (#171 3.3)", { timeout: 5000 }, async (t) => {
  const child = new FakeChild({ reply: false });
  const { factory } = scriptedFactory([child]);
  const agent = makeAgent({ ...BASE_CONFIG, spawnTransport: factory });
  t.after(() => agent.close());

  const exec = agent.exec({ cwd: "/missing", argv: ["true"], timeoutMs: 0 });
  await flush();
  child.stdout.write(`ERR|r0|cwd|${encodeB64("/missing")}\n`);
  child.emit("exit", 0, null);
  child.emit("close", 0, null);
  await assert.rejects(exec, (error) => {
    assert.ok(error instanceof CwdError);
    return true;
  });
});
