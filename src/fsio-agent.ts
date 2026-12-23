/**
 * The distro-side filesystem substrate: fsio's orchestration, run over the
 * agent's FS frames instead of Node's fs on the 9p share.
 *
 * Where `@deepseek-ai/dsh-fs-local` opens paths on the host, this module asks
 * the resident in-distro agent (`agent/wsl-agent.sh`) to stat, list, read and
 * write on ext4 — where symlinks resolve, mode bits stick, and `find` walks
 * the native filesystem. Everything the peer does HOST-side after the bytes
 * arrive stays here, byte-for-byte: the binary NUL sample, the fatal UTF-8
 * decode, the LF normalization, the edit algorithm (see `fsio-text.js`).
 *
 * Coordinate systems: every method takes and returns LINUX paths; `targetKey`
 * identity remains the distro's UNC form (the whole harness keys caches and
 * guards on it), translated at this boundary via `paths.js`. The module is
 * policy-free — the fence lives in the provider — and peer-free, so it is
 * unit-testable in a bare checkout against a scripted agent.
 *
 * This is a TypeScript source built to `lib/fsio-agent.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/fsio-agent
 */

import { FS_READ_CHUNK_BYTES } from "./agent-protocol.js";
import {
  BINARY_SAMPLE_BYTES,
  FsCodedError,
  decodeUtf8,
  decodeUtf8Stream,
  detectLineEndings,
  normalizeLineEndings,
  throwIfAborted,
} from "./fsio-text.js";
import { posixToUnc, uncToPosix } from "./paths.js";
import type { WslAgent } from "./agent.js";

/** Base in-distro watchdog for one FS frame. */
const FS_OP_TIMEOUT_MS = 30_000;
/** Extra in-distro budget per MiB of content the op must copy, write or move. */
const FS_OP_TIMEOUT_PER_MIB_MS = 1_000;
/** Ceiling on the size-scaled budget; a stuck op must still fail in bounded time. */
const FS_OP_TIMEOUT_MAX_MS = 10 * 60_000;
/**
 * How many of a listing's symlink children ride one batched frame, each with
 * its stat and its realpath. Bounded so one frame stays a reasonable size
 * however link-heavy the directory is (`node_modules/.bin`, `/usr/bin`).
 */
const LINKS_PER_BATCH = 256;
/**
 * The widest window one `read` frame may ask for: the native entry refuses a
 * larger window at its `MAX_READ_BYTES` allocation cap (`agent/native/crate/src/main.rs`),
 * and a wide range read must answer the same on both entries, so the host
 * chunks at this bound itself (`readByteWindow`) instead of leaning on the
 * substrate. Keep in lockstep with the native constant.
 */
const FS_READ_WINDOW_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The in-distro budget for an op whose cost scales with `bytes`: a fixed 30 s
 * was a false `FS_IO_ERROR` for a multi-GB `move` (the agent copies with
 * `cat > tmp`) or write on a slow 9p-backed distro path.
 *
 * @param bytes - the content size the op must handle, when known.
 * @returns the frame's timeout budget in ms, capped at ten minutes.
 */
function fsOpTimeoutMs(bytes = 0): number {
  const scaled = FS_OP_TIMEOUT_MS + Math.ceil(bytes / (1024 * 1024)) * FS_OP_TIMEOUT_PER_MIB_MS;
  return Math.min(scaled, FS_OP_TIMEOUT_MAX_MS);
}

/** One agent FS round trip's result — the shape `WslAgent#fs` resolves to. */
interface AgentFsResult {
  /** The op's exit status. */
  exitCode: number;
  /** The op's payload bytes. */
  stdout: Buffer;
  /** The op's diagnostic line(s). */
  stderr: Buffer;
  /**
   * Protocol 7's FS refusal token, when the op failed through the structured
   * FSERR line; the adapter maps it onto `FsErrorCode` directly. Undefined
   * for legacy (v6) agents, whose refusal rides the stderr convention.
   */
  reason?: string;
}

/**
 * Normalize one agent timestamp ("seconds.frac", 9 or 10 fractional digits
 * depending on whether stat or find produced it) into the peer's nanosecond
 * string: exactly nine fractional digits, no dot.
 *
 * @param value - the wire timestamp.
 * @returns seconds followed by nine fractional digits.
 */
export function nanoseconds(value: string): string {
  // Trimmed first: the record's LAST field carries the line's newline, which
  // would otherwise make stat's version differ from listDir's for one file.
  const [seconds, fraction = ""] = String(value).trim().split(".");
  return `${seconds}${fraction.padEnd(9, "0").slice(0, 9)}`;
}

/**
 * The peer's `versionOf`: dev, inode, size and both nanosecond timestamps.
 * Self-consistency within this provider is what versions need. The string's
 * granularity is the file's stat identity, not its bytes: a write that moves
 * size or either timestamp moves the string, while a same-size write that
 * leaves both timestamps untouched does not — the peer's own `versionOf`
 * has exactly the same granularity, so guard comparisons behave alike.
 *
 * @param ingredients - the stat record's identity fields.
 * @returns the opaque version string.
 */
export function versionOf({ dev, ino, size, mtimeNs, ctimeNs }: { dev: string, ino: string, size: string | number, mtimeNs: string, ctimeNs: string }): string {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

/**
 * Parse one stat record as the agent emits it:
 * `type \t mode \t size \t dev \t ino \t mtime \t ctime`.
 *
 * @param stdout - the op's payload.
 * @returns the parsed row.
 */
export function parseStatRecord(stdout: Buffer): { type: string, mode: number, size: number, dev: string, ino: string, version: string } {
  const [type, mode, size, dev, ino, mtime, ctime] = stdout.toString("utf8").split("\t");
  if (type === undefined || mode === undefined || size === undefined || dev === undefined || ino === undefined || mtime === undefined || ctime === undefined) {
    throw new FsCodedError(`malformed stat record: ${JSON.stringify(stdout.toString("utf8"))}`, "FS_IO_ERROR");
  }
  return {
    type,
    mode: Number.parseInt(mode, 8) & 0o7777,
    size: Number(size),
    dev,
    ino,
    version: versionOf({ dev, ino, size, mtimeNs: nanoseconds(mtime), ctimeNs: nanoseconds(ctime) }),
  };
}

/**
 * One resolved filesystem target: the display spelling the model sees and the
 * UNC identity the operations key on. Lives here because the substrate's
 * operations consume it and the substrate layer builds on this one.
 */
export interface ResolvedTarget {
  /** The canonical Linux path spelling. */
  displayPath: string;
  /** The UNC identity this target keys on. */
  targetKey: string;
}

const REASON_CODES: Record<string, string> = {
  notfound: "FS_NOT_FOUND",
  notdir: "FS_NOT_DIRECTORY",
  notregular: "FS_NOT_REGULAR_FILE",
  perm: "FS_PERMISSION_DENIED",
  loop: "FS_IO_ERROR",
  exists: "FS_NOT_OBSERVED",
  stale: "FS_STALE_VERSION",
  io: "FS_IO_ERROR",
};

/**
 * Map one wire reason token onto the peer's `FsErrorCode` vocabulary.
 *
 * The shell and native agents both report the delete/move `requireFile`
 * refusal (`not a regular file`) under the historical `notdir` token, the
 * same token `fs_classify` gives a kernel ENOTDIR. The message disambiguates
 * the two: a target that is not a regular file is the peer's
 * `FS_NOT_REGULAR_FILE`, while a genuine path-component ENOTDIR stays
 * `FS_NOT_DIRECTORY`.
 *
 * @param reason - the agent's reason token (`notfound`, `stale`, …).
 * @param message - the refusal message, when known.
 * @returns the corresponding code; unknown tokens read as I/O failures.
 */
export function reasonToCode(reason: string, message = ""): string {
  if (reason === "notdir" && /not a regular file/iu.test(message)) return "FS_NOT_REGULAR_FILE";
  return REASON_CODES[reason] ?? "FS_IO_ERROR";
}

/**
 * The kernel's denial dialect: a mutation that a read-only bind refused. The
 * command path classifies the same signature into its sandbox denial, so a
 * confined write, delete or move the mount table refused carries
 * `FS_SANDBOX_DENIED` — the model sees the escalation offer instead of an
 * unexplained I/O failure.
 */
const DENIAL_SIGNATURES = ["read-only file system"];

/** The ops whose read-only-bind denial is the sandbox refusal. */
const MUTATION_OPS = new Set(["write", "delete", "move"]);

/** One `find` listing row, as `listChildren` shapes it. */
interface ChildRow {
  name: string;
  type: string;
  target: { displayPath: string, targetKey: string };
  version?: string;
  size?: number;
}

/** The stat row `stat` returns. */
interface StatRow {
  type: string;
  mode: number;
  size: number;
  version: string;
}

/**
 * Fill one listing row in from its symlink target's stat and canonical path:
 * the type the tree shows, the version (and size, for a file) the target
 * carries, and the identity the harness keys on.
 *
 * @param row - the link's row, seeded with the dangling shape.
 * @param followed - the target's stat.
 * @param canonical - the target's canonical path.
 * @param distro - the distro the path lives in, for the UNC identity.
 */
function applyFollowed(row: ChildRow | undefined, followed: StatRow, canonical: string, distro: string): void {
  if (row === undefined) return;
  row.type = followed.type === "f" ? "file" : followed.type === "d" ? "directory" : "other";
  row.version = followed.version;
  if (followed.type === "f") row.size = followed.size;
  row.target = { displayPath: row.target.displayPath, targetKey: posixToUnc(distro, canonical) };
}

/**
 * Parse a batched stat record for a symlink's target, reading a malformed one
 * as "not followed" — the batched twin of the serial road, where a stat that
 * fails for any reason is caught and reads as a dangling link.
 *
 * @param payload - the record's payload.
 * @returns the stat row, or null when it will not parse.
 */
function followedOrNull(payload: Buffer): StatRow | null {
  try {
    return parseStatRecord(payload);
  } catch {
    return null;
  }
}

/**
 * One distro's filesystem face. Owns the agent round trips and the host-side
 * validation; the provider layers the fence on top.
 */
export class DistroFs {
  /** The resident in-distro agent. */
  declare agent: WslAgent;
  /** The pinned distro name, for UNC translation. */
  declare distro: string;

  /**
   * @param deps - the substrate's collaborators.
   */
  constructor({ agent, distro }: {
    /** The resident in-distro agent. */
    agent: WslAgent,
    /** The pinned distro name, for UNC translation. */
    distro: string,
  }) {
    this.agent = agent;
    this.distro = distro;
  }

  /**
   * Run one FS op, mapping an aborted request onto the structured code the
   * provider's callers expect. A mutation may name the agent that must run it
   * — the confined resident whose mount table matches the granted rights —
   * while reads ride the plain resident.
   *
   * @param op - the FS op name (`stat`, `lstat`, `realpath`, `list`, `read`, `write`).
   * @param args - the op's arguments, one wire line each.
   * @param signal - the caller's cancellation.
   * @param agent - the agent that must run the op; the plain resident by default.
   * @returns the op's result.
   */
  private async request(op: string, args: Array<string | Uint8Array>, signal: AbortSignal | undefined, agent: WslAgent = this.agent, timeoutMs = FS_OP_TIMEOUT_MS): Promise<AgentFsResult> {
    try {
      return await agent.fs({ op, args: args as string[], timeoutMs, signal });
    } catch (error) {
      if (signal?.aborted) {
        throw new FsCodedError(`${op === "write" ? "write" : "read"} aborted`, "FS_ABORTED", error instanceof Error ? error : undefined);
      }
      throw error;
    }
  }

  /**
   * Turn a failed op into the coded error, reading the agent's
   * `dsh-fs|<reason>|<b64 message>` line; a frame without one is a raw I/O
   * fault carrying whatever stderr the agent did produce. On a mutation
   * (write, delete, move), the kernel's read-only-bind denial is classified
   * as the sandbox refusal it is, mirroring the command path's denial
   * signatures.
   *
   * @param op - the failed op (`read`, `write`, `delete`, `move`, …).
   * @param result - the failed round trip's result.
   * @param displayPath - the caller-facing path for the message.
   * @returns the structured failure.
   */
  private fail(op: string, result: AgentFsResult, displayPath: string): FsCodedError {
    const text = result.stderr.toString("utf8");
    if (result.reason !== undefined) {
      const message = text.trim();
      if (MUTATION_OPS.has(op) && DENIAL_SIGNATURES.some((signature) => message.toLowerCase().includes(signature))) {
        return new FsCodedError(`cannot ${op} "${displayPath}": ${message}`, "FS_SANDBOX_DENIED");
      }
      return new FsCodedError(message, reasonToCode(result.reason, message));
    }
    const first = text.split("\n")[0] ?? "";
    if (first.startsWith("dsh-fs|")) {
      const [, reason, encoded] = first.split("|");
      const message = Buffer.from(encoded ?? "", "base64").toString("utf8");
      if (MUTATION_OPS.has(op) && DENIAL_SIGNATURES.some((signature) => message.toLowerCase().includes(signature))) {
        return new FsCodedError(`cannot ${op} "${displayPath}": ${message}`, "FS_SANDBOX_DENIED");
      }
      // `first` starts with "dsh-fs|", so the split always yields the reason slot.
      return new FsCodedError(message, reasonToCode(reason as string, message));
    }
    return new FsCodedError(`cannot ${op} "${displayPath}": ${text.trim() || "distro I/O failure"}`, "FS_IO_ERROR");
  }

  /**
   * Stat one Linux path, following or not. A missing path is `null`, exactly
   * like the peer's `probe`; everything else that is not found-class is a
   * structured failure.
   *
   * @param linuxPath - the path inside the distro.
   * @param options - the stat flavour.
   * @returns the stat row, or null when the path is absent.
   */
  async stat(linuxPath: string, { follow = true, signal }: { follow?: boolean, signal?: AbortSignal } = {}): Promise<StatRow | null> {
    throwIfAborted(signal, "stat");
    const result = await this.request(follow ? "stat" : "lstat", [linuxPath], signal);
    if (result.exitCode === 0) return parseStatRecord(result.stdout);
    const failure = this.fail("stat", result, linuxPath);
    if (failure.code === "FS_NOT_FOUND") return null;
    throw failure;
  }

  /**
   * The distro-side identity of one path: the strict realpath, or on a missing
   * target the nearest existing ancestor with the missing suffix — the peer's
   * `resolveLocalTarget`, run where the symlinks live.
   *
   * @param linuxPath - the absolute Linux path to resolve.
   * @param signal - cancels the round trip.
   * @returns the canonical Linux path.
   */
  async canonicalPath(linuxPath: string, signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal, "resolve");
    if (String(linuxPath).trim().length === 0) {
      throw new FsCodedError("file_path must be a non-empty string", "FS_NOT_FOUND");
    }
    const result = await this.request("realpath", [linuxPath], signal);
    if (result.exitCode !== 0) throw this.fail("resolve", result, linuxPath);
    return result.stdout.toString("utf8");
  }

  /**
   * Resolve one Linux path to the target shape the provider and tooling use:
   * the Linux spelling the model sees and the UNC identity the harness keys on.
   *
   * @param linuxPath - the absolute Linux path to resolve.
   * @param signal - cancels the round trip.
   * @returns the resolved target.
   */
  async resolveTarget(linuxPath: string, signal?: AbortSignal): Promise<{ displayPath: string, targetKey: string }> {
    const canonical = await this.canonicalPath(linuxPath, signal);
    return { displayPath: linuxPath, targetKey: posixToUnc(this.distro, canonical) };
  }

  /**
   * List one directory's direct children in name order — one `find` pass in
   * the distro, sorted and shaped host-side like the peer's `listDirectory`.
   * The wire type is the entry's own (lstat): a symlink child then gets one
   * follow-up stat (its target's version and size) plus a realpath (its
   * identity), and a dangling symlink degrades to the peer's `other` with no
   * version — exactly what the peer's null follow-probe produces. Those
   * follow-ups are collected first and sent together, one batched frame per
   * {@link LINKS_PER_BATCH} links: one at a time, a directory of 200 links
   * cost 400 sequential round trips and about half a second to expand in the
   * GUI file tree, where the same 400 operations in one frame took 5 ms.
   *
   * @param target - the resolved directory to list.
   * @param signal - aborts between children.
   * @returns the child rows, name-sorted.
   */
  async listChildren(target: ResolvedTarget, signal?: AbortSignal): Promise<ChildRow[]> {
    throwIfAborted(signal, "list");
    const starting = this.ensureStarted();
    if (starting !== undefined) await starting;
    const linuxDir = uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath;
    let listPayload: Buffer;
    if (this.supportsBatch()) {
      // Protocol 7: the stat and the list ride one FSB frame.
      const records = await this.batch([
        { op: "stat", args: [linuxDir] },
        { op: "list", args: [linuxDir] },
      ], signal);
      const statRecord = records[0];
      const listRecord = records[1];
      if (statRecord === undefined || !statRecord.ok) {
        if (statRecord !== undefined && !statRecord.ok && statRecord.reason !== "notfound") {
          throw new FsCodedError(statRecord.message, reasonToCode(statRecord.reason, statRecord.message));
        }
        throw new FsCodedError(`cannot list "${target.displayPath}": not found`, "FS_NOT_FOUND");
      }
      if (parseStatRecord(statRecord.payload).type !== "d") {
        throw new FsCodedError(`cannot list "${target.displayPath}": not a directory`, "FS_NOT_DIRECTORY");
      }
      if (listRecord === undefined || !listRecord.ok) {
        if (listRecord !== undefined && !listRecord.ok) throw new FsCodedError(listRecord.message, reasonToCode(listRecord.reason, listRecord.message));
        throw new FsCodedError(`cannot list "${target.displayPath}": distro I/O failure`, "FS_IO_ERROR");
      }
      listPayload = listRecord.payload;
    } else {
      const info = await this.stat(linuxDir, { signal });
      if (!info) throw new FsCodedError(`cannot list "${target.displayPath}": not found`, "FS_NOT_FOUND");
      if (info.type !== "d") throw new FsCodedError(`cannot list "${target.displayPath}": not a directory`, "FS_NOT_DIRECTORY");
      const result = await this.request("list", [linuxDir], signal);
      if (result.exitCode !== 0) throw this.fail("list", result, target.displayPath);
      listPayload = result.stdout;
    }
    const records = listPayload.toString("utf8").split("\0").filter((record) => record.length > 0);
    const entries: ChildRow[] = [];
    /** The symlink children, each with the index of its row in `entries`. */
    const links: Array<{ row: number, path: string }> = [];
    for (const record of records) {
      throwIfAborted(signal, "list");
      const fields = record.split("\t");
      const [wireType, sizeField, dev, ino, mtime, ctime] = fields;
      if (wireType === undefined || sizeField === undefined || dev === undefined || ino === undefined || mtime === undefined || ctime === undefined) {
        throw new FsCodedError(`malformed listing record: ${JSON.stringify(record)}`, "FS_IO_ERROR");
      }
      // Both agents canonicalize the listed directory before enumerating it,
      // so a record's path is `<canonical physical dir>/<name>` — never
      // prefixed by the caller's spelling (a symlink, `//`, or trailing `/`).
      // Slicing at `linuxDir.length` sheared names whenever the two prefixes
      // differed and minted a targetKey under the wrong directory, which then
      // missed `denyReads`. Take the name from the record's own last segment
      // and keep its canonical physical path as the child's path and key.
      const childPath = fields.slice(6).join("\t");
      const name = childPath.slice(childPath.lastIndexOf("/") + 1);
      const displayPath = childPath;
      if (wireType === "l") {
        // A link costs one stat plus one realpath, where the symlink actually
        // lives. Its row starts as the dangling shape and is filled in by
        // `followLinks` once every child has been read.
        links.push({ row: entries.length, path: childPath });
        entries.push({ name, type: "other", target: { displayPath, targetKey: posixToUnc(this.distro, childPath) } });
        continue;
      }
      // Every other entry: the record's own stat IS the follow stat.
      entries.push({
        name,
        type: wireType === "f" ? "file" : wireType === "d" ? "directory" : "other",
        target: { displayPath, targetKey: posixToUnc(this.distro, childPath) },
        version: versionOf({ dev, ino, size: sizeField, mtimeNs: nanoseconds(mtime), ctimeNs: nanoseconds(ctime) }),
        ...(wireType === "f" ? { size: Number(sizeField) } : {}),
      });
    }
    await this.followLinks(links, entries, signal);
    return entries.sort((left, right) => left.name.localeCompare(right.name));
  }

  /**
   * Give the listing's symlink children their targets' identity: the row's
   * type, version and size from a following stat, and its target key from the
   * realpath. A link whose target cannot be stat'ed — dangling, or a record
   * that will not parse — keeps the dangling shape the caller seeded.
   *
   * A batch-capable resident gets every follow-up in one frame per
   * {@link LINKS_PER_BATCH} links; anything else keeps the serial road of one
   * stat and one realpath per link, which is the only one it can serve.
   *
   * @param links - the symlink children, each with the index of its row.
   * @param entries - the rows, updated in place.
   * @param signal - aborts between frames.
   */
  private async followLinks(links: Array<{ row: number, path: string }>, entries: ChildRow[], signal: AbortSignal | undefined): Promise<void> {
    if (!this.supportsBatch()) {
      for (const link of links) {
        throwIfAborted(signal, "list");
        const followed = await this.stat(link.path, { signal }).catch(() => null);
        // The realpath is asked only of a link that could be followed, and its
        // failure is the listing's failure, exactly as before.
        if (followed) applyFollowed(entries[link.row], followed, await this.canonicalPath(link.path, signal), this.distro);
      }
      return;
    }
    for (let start = 0; start < links.length; start += LINKS_PER_BATCH) {
      throwIfAborted(signal, "list");
      const slice = links.slice(start, start + LINKS_PER_BATCH);
      const records = await this.batch(slice.flatMap((link) => [{ op: "stat", args: [link.path] }, { op: "realpath", args: [link.path] }]), signal);
      for (const [index, link] of slice.entries()) {
        const statRecord = records[2 * index];
        const realpathRecord = records[2 * index + 1];
        const followed = statRecord?.ok ? followedOrNull(statRecord.payload) : null;
        if (followed === null) continue;
        if (realpathRecord === undefined) throw new FsCodedError(`cannot resolve "${link.path}": distro I/O failure`, "FS_IO_ERROR");
        if (!realpathRecord.ok) throw new FsCodedError(realpathRecord.message, reasonToCode(realpathRecord.reason, realpathRecord.message));
        applyFollowed(entries[link.row], followed, realpathRecord.payload.toString("utf8"), this.distro);
      }
    }
  }

  /**
   * Stat the target as a regular file or refuse, mirroring the peer's
   * `statRegularFile` messages.
   *
   * @param target - the resolved file.
   * @param verb - the operation name for the messages.
   * @param signal - the caller's cancellation.
   * @returns the stat row of the regular file.
   */
  private async statRegularFile(target: ResolvedTarget, verb: string, signal: AbortSignal | undefined): Promise<StatRow> {
    throwIfAborted(signal, verb);
    const info = await this.stat(uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath, { signal });
    if (!info) throw new FsCodedError(`cannot ${verb} "${target.displayPath}": not found`, "FS_NOT_FOUND");
    if (info.type !== "f") throw new FsCodedError(`cannot ${verb} "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
    return info;
  }

  /**
   * Read the whole file's bytes through windowed frames.
   *
   * A window is never wider than one frame should be, cap or no cap: with a
   * finite cap the first request used to ask for `maxBytes + 1` bytes at
   * once, which cancelled the windowing — an edit's diff basis, bounded at
   * 10 MiB, arrived as one multi-megabyte frame however the unbounded read
   * was chunked.
   *
   * @param target - the resolved file.
   * @param signal - the caller's cancellation.
   * @param maxBytes - inclusive byte cap on the complete content.
   * @param first - the first window, already read by a caller that sent it
   *   ahead of the stat's answer ({@link readWholePipelined}); the loop then
   *   continues from its end.
   * @returns the file's bytes.
   */
  private async readWhole(target: ResolvedTarget, signal: AbortSignal | undefined, maxBytes = Number.MAX_SAFE_INTEGER, first?: { chunk: Buffer, window: number }, verb: "read" | "edit" = "read"): Promise<Buffer> {
    const linuxPath = uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath;
    const chunks: Buffer[] = [];
    let offset = 0;
    let chunk = first?.chunk;
    let window = first?.window ?? 0;
    for (;;) {
      if (chunk === undefined) {
        throwIfAborted(signal, verb);
        window = Math.min(FS_READ_CHUNK_BYTES, maxBytes - offset + 1);
        const result = await this.request("read", [linuxPath, String(offset), String(window)], signal);
        if (result.exitCode !== 0) throw this.fail(verb, result, target.displayPath);
        chunk = result.stdout;
      }
      if (chunk.length === 0) break;
      chunks.push(chunk);
      offset += chunk.length;
      if (offset > maxBytes) {
        throw new FsCodedError(`cannot ${verb} "${target.displayPath}": content exceeds the ${maxBytes}-byte limit`, "FS_TOO_LARGE");
      }
      // A short window is the end of the file.
      if (chunk.length < window) break;
      chunk = undefined;
    }
    return Buffer.concat(chunks, offset);
  }

  /**
   * Read a whole regular file's bytes, using the pipelined frame order when
   * the resident advertises concurrent frame dispatch.
   *
   * @param target - the resolved file.
   * @param signal - aborts the read.
   * @param verb - operation name for error and abort messages.
   * @returns the complete raw bytes.
   */
  private async readRawWhole(target: ResolvedTarget, signal: AbortSignal | undefined, verb: "read" | "edit"): Promise<Buffer> {
    const starting = this.ensureStarted();
    if (starting !== undefined) await starting;
    return this.supportsPipeline()
      ? this.readWholePipelined(target, signal, verb)
      : this.statThenReadWhole(target, signal, verb);
  }

  /**
   * Read a whole regular UTF-8 file, rejecting binaries and invalid UTF-8.
   *
   * @param target - the resolved file.
   * @param signal - aborts the read.
   * @returns the full decoded text, byte-for-byte.
   */
  async readWholeText(target: ResolvedTarget, signal?: AbortSignal): Promise<string> {
    const raw = await this.readRawWhole(target, signal, "read");
    if (raw.subarray(0, BINARY_SAMPLE_BYTES).includes(0)) {
      throw new FsCodedError(`cannot read "${target.displayPath}": binary file`, "FS_NOT_TEXT");
    }
    return decodeUtf8(raw, "read", target.displayPath);
  }

  /**
   * The single-frame fallback for {@link readWholeText}: one stat, then the
   * windowed read loop (a v6 peer).
   *
   * @param target - the resolved file.
   * @param signal - aborts the read.
   * @param verb - operation name for error and abort messages.
   * @returns the file's bytes.
   */
  private async statThenReadWhole(target: ResolvedTarget, signal: AbortSignal | undefined, verb: "read" | "edit" = "read"): Promise<Buffer> {
    await this.statRegularFile(target, verb, signal);
    return this.readWhole(target, signal, Number.MAX_SAFE_INTEGER, undefined, verb);
  }

  /**
   * The concurrent road for {@link readWholeText}: the stat and the first
   * read window go out together, each in its own frame, and neither answer
   * is awaited until both are written. Only a resident that advertises `conc`
   * takes this path; a serial resident gets {@link statThenReadWhole}, because
   * its host queue dispatches the next frame as soon as the stat answers —
   * before this method can observe a refusal and abort the queued read.
   *
   * They used to share one batched frame. That put the window's bytes
   * through base64 twice — once inside the batch's record and once around
   * the whole record stream — for a read of 1 MiB: 40 ms against 25 ms for
   * a plain read frame. Sending the two frames back to back keeps the one
   * host round trip without it: a concurrent resident runs them side by side.
   *
   * The stat is still judged first, and the first read carries the `regular`
   * hint so a concurrent agent refuses a FIFO or device node before opening
   * it. A target that is missing or not a regular file therefore refuses
   * through the stat's own failure and the read cannot block a worker.
   *
   * @param target - the resolved file.
   * @param signal - aborts the read.
   * @param verb - operation name for error and abort messages.
   * @returns the file's bytes.
   */
  private async readWholePipelined(target: ResolvedTarget, signal: AbortSignal | undefined, verb: "read" | "edit" = "read"): Promise<Buffer> {
    const linuxPath = uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath;
    throwIfAborted(signal, verb);
    // The stat decides whether the read may run. Its refusal aborts this
    // controller, so a serial resident drops the queued frame instead of
    // dispatching it after the refusal (a FIFO would block it until timeout).
    const readAbort = new AbortController();
    const forwardAbort = () => readAbort.abort(signal?.reason);
    if (signal?.aborted) readAbort.abort(signal.reason);
    else signal?.addEventListener("abort", forwardAbort, { once: true });
    const info = this.statRegularFile(target, verb, signal);
    const read = this.request("read", [linuxPath, "0", String(FS_READ_CHUNK_BYTES), "regular"], readAbort.signal);
    // The read's rejection must not go unhandled when the stat's refusal is
    // the one reported; the same settlement detaches the caller's listener.
    const cleanup = () => signal?.removeEventListener("abort", forwardAbort);
    read.then(cleanup, cleanup);
    read.catch(() => {});
    try {
      await info;
    } catch (error) {
      readAbort.abort(error);
      throw error;
    }
    const first = await read;
    if (first.exitCode !== 0) throw this.fail(verb, first, target.displayPath);
    return this.readWhole(target, signal, Number.MAX_SAFE_INTEGER, { chunk: first.stdout, window: FS_READ_CHUNK_BYTES }, verb);
  }

  /**
   * Read a whole regular file as raw bytes, bounded by `maxBytes`.
   *
   * @param target - the resolved file.
   * @param signal - aborts the read.
   * @param maxBytes - inclusive byte cap on the complete content.
   * @returns the full raw content, at most `maxBytes` long.
   */
  async readWholeBytes(target: ResolvedTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    const info = await this.statRegularFile(target, "read", signal);
    if (info.size > maxBytes) {
      throw new FsCodedError(`cannot read "${target.displayPath}": ${info.size} bytes exceeds the ${maxBytes}-byte limit`, "FS_TOO_LARGE");
    }
    return this.readWhole(target, signal, maxBytes);
  }

  /**
   * Read the bytes at `[offset, offset + length)` of a regular file. A window
   * at or past the end is empty.
   *
   * Windows wider than the native entry's read cap are chunked host-side: the
   * native `read` refuses a window over its allocation cap while the shell
   * entry streams any window, so forwarding `range.length` raw made the same
   * call answer differently per substrate — and an entry switch would turn a
   * succeeding read into a failure. A short chunk is the EOF signal and ends
   * the read, exactly as a short single window always has.
   *
   * @param target - the resolved file.
   * @param range - the byte window.
   * @param signal - aborts the read.
   * @returns the window's bytes.
   */
  async readByteWindow(target: ResolvedTarget, range: { offset: number, length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    await this.statRegularFile(target, "read", signal);
    if (range.length === 0) return new Uint8Array(0);
    const linuxPath = uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath;
    if (range.length <= FS_READ_WINDOW_MAX_BYTES) {
      const result = await this.request("read", [linuxPath, String(range.offset), String(range.length)], signal);
      if (result.exitCode !== 0) throw this.fail("read", result, target.displayPath);
      return result.stdout;
    }
    const parts: Buffer[] = [];
    let offset = range.offset;
    for (let remaining = range.length; remaining > 0;) {
      throwIfAborted(signal, "read");
      const window = Math.min(FS_READ_WINDOW_MAX_BYTES, remaining);
      const result = await this.request("read", [linuxPath, String(offset), String(window)], signal);
      if (result.exitCode !== 0) throw this.fail("read", result, target.displayPath);
      parts.push(result.stdout);
      if (result.stdout.length < window) break;
      offset += window;
      remaining -= window;
    }
    return Buffer.concat(parts);
  }

  /**
   * Stream a whole regular UTF-8 file as decoded text chunks — the binary
   * sample scan and cross-chunk decoding stay host-side, exactly the peer's.
   *
   * @param target - the resolved file.
   * @param signal - aborts the stream.
   * @returns decoded text chunks in file order.
   */
  async *streamWholeText(target: ResolvedTarget, signal?: AbortSignal): AsyncGenerator<string> {
    await this.statRegularFile(target, "read", signal);
    const linuxPath = uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let sampledBytes = 0;
    let offset = 0;
    const scanBinarySample = (chunk: Buffer) => {
      if (sampledBytes >= BINARY_SAMPLE_BYTES) return;
      const sample = chunk.subarray(0, Math.min(chunk.length, BINARY_SAMPLE_BYTES - sampledBytes));
      if (sample.includes(0)) throw new FsCodedError(`cannot read "${target.displayPath}": binary file`, "FS_NOT_TEXT");
      sampledBytes += sample.length;
    };
    for (;;) {
      throwIfAborted(signal, "read");
      const result = await this.request("read", [linuxPath, String(offset), String(FS_READ_CHUNK_BYTES)], signal);
      if (result.exitCode !== 0) throw this.fail("read", result, target.displayPath);
      const chunk = result.stdout;
      if (chunk.length === 0) break;
      scanBinarySample(chunk);
      yield decodeUtf8Stream(decoder, chunk, "read", target.displayPath);
      offset += chunk.length;
      if (chunk.length < FS_READ_CHUNK_BYTES) break;
    }
    yield decodeUtf8Stream(decoder, undefined, "read", target.displayPath);
  }

  /**
   * Publish `content` over `linuxPath` the POSIX way: the agent stages into a
   * private 0700 sibling, fsyncs, chmods, and renames — or hard links for a
   * guarded create. A `replace` publish carrying `expectedVersion` is
   * re-verified by the agent against a fresh stat before the rename. A change
   * after that check can still be overwritten by the rename.
   *
   * @param linuxPath - the target path inside the distro.
   * @param content - the full new content.
   * @param options - the publish options.
   * @returns resolves when the publish landed.
   */
  async writeFileAtomic(linuxPath: string, content: string | Uint8Array, { mode, createIfAbsent, expectedVersion, signal, agent }: {
    /**
     * The mode to publish (omitted keeps the temp's 0600 for a create; the
     * caller passes the incumbent's for an edit).
     */
    mode?: number,
    /**
     * Guarded-create intent: publish with a no-replace link carrying this
     * display path in errors.
     */
    createIfAbsent?: { displayPath: string },
    /**
     * The version string this write was based on (a stat-derived one);
     * re-verified distro-side before the rename.
     */
    expectedVersion?: string,
    /** Aborts the write. */
    signal?: AbortSignal,
    /**
     * The agent this mutation rides (the confined resident under a confined
     * policy).
     */
    agent?: WslAgent,
  } = {}): Promise<void> {
    throwIfAborted(signal, "write");
    const displayPath = createIfAbsent?.displayPath ?? linuxPath;
    const result = await this.request(
      "write",
      [
        linuxPath,
        mode === undefined ? "-" : (mode & 0o7777).toString(8),
        createIfAbsent ? "no-replace" : "replace",
        expectedVersion ?? "-",
        content,
      ],
      signal,
      agent,
      fsOpTimeoutMs(typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength),
    );
    if (result.exitCode === 0) return;
    const failure = this.fail("write", result, displayPath);
    if (failure.code !== "FS_NOT_OBSERVED") throw failure;
    // The guarded create hit an existing target: classify it the way the
    // peer's throwGuardedCreateFailure does — a non-regular incumbent is a
    // different refusal than an unread file.
    const incumbent = await this.stat(linuxPath, { follow: false, signal }).catch(() => null);
    if (incumbent && incumbent.type !== "f") {
      throw new FsCodedError(`cannot write "${displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE", failure);
    }
    throw new FsCodedError(`cannot overwrite existing "${displayPath}" without reading it first`, "FS_NOT_OBSERVED", failure);
  }

  /**
   * Make the transport's negotiated version and capabilities visible before a
   * capability-gated road chooses a frame shape. A cold agent reports version
   * 0 until HELLO; the first request starts it anyway, so starting here costs
   * nothing extra and lets the first read/list use the protocol-7 road.
   *
   * Test doubles that model only `fs`/`fsb` may omit `start`; the runtime guard
   * keeps those doubles valid while production always has the method.
   */
  private ensureStarted(): Promise<void> | void {
    // The unit suite's doubles model only the FS surface; this narrow type and
    // runtime guard keep them valid while production always carries the method.
    const start = (this.agent as Partial<Pick<WslAgent, "start">>).start;
    if (typeof start !== "function" || this.agent.protocolVersion > 0) return;
    return start.call(this.agent);
  }

  /**
   * Whether the resident accepts protocol-7 batch frames.
   *
   * @param agent - the agent to ask; the default resident by default.
   * @returns true when the negotiated version and capabilities allow FSB.
   */
  supportsBatch(agent: WslAgent = this.agent): boolean {
    return agent.protocolVersion >= 7 && agent.caps.has("batch");
  }

  /**
   * Whether the resident can run the stat and the first read window side by
   * side. Only `conc` proves that: a serial resident would dispatch the read
   * before the host could abort it on the stat's refusal.
   *
   * @param agent - the agent to ask; the default resident by default.
   * @returns true when the pipelined read road is safe.
   */
  supportsPipeline(agent: WslAgent = this.agent): boolean {
    return agent.protocolVersion >= 7 && agent.caps.has("conc");
  }

  /**
   * Whether the resident serves the protocol-7 destructive ops
   * (`delete`, `move`) and the structured FSERR channel.
   *
   * @param agent - the agent to ask; the default resident by default.
   * @returns true for a protocol-7 resident.
   */
  supportsDestructive(agent: WslAgent = this.agent): boolean {
    return agent.protocolVersion >= 7;
  }

  /**
   * Run one batched FS frame and parse its per-op records.
   *
   * @param ops - the ordered ops (`stat`, `list`, `read`, …).
   * @param signal - cancels the batch.
   * @param agent - the agent to run it on.
   * @returns one record per op, in order.
   */
  async batch(ops: Array<{ op: string, args: string[] }>, signal: AbortSignal | undefined, agent: WslAgent = this.agent): Promise<Array<{ ok: true, payload: Buffer } | { ok: false, reason: string, message: string }>> {
    let result;
    try {
      result = await agent.fsb({ ops, timeoutMs: FS_OP_TIMEOUT_MS, signal });
    } catch (error) {
      // The caller's cancellation is the batch's own to report, in the same
      // dialect as `request`: read as a substrate failure it would instead
      // look like the agent died.
      if (signal?.aborted) {
        throw new FsCodedError("batch aborted", "FS_ABORTED", error instanceof Error ? error : undefined);
      }
      throw error;
    }
    if (result.exitCode !== 0) throw this.fail("batch", result, ops.map((op) => op.op).join(","));
    const records: Array<{ ok: true, payload: Buffer } | { ok: false, reason: string, message: string }> = [];
    let expected = 1;
    for (const line of result.stdout.toString("utf8").split("\n")) {
      if (line.length === 0) continue;
      const bad = line.startsWith("BAD ");
      if (!bad && !line.startsWith("OK ")) continue;
      const bar = line.indexOf("|");
      const indexText = line.slice(bad ? 4 : 3, bar);
      const index = Number(indexText);
      if (bar < 0 || !Number.isInteger(index) || index !== expected) {
        throw new FsCodedError(
          `cannot run the batch (${ops.map((op) => op.op).join(",")}): record ${expected} was answered as "${line.slice(0, bar < 0 ? 40 : bar)}"`,
          "FS_IO_ERROR",
        );
      }
      const rest = line.slice(bar + 1);
      if (!bad) {
        records.push({ ok: true, payload: Buffer.from(rest, "base64") });
      } else {
        const [reason, message] = rest.split("|");
        records.push({ ok: false, reason: reason ?? "io", message: Buffer.from(message ?? "", "base64").toString("utf8") });
      }
      expected += 1;
    }
    if (records.length !== ops.length) {
      throw new FsCodedError(
        `cannot run the batch (${ops.map((op) => op.op).join(",")}): expected ${ops.length} records, got ${records.length} (truncated distro I/O failure)`,
        "FS_IO_ERROR",
      );
    }
    return records;
  }

  /**
   * Remove one regular file through the protocol-7 `delete` op, whose guards
   * mirror the peer's `requireFile`: a vanished file is stale, a non-regular
   * target its own refusal, an expected version re-verified distro-side.
   *
   * @param linuxPath - the resolved Linux path.
   * @param expectedVersion - the version the removal was based on.
   * @param signal - cancels the removal.
   * @param agent - the agent that must run it.
   * @returns resolves when the file is gone.
   */
  async removeFile(linuxPath: string, expectedVersion: string | undefined, signal: AbortSignal | undefined, agent: WslAgent = this.agent): Promise<void> {
    const result = await this.request("delete", [linuxPath, expectedVersion ?? "-"], signal, agent);
    if (result.exitCode === 0) return;
    throw this.fail("delete", result, linuxPath);
  }

  /**
   * Move one regular file through the protocol-7 `move` op: the destination
   * publishes through the write machinery's staging (atomic rename, or the
   * no-replace link for a guarded create), then the source is removed. A
   * destination that published while the source survived comes back as
   * `sourceFailure` — the peer's two-effect outcome.
   *
   * @param source - the resolved source path.
   * @param destination - the resolved destination path.
   * @param options - the destination mode, publish guard and version guards.
   * @param signal - cancels the move.
   * @param agent - the agent that must run it.
   * @returns the destination's fresh stat row and the source-removal outcome.
   */
  async moveAtomic(source: string, destination: string, options: {
    /** The mode to publish at the destination (the source's, in practice). */
    mode: number | undefined,
    /** `no-replace` for a guarded create, otherwise `replace`. */
    guard: "replace" | "no-replace",
    /** The source version the move was based on. */
    sourceVersion?: string,
    /** The destination version the move was based on. */
    destinationVersion?: string,
    /** The source size in bytes, when known, so the budget scales with the copy. */
    size?: number,
    /** Explicit budget override in ms; takes precedence over `size`. */
    timeoutMs?: number,
    signal?: AbortSignal,
    agent?: WslAgent,
  }): Promise<{ destination: StatRow, sourceFailure?: { reason: string, message: string } }> {
    const result = await this.request("move", [
      source,
      destination,
      options.mode === undefined ? "-" : (options.mode & 0o7777).toString(8),
      options.guard,
      options.sourceVersion ?? "-",
      options.destinationVersion ?? "-",
    ], options.signal, options.agent ?? this.agent, options.timeoutMs ?? fsOpTimeoutMs(options.size));
    if (result.exitCode !== 0) throw this.fail("move", result, source);
    const lines = result.stdout.toString("utf8").split("\n").filter((line) => line.length > 0);
    const statLine = lines[0] ?? "";
    const destinationRow = parseStatRecord(Buffer.from(statLine, "utf8"));
    const failureLine = lines.find((line) => line.startsWith("SRCFAIL|"));
    if (failureLine === undefined) return { destination: destinationRow };
    const [, reason, encoded] = failureLine.split("|");
    return {
      destination: destinationRow,
      sourceFailure: { reason: reason ?? "io", message: Buffer.from(encoded ?? "", "base64").toString("utf8") },
    };
  }

  /**
   * Read and decode a file for editing: LF-normalized content plus the style
   * to restore on write-back.
   *
   * @param target - the resolved file.
   * @param signal - aborts the read.
   * @returns the LF-normalized content and its line-ending style.
   */
  async readForEdit(target: ResolvedTarget, signal?: AbortSignal): Promise<{ content: string, lineEndings: "LF" | "CRLF" }> {
    const raw = await this.readRawWhole(target, signal, "edit");
    if (raw.includes(0)) {
      throw new FsCodedError(`cannot edit "${target.displayPath}": binary file`, "FS_NOT_TEXT");
    }
    const decoded = decodeUtf8(raw, "edit", target.displayPath);
    const lineEndings = detectLineEndings(decoded);
    return { content: normalizeLineEndings(decoded), lineEndings };
  }

  /**
   * Best-effort overwrite diff basis: `null` whenever the file cannot serve
   * one (binary, at/above the bound, vanished), so the write still succeeds
   * and presentation falls back to a whole-file diff.
   *
   * `known` is the stat the caller already made for its own guard: the write
   * paths read the target once for type, mode and version, and this basis
   * used to stat it a second time on every overwrite. The basis is best
   * effort, so judging the bound from that earlier row (and letting a raced
   * read degrade to null) is within its contract.
   *
   * @param target - the resolved file.
   * @param maxBytes - exclusive upper bound for the held basis.
   * @param signal - cancellation propagates, unlike I/O failure.
   * @param known - the caller's already-fetched stat row, or null when the
   *   target was known absent.
   * @returns the LF-normalized text, or null.
   */
  async readTextForDiff(target: ResolvedTarget, maxBytes: number, signal?: AbortSignal, known?: { type: string, size: number } | null): Promise<string | null> {
    throwIfAborted(signal, "read");
    try {
      const info = known === undefined
        ? await this.stat(uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath, { signal })
        : known;
      if (!info || info.type !== "f" || info.size >= maxBytes) return null;
      const raw = await this.readWhole(target, signal, maxBytes - 1);
      if (raw.includes(0)) return null;
      return normalizeLineEndings(decodeUtf8(raw, "read", target.displayPath));
    } catch (error) {
      if (error instanceof FsCodedError && error.code === "FS_ABORTED") throw error;
      return null;
    }
  }
}
