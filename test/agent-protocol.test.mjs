/**
 * Assertion checks for the agent wire protocol codecs. Pure module, no peers,
 * so this runs everywhere including CI.
 *
 * Not covered here: the agent script's own behaviour — that is what
 * `test/probe/agent.sh` executes against a real distro.
 *
 *   node test/agent-protocol.test.mjs
 */
import assert from "node:assert/strict";
import {
  AGENT_NAME,
  FS_READ_CHUNK_BYTES,
  MAX_FRAME_BYTES,
  MAX_OUTPUT_BYTES,
  PROTOCOL_VERSION,
  decodeB64,
  encodeB64,
  encodeExecFrame,
  encodeFsbFrame,
  encodeFsFrame,
  encodeKill,
  encodeSetEnv,
  parseAgentLine,
} from "../lib/agent-protocol.js";
import { relabelFrame } from "../lib/agent.js";

/**
 * The parsed protocol messages `parseAgentLine` returns — typed by the protocol
 * module itself now (`src/agent-protocol.ts`, whose build emits the `.d.ts`
 * these imports resolve).
 * @typedef {import("../lib/agent-protocol.js").ResultMessage} ResultMessage
 * @typedef {import("../lib/agent-protocol.js").AgentErrorMessage} AgentErrorMessage
 */

let passed = 0;
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

check("base64 round-trips binary payloads, including NUL and newlines", () => {
  const payload = Buffer.from([0, 1, 10, 13, 255, 32]);
  assert.deepEqual(decodeB64(encodeB64(payload)), payload);
});

check("a malformed base64 field decodes to empty instead of throwing", () => {
  assert.deepEqual(decodeB64("not*valid"), Buffer.alloc(0));
  assert.deepEqual(decodeB64(""), Buffer.alloc(0));
});

check("the EXEC frame is a header line followed by one base64 line per argv word", () => {
  const lines = encodeExecFrame({ id: "r7", cwd: "/home/you", argv: ["bwrap", "--ro-bind", "/", "/"], timeoutMs: 2500 });
  assert.equal(lines[0], `EXEC|r7|${encodeB64("/home/you")}|3|4|0|0`);
  assert.deepEqual(lines.slice(1), [encodeB64("bwrap"), encodeB64("--ro-bind"), encodeB64("/"), encodeB64("/")]);
});

check("the EXEC frame carries the per-stream capture budget the agent enforces", () => {
  const capped = encodeExecFrame({ id: "r1", cwd: "/", argv: ["x"], timeoutMs: 0, maxOutputBytes: 64000 });
  assert.equal(capped[0], `EXEC|r1|${encodeB64("/")}|0|1|64000|0`);
  const fractional = encodeExecFrame({ id: "r2", cwd: "/", argv: ["x"], maxOutputBytes: 1024.9 });
  const fractionalHead = fractional[0];
  assert.ok(fractionalHead !== undefined, "the frame carries a headline");
  assert.equal(fractionalHead.split("|")[5], "1024", "a fractional cap floors to whole bytes");
  const negative = encodeExecFrame({ id: "r3", cwd: "/", argv: ["x"], maxOutputBytes: -5 });
  const negativeHead = negative[0];
  assert.ok(negativeHead !== undefined, "the frame carries a headline");
  assert.equal(negativeHead.split("|")[5], "0", "a nonsense cap is the unlimited 0");
  // A cap beyond what shell arithmetic and `head -c` can hold used to reach
  // the agents as-is: dash rejected the number and bash overflowed it to a
  // negative byte count, so the capture ceiling stopped working (#176 item 2).
  const huge = encodeExecFrame({ id: "r4", cwd: "/", argv: ["x"], maxOutputBytes: 9_223_372_036_854_775_808 });
  const hugeHead = huge[0];
  assert.ok(hugeHead !== undefined, "the frame carries a headline");
  assert.equal(hugeHead.split("|")[5], String(MAX_OUTPUT_BYTES), "an oversized cap is clamped to the protocol ceiling");
  assert.equal(MAX_OUTPUT_BYTES, 2_147_483_648, "the ceiling is 2 GiB, safe for shell arithmetic and head -c");
  const atCeiling = encodeExecFrame({ id: "r5", cwd: "/", argv: ["x"], maxOutputBytes: MAX_OUTPUT_BYTES });
  const atCeilingHead = atCeiling[0];
  assert.ok(atCeilingHead !== undefined, "the frame carries a headline");
  assert.equal(atCeilingHead.split("|")[5], String(MAX_OUTPUT_BYTES), "a cap exactly at the ceiling is kept");
  const notANumber = encodeExecFrame({ id: "r6", cwd: "/", argv: ["x"], maxOutputBytes: Number.NaN });
  const nanHead = notANumber[0];
  assert.ok(nanHead !== undefined, "the frame carries a headline");
  assert.equal(nanHead.split("|")[5], "0", "NaN is the unlimited 0, not a NaN on the wire");
  const infinite = encodeExecFrame({ id: "r7", cwd: "/", argv: ["x"], maxOutputBytes: Number.POSITIVE_INFINITY });
  const infiniteHead = infinite[0];
  assert.ok(infiniteHead !== undefined, "the frame carries a headline");
  assert.equal(infiniteHead.split("|")[5], "0", "Infinity means no ceiling and is the unlimited 0, not the word on the wire");
});

check("a sub-second timeout rounds up; zero and negative disable it", () => {
  const one = encodeExecFrame({ id: "a", cwd: "/", argv: ["x"], timeoutMs: 1 });
  const zero = encodeExecFrame({ id: "a", cwd: "/", argv: ["x"], timeoutMs: 0 });
  const negative = encodeExecFrame({ id: "a", cwd: "/", argv: ["x"], timeoutMs: -5 });
  const oneHead = one[0];
  const zeroHead = zero[0];
  const negativeHead = negative[0];
  assert.ok(oneHead !== undefined && zeroHead !== undefined && negativeHead !== undefined, "the frames carry headlines");
  assert.equal(oneHead.split("|")[3], "1");
  assert.equal(zeroHead.split("|")[3], "0");
  assert.equal(negativeHead.split("|")[3], "0");
});

check("SETENV and KILL frames carry their payloads base64-encoded where binary is possible", () => {
  assert.equal(encodeSetEnv("PATH", "/usr/bin"), `SETENV|PATH|${encodeB64("/usr/bin")}`);
  assert.equal(encodeKill("r2"), "KILL|r2");
});

check("the HELLO handshake parses to name, version, digest, and the cancellation PID", () => {
  assert.deepEqual(parseAgentLine(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}`), { type: "hello", name: AGENT_NAME, version: PROTOCOL_VERSION, digest: "" });
  const digest = "ab".repeat(32);
  assert.deepEqual(parseAgentLine(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}|${digest}`), { type: "hello", name: AGENT_NAME, version: PROTOCOL_VERSION, digest });
  assert.deepEqual(
    parseAgentLine(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}|${digest}|4242`),
    { type: "hello", name: AGENT_NAME, version: PROTOCOL_VERSION, digest, pid: 4242 },
    "the agent shell's PID rides the handshake for the USR1 cancel path",
  );
  assert.equal(parseAgentLine(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}|${digest}|0`).type, "hello");
  assert.equal("pid" in parseAgentLine(`HELLO|${AGENT_NAME}|${PROTOCOL_VERSION}|${digest}|nope`), false, "a non-numeric PID is absent, not NaN");
});

check("a non-numeric exit code is protocol garbage, reported as -1", () => {
  const message = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|not-a-code|${encodeB64("")}|${encodeB64("")}`));
  assert.equal(message.exitCode, -1, "-1 is a value no wait() can produce");
  assert.equal((/** @type {ResultMessage} */ (parseAgentLine(`RES|r1|0|${encodeB64("")}|${encodeB64("")}`))).exitCode, 0, "a real zero survives");
});

check("an empty or whitespace-only exit code is -1, never success 0 (#171 item 3)", () => {
  for (const raw of ["", " ", "   ", "\t"]) {
    const parsed = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|${raw}|${encodeB64("")}|${encodeB64("")}`));
    assert.equal(parsed.exitCode, -1, `exit code field ${JSON.stringify(raw)} must not become 0`);
  }
});

check("only decimal integer exit codes parse as codes; hex, float, signed, trailing junk and overflow are -1", () => {
  for (const raw of ["0x10", "0X0", "12x", "1.5", "+3", "-2", "1e2", "0b101", "1_0", "Infinity", "NaN", "9007199254740993", "99999999999999999999999"]) {
    const parsed = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|${raw}|${encodeB64("")}|${encodeB64("")}`));
    assert.equal(parsed.exitCode, -1, `exit code field ${JSON.stringify(raw)} must be -1`);
  }
  for (const [raw, expected] of [["0", 0], ["00", 0], ["1", 1], ["42", 42], ["127", 127], ["255", 255], ["143", 143]]) {
    const parsed = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|${raw}|${encodeB64("")}|${encodeB64("")}`));
    assert.equal(parsed.exitCode, expected, `decimal exit code ${raw} survives`);
  }
});

check("a RES line yields the exit code and decoded output buffers", () => {
  const stdout = Buffer.from([0, 9, 104, 105]);
  const stderr = Buffer.from("boom\n");
  const message = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|0|${encodeB64(stdout)}|${encodeB64(stderr)}`));
  assert.equal(message.type, "result");
  assert.equal(message.id, "r1");
  assert.equal(message.exitCode, 0);
  assert.deepEqual(message.stdout, stdout);
  assert.deepEqual(message.stderr, stderr);
});

check("a RES line's capture-cap flags say which streams were cut", () => {
  const cut = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|0|${encodeB64(Buffer.alloc(0))}|${encodeB64(Buffer.alloc(0))}|1|0`));
  assert.deepEqual(cut.truncated, { stdout: true, stderr: false });
  const whole = /** @type {ResultMessage} */ (parseAgentLine(`RES|r1|0|${encodeB64(Buffer.alloc(0))}|${encodeB64(Buffer.alloc(0))}|0|0`));
  assert.deepEqual(whole.truncated, { stdout: false, stderr: false });
});

check("an ERR line yields its reason and decoded message", () => {
  const message = /** @type {AgentErrorMessage} */ (parseAgentLine(`ERR|r3|cwd|${encodeB64("/gone")}`));
  assert.equal(message.type, "agentError");
  assert.equal(message.id, "r3");
  assert.equal(message.reason, "cwd");
  assert.equal(message.message, "/gone");
});

check("PONG and unrecognized lines parse without throwing", () => {
  assert.deepEqual(parseAgentLine("PONG"), { type: "pong" });
  assert.deepEqual(parseAgentLine("total garbage"), { type: "unknown", line: "total garbage" });
});

check("an ACK line parses to the dequeue signal with its request id", () => {
  assert.deepEqual(parseAgentLine("ACK|r4"), { type: "ack", id: "r4" });
});

check("the FS frame mirrors EXEC's shape: header, then one base64 line per argument", () => {
  const lines = encodeFsFrame({ id: "r8", op: "write", args: ["/tmp/f.txt", "644", "replace", "aGk="], timeoutMs: 2500 });
  assert.equal(lines[0], `FS|r8|write|3|4`);
  assert.deepEqual(lines.slice(1), [encodeB64("/tmp/f.txt"), encodeB64("644"), encodeB64("replace"), encodeB64("aGk=")]);
  assert.equal(encodeFsFrame({ id: "r9", op: "stat", args: ["/x"] })[0], `FS|r9|stat|0|1`);
});

check("the FS read chunk keeps one frame's payload modest", () => {
  assert.ok(FS_READ_CHUNK_BYTES >= 64 * 1024, "chunk must not be tiny");
  assert.ok(FS_READ_CHUNK_BYTES <= MAX_FRAME_BYTES, "chunk must ride one frame");
});

check("relabelFrame rewrites EXEC and KILL ids and leaves SETENV alone", () => {
  const frame = [encodeSetEnv("A", "1"), ...encodeExecFrame({ id: "r1", cwd: "/", argv: ["x"], timeoutMs: 0 })];
  const relabelled = relabelFrame(frame, "r9");
  assert.equal(relabelled[0], frame[0]);
  const execHead = relabelled[1];
  assert.ok(execHead !== undefined, "the relabelled frame keeps the EXEC headline");
  assert.equal(execHead.split("|")[1], "r9");
  assert.deepEqual(relabelled.slice(2), frame.slice(2));
  assert.equal(relabelFrame(["KILL|r1"], "r9")[0], "KILL|r9");
  assert.deepEqual(relabelFrame(["PONG"], "r9"), ["PONG"]);
});

check("HELLO carries protocol 7 capabilities and older HELLOs parse unchanged", () => {
  const seven = /** @type {import("../lib/agent-protocol.js").HelloMessage} */ (parseAgentLine("HELLO|wsl-agent|7|digest|4242|conc,batch"));
  assert.deepEqual(seven.caps, ["conc", "batch"]);
  assert.equal(seven.pid, 4242);
  const six = /** @type {import("../lib/agent-protocol.js").HelloMessage} */ (parseAgentLine("HELLO|wsl-agent|6|digest|4242"));
  assert.equal(six.caps, undefined, "a v6 HELLO has no capability field");
  assert.equal(six.version, 6);
});

check("FSERR is parsed as the structured FS refusal", () => {
  const line = `FSERR|r7|stale|${Buffer.from("cannot delete \"/x\": file changed since it was read").toString("base64")}`;
  const parsed = /** @type {import("../lib/agent-protocol.js").FsErrorMessage} */ (parseAgentLine(line));
  assert.equal(parsed.type, "fsError");
  assert.equal(parsed.id, "r7");
  assert.equal(parsed.reason, "stale");
  assert.equal(parsed.message, "cannot delete \"/x\": file changed since it was read");
});

check("encodeFsbFrame lays out one header plus OP records", () => {
  const lines = encodeFsbFrame({ id: "b1", timeoutMs: 1500, ops: [{ op: "stat", args: ["/a"] }, { op: "read", args: ["/a", "0", "64"] }] });
  assert.equal(lines[0], "FSB|b1|2|2");
  assert.equal(lines[1], "OP|stat|1");
  assert.equal(lines[2], encodeB64("/a"));
  assert.equal(lines[3], "OP|read|3");
  assert.deepEqual(lines.slice(4), ["/a", "0", "64"].map((arg) => encodeB64(arg)));
});

check("relabelFrame rewrites FS ids so a rebuild-relayed fs request does not collide", () => {
  const frame = encodeFsFrame({ id: "r1", op: "read", args: ["/tmp/f", "0", "1024"] });
  const relabelled = relabelFrame(frame, "r7");
  assert.equal(relabelled[0], `FS|r7|read|0|3`);
  assert.deepEqual(relabelled.slice(1), frame.slice(1));
});

console.log(`\n${passed} protocol checks pass`);
