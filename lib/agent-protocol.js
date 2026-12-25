/**
 * Wire protocol for the resident in-distro agent (`agent/wsl-agent.sh`).
 *
 * Pure by construction — no Node API, no I/O — so the frame codecs and the
 * line parser are unit-testable without a distro. The protocol itself is line
 * oriented with `|` field separators and single-line base64 payloads; see the
 * agent script's header for the grammar. Base64 was chosen over JSON because
 * the agent must run under a bare POSIX sh with nothing but coreutils.
 *
 * This module is the migration's first TypeScript source. The build emits it
 * to `lib/agent-protocol.js`; edit THIS file and run `pnpm run build` — the
 * artifact under `lib/` is generated, and `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/agent-protocol
 */
/** The protocol version this host side speaks. */
export const PROTOCOL_VERSION = 7;
/**
 * The oldest agent protocol this host still accepts. A v6 resident keeps
 * working: every v7 frame is gated on the HELLO version, so a half-updated
 * mirror (one side at 6) degrades to v6 behaviour instead of desyncing.
 */
export const MIN_PROTOCOL_VERSION = 6;
/**
 * Upper bound on one `read` op's payload, set by the HOST looping over windowed
 * requests. Keeping each frame's decoded payload here means the agent's RES
 * line stays modest even for a large file; the host accumulates chunks.
 */
export const FS_READ_CHUNK_BYTES = 1024 * 1024;
/** The agent identifies itself with this name in its HELLO line. */
export const AGENT_NAME = "wsl-agent";
/**
 * Rough ceiling on one protocol line, chosen well above the executor's own
 * 64 KB output budget spill: stdout and stderr ride ONE line each, so a frame
 * is as large as the largest capture the caller asked for. Documented so a
 * future streaming design does not inherit it silently.
 */
export const MAX_FRAME_BYTES = 256 * 1024 * 1024;
/**
 * Largest per-stream capture ceiling that reaches an agent. The caller's
 * `maxOutputBytes` is clamped to it before it is written on the EXEC frame.
 *
 * The agents do arithmetic on the cap in contexts with narrow limits: the
 * shell agent computes `maxout + 1` for its reader, where a value beyond the
 * signed 64-bit range is rejected by dash and overflows to a negative byte
 * count in bash, and `-gt "$maxout"` then fails to compare at all, so the
 * ceiling stopped working (#176 item 2). 2 GiB is far above the host's own
 * 64 KB default and below every one of those limits. Like the agents' own
 * timeout clamp it exists to prevent overflow, not to set policy.
 */
export const MAX_OUTPUT_BYTES = 2_147_483_648;
/**
 * Encode a buffer as the protocol's single-line base64 (no line wraps, no
 * padding surprises — standard base64 including `=` padding).
 *
 * @param value - the payload to encode.
 * @returns the wire form.
 */
export function encodeB64(value) {
    return Buffer.from(value).toString("base64");
}
/**
 * Decode one protocol base64 field.
 *
 * @param value - the wire form.
 * @returns the decoded bytes; a malformed field decodes to empty rather than
 *   throwing, mirroring the agent's own lenient decode.
 */
export function decodeB64(value) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value))
        return Buffer.alloc(0);
    return Buffer.from(value, "base64");
}
/**
 * Build the request lines for one EXEC frame: a header line naming the cwd,
 * the whole-request timeout in whole seconds (0 = none), the argv word count,
 * the per-stream output capture budget in bytes (0 = unlimited) and — since
 * protocol v6 — the stdin flag (1 when a payload line follows the argv
 * words), followed by one base64 line per argv word and, when flagged, one
 * base64 stdin payload line.
 *
 * @param request - the execution request.
 * @returns the lines to write to the agent's stdin, in order.
 */
export function encodeExecFrame({ id, cwd, argv, timeoutMs = 0, maxOutputBytes = 0, stdin }) {
    const timeoutSeconds = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 0;
    // A positive ceiling is floored and clamped; NaN and anything `<= 0` are
    // the unlimited 0, so no non-integer ever reaches the wire.
    const requested = Number.isFinite(maxOutputBytes) ? Math.floor(maxOutputBytes) : 0;
    const cap = requested > 0 ? Math.min(requested, MAX_OUTPUT_BYTES) : 0;
    const hasStdin = stdin !== undefined && stdin.length > 0;
    const lines = [
        `EXEC|${id}|${encodeB64(cwd)}|${timeoutSeconds}|${argv.length}|${cap}|${hasStdin ? 1 : 0}`,
        ...argv.map((word) => encodeB64(word)),
    ];
    if (hasStdin)
        lines.push(encodeB64(stdin));
    return lines;
}
/**
 * Build a SETENV request line. Both agents deliver the value to the child's
 * environment byte-for-byte, trailing newlines included; the shell agent
 * reads it with a sentinel so command substitution cannot strip the tail.
 *
 * @param key - the variable name.
 * @param value - the variable value.
 * @returns the line to write.
 */
export function encodeSetEnv(key, value) {
    return `SETENV|${key}|${encodeB64(value)}`;
}
/**
 * Build a KILL request line.
 *
 * @param id - the request id to interrupt.
 * @returns the line to write.
 */
export function encodeKill(id) {
    return `KILL|${id}`;
}
/**
 * Build the request lines for one FS frame — the filesystem-substrate request
 * that lets the model's file tools run inside the distro. The shape mirrors
 * EXEC: a header naming the op, the timeout in whole seconds and the argument
 * count, followed by one base64 line per argument.
 *
 * Ops (see `agent/wsl-agent.sh` for the server side and the wire grammar):
 * `stat`, `lstat`, `list`, `realpath`, `read`, `write`, and — protocol 7 —
 * `delete` and `move`. Responses reuse the EXEC `ACK`/`RES`/`ERR`/`FSERR`
 * lines, so the request machinery (pending map, KILL, the watchdog) is
 * shared unchanged.
 *
 * The argument contract: callers pass PLAINTEXT values here; this frame is the
 * single base64 boundary, and the agent decodes each argument once. A write's
 * content is no exception — the agent pipes its still-encoded wire line
 * straight to `base64 -d`, so raw bytes never pass through a shell variable.
 *
 * @param request - the filesystem request.
 * @returns the lines to write to the agent's stdin, in order.
 */
export function encodeFsFrame({ id, op, args, timeoutMs = 0 }) {
    const timeoutSeconds = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 0;
    return [
        `FS|${id}|${op}|${timeoutSeconds}|${args.length}`,
        ...args.map((word) => encodeB64(word)),
    ];
}
/**
 * Build the request lines for one batched FS frame — protocol 7. The shape is
 * a `FSB|<id>|<timeout seconds|0>|<n ops>` header followed by `n ops` records,
 * each an `OP|<op>|<n args>` line plus its base64 arguments. The agent runs
 * the ops in order in ONE worker and answers with one RES whose payload is
 * the concatenated per-op records (`OK <i>|<b64 payload>` /
 * `BAD <i>|<reason>|<b64 message>`) — so a GUI-preview-shaped
 * stat+list+read costs one round trip instead of four to six.
 *
 * @param request - the batch request: an id, a timeout and the ordered ops.
 * @returns the lines to write to the agent's stdin, in order.
 */
export function encodeFsbFrame({ id, timeoutMs = 0, ops }) {
    const timeoutSeconds = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) : 0;
    const lines = [`FSB|${id}|${timeoutSeconds}|${ops.length}`];
    for (const { op, args } of ops) {
        lines.push(`OP|${op}|${args.length}`);
        lines.push(...args.map((word) => encodeB64(word)));
    }
    return lines;
}
/**
 * Parse one line of the agent's stdout.
 *
 * @param line - a line without its terminator.
 * @returns the line's verdict; the message interfaces document each variant.
 */
export function parseAgentLine(line) {
    if (line.startsWith("HELLO|")) {
        const [, name, version, digest, pid, caps] = line.split("|");
        const agentPid = Number(pid);
        return {
            type: "hello",
            name: name ?? "",
            version: Number(version),
            digest: digest ?? "",
            ...(Number.isSafeInteger(agentPid) && agentPid > 0 ? { pid: agentPid } : {}),
            ...(caps !== undefined && caps.length > 0 ? { caps: caps.split(",").filter((token) => token.length > 0) } : {}),
        };
    }
    if (line === "PONG")
        return { type: "pong" };
    if (line.startsWith("ACK|"))
        return { type: "ack", id: line.slice(4) };
    if (line.startsWith("RES|")) {
        const [, id, exitCode, stdout, stderr, outTruncated, errTruncated] = line.split("|");
        // An empty, whitespace-only, non-decimal or non-numeric code is protocol
        // garbage, not a success: Number("") is 0, which misreported an empty
        // exit code as success. -1 is a value no `wait` can produce, so a caller
        // can tell it from every real code.
        const rawCode = exitCode ?? "";
        const code = /^\d+$/u.test(rawCode) ? Number(rawCode) : Number.NaN;
        return {
            type: "result",
            id: id ?? "",
            exitCode: Number.isSafeInteger(code) ? code : -1,
            stdout: decodeB64(stdout ?? ""),
            stderr: decodeB64(stderr ?? ""),
            // The capture-cap flags the agent appends when the EXEC frame carried a
            // budget; frames without them (fakes, FS ops) are simply not truncated.
            truncated: { stdout: outTruncated === "1", stderr: errTruncated === "1" },
        };
    }
    if (line.startsWith("ERR|")) {
        const [, id, reason, message] = line.split("|");
        return { type: "agentError", id: id ?? "", reason: reason ?? "protocol", message: decodeB64(message ?? "").toString("utf8") };
    }
    if (line.startsWith("FSERR|")) {
        const [, id, reason, message] = line.split("|");
        return { type: "fsError", id: id ?? "", reason: reason ?? "io", message: decodeB64(message ?? "").toString("utf8") };
    }
    return { type: "unknown", line };
}
