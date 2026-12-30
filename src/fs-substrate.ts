/**
 * The agent-backed filesystem substrate: the provider-shaped operations the
 * model's file tools call, orchestrated over the distro's FS frames.
 *
 * This is the `ctx.fs` seam's mechanics for `substrate: "agent"` — resolve,
 * stat, reads, and the write/edit orchestration the host backend owns on a
 * share-backed session (probe, guards, diff basis, publication, outcome
 * shape), mirroring `@deepseek-ai/dsh-fs-local`'s `writeText` and `editText`
 * byte-for-byte in message and code. Two deliberate differences from the share
 * backend it replaces:
 *
 * 1. **The mutation guard survives to the write — per intent.** A guarded
 *    create publishes with the distro-side no-replace link, a real atomic
 *    primitive that refuses to replace. An overwrite or edit carries the
 *    version it was based on INTO the write op, and the agent re-verifies it
 *    with a fresh stat before the rename: an earlier conflicting write is
 *    refused with `FS_STALE_VERSION`. A writer between that stat and the
 *    rename can still be overwritten; only guarded create is atomic.
 * 2. A symlink needs no retry machinery: every identity is resolved where the
 *    symlinks live.
 *
 * Peer-free by construction: refusals are `FsCodedError`s from
 * `lib/fsio-text.js`, mapped onto the peer's `FsError` at the provider
 * boundary, so this module is unit-testable in a bare checkout against the
 * real agent script.
 *
 * This is a TypeScript source built to `lib/fs-substrate.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/fs-substrate
 */

import { applyHunks } from "@deepseek-ai/dsh-fs-patch";
import type { PatchHunk } from "@deepseek-ai/dsh-fs-patch";
import { reasonToCode, type ResolvedTarget } from "./fsio-agent.js";
import { applyLiteralEdit, FsCodedError, normalizeLineEndings, patchMismatchError, restoreLineEndings } from "./fsio-text.js";
import { DistroFs } from "./fsio-agent.js";
import { posixToUnc, uncToPosix } from "./paths.js";
import type { WslAgent } from "./agent.js";

/**
 * The provider's stat/lstat row, type-spelled the way the tool layer reads it.
 *
 * @param info - the distro stat row.
 * @returns the provider-shaped row.
 */
function toInfo({ version, type, size }: { version: string, type: string, size: number }): { version: string, type: string, size: number } {
  return {
    version,
    type: type === "f" ? "file" : type === "d" ? "directory" : type === "l" ? "symlink" : "other",
    size,
  };
}

/**
 * Validate the required full-file write options (`createMode` and optional
 * `expected` guard), mirroring upstream `@deepseek-ai/dsh-util-file-operations`.
 *
 * @param displayPath - caller-facing path used in the refusal message.
 * @param options - untrusted options argument received on `writeText` / `writeBytes`.
 * @returns validated creation mode and optional guard.
 */
function requireWriteOptions(
  displayPath: string,
  options: unknown,
): { createMode: number, expected?: { kind: "createIfAbsent" } | { kind: "replaceIfVersion", version: string } } {
  const invalid = () => new FsCodedError(
    `cannot write "${displayPath}": set createMode to an integer from 0o000 through 0o777 and put the write guard in options.expected`,
    "FS_INVALID_ARGUMENT",
  );
  if (typeof options !== "object" || options === null || Array.isArray(options) || !("createMode" in options)) {
    throw invalid();
  }
  const record = options as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "createMode" && key !== "expected")) throw invalid();
  const createMode = record.createMode;
  if (typeof createMode !== "number" || !Number.isInteger(createMode) || createMode < 0o000 || createMode > 0o777) {
    throw invalid();
  }
  const guard = "expected" in record ? record.expected : undefined;
  if (guard === undefined) return { createMode };
  if (typeof guard !== "object" || guard === null || Array.isArray(guard) || !("kind" in guard)) throw invalid();
  const guardRecord = guard as Record<string, unknown>;
  if (guardRecord.kind === "createIfAbsent" && Object.keys(guardRecord).length === 1) {
    return { createMode, expected: { kind: "createIfAbsent" } };
  }
  if (
    guardRecord.kind === "replaceIfVersion"
    && "version" in guardRecord
    && typeof guardRecord.version === "string"
    && Object.keys(guardRecord).length === 2
  ) {
    return { createMode, expected: { kind: "replaceIfVersion", version: guardRecord.version } };
  }
  throw invalid();
}

/**
 * One distro's provider-shaped filesystem face.
 */
export class AgentSubstrate {
  /** The pinned distro name, for UNC identity. */
  declare distro: string;
  /** The overwrite-diff bound, mirroring the provider config. */
  declare diffBasisMaxBytes: number;
  /** The resident in-distro agent reads ride. */
  declare agent: WslAgent;
  /** Stage-two routing: the agent a mutation must run on for the resolved policy, when wired. */
  declare agentFor: ((policy: { mode: string, workspaceRoot: string, sessionId?: string } | undefined) => Promise<WslAgent>) | undefined;
  /** The distro-side filesystem face. */
  declare fs: DistroFs;
  /** Per-targetKey tail promise: the host backend's mutation serialization. */
  declare locks: Map<string, Promise<void>>;

  /**
   * @param deps - the substrate's collaborators.
   */
  constructor({ agent, agentFor, distro, diffBasisMaxBytes = 10 * 1024 * 1024 }: {
    /** The resident in-distro agent reads ride. */
    agent: WslAgent,
    /** The pinned distro name, for UNC identity. */
    distro: string,
    /** The overwrite-diff bound, mirroring the provider config. */
    diffBasisMaxBytes?: number,
    /**
     * Stage-two routing: the agent a MUTATION must run on for this resolved
     * policy — the confined resident whose mount table matches the granted
     * rights. Omitted (or resolving to `deps.agent`) keeps every op on the
     * plain resident, which is stage one's posture.
     */
    agentFor?: (policy: { mode: string, workspaceRoot: string, sessionId?: string } | undefined) => Promise<WslAgent>,
  }) {
    this.distro = distro;
    this.diffBasisMaxBytes = diffBasisMaxBytes;
    this.agent = agent;
    this.agentFor = agentFor;
    this.fs = new DistroFs({ agent, distro });
    this.locks = new Map();
  }

  /**
   * The agent a mutation runs on under this resolved policy.
   *
   * @param policy - the resolved file-effect policy, or undefined when the
   *   caller pre-checked.
   * @returns the agent to publish through.
   */
  async mutationAgent(policy: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<WslAgent> {
    if (this.agentFor === undefined) return this.agent;
    return this.agentFor(policy);
  }

  /**
   * Run `op` with exclusive access to `targetKey` (FIFO per key).
   *
   * @template T
   * @param targetKey - the mutation's serialization key.
   * @param op - the exclusive section.
   * @returns the section's outcome.
   */
  async lock<T>(targetKey: string, op: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(targetKey) ?? Promise.resolve()).then(op, op);
    const tail = run.then(() => undefined, () => undefined);
    this.locks.set(targetKey, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(targetKey) === tail) this.locks.delete(targetKey);
    }
  }

  /**
   * The Linux path a resolved target names, falling back to its display.
   *
   * @param target - the resolved target.
   * @returns the Linux path to operate on.
   */
  linuxOf(target: ResolvedTarget): string {
    return uncToPosix(target.targetKey)?.linuxPath ?? target.displayPath;
  }

  /**
   * Resolve one absolute Linux path to the target shape the provider returns:
   * the canonical Linux spelling the model sees and the UNC identity the
   * harness keys on. Symlinks resolve here, where they live.
   *
   * @param linuxPath - the absolute Linux path to resolve.
   * @param signal - cancels the round trip.
   */
  async resolve(linuxPath: string, signal?: AbortSignal): Promise<{ displayPath: string, targetKey: string }> {
    const canonical = await this.fs.canonicalPath(linuxPath, signal);
    return { displayPath: canonical, targetKey: posixToUnc(this.distro, canonical) };
  }

  /**
   * Follow-stat one target; `undefined` when absent.
   *
   * @param target - the resolved target.
   * @param signal - cancels the round trip.
   */
  async stat(target: ResolvedTarget, signal?: AbortSignal): Promise<{ version: string, type: string, size: number } | undefined> {
    const info = await this.fs.stat(this.linuxOf(target), { signal });
    return info === null ? undefined : toInfo(info);
  }

  /**
   * No-follow stat one path; `undefined` when absent, `symlink` for a link.
   *
   * @param linuxPath - the absolute Linux path to inspect.
   * @param signal - cancels the round trip.
   */
  async lstat(linuxPath: string, signal?: AbortSignal): Promise<{ version: string, type: string, size: number } | undefined> {
    if (String(linuxPath).trim().length === 0) {
      throw new FsCodedError("file_path must be a non-empty string", "FS_NOT_FOUND");
    }
    const info = await this.fs.stat(linuxPath, { follow: false, signal });
    return info === null ? undefined : toInfo(info);
  }

  /**
   * Read a whole regular UTF-8 file.
   *
   * @param target - the resolved target.
   * @param signal - aborts the read.
   * @returns the full decoded text.
   */
  async readText(target: ResolvedTarget, signal?: AbortSignal): Promise<string> {
    return this.fs.readWholeText(target, signal);
  }

  /**
   * Stream a whole regular UTF-8 file as decoded chunks.
   *
   * @param target - the resolved target.
   * @param signal - aborts the stream.
   * @returns the chunk stream.
   */
  async streamText(target: ResolvedTarget, signal?: AbortSignal): Promise<AsyncGenerator<string>> {
    return this.fs.streamWholeText(target, signal);
  }

  /**
   * Read a whole regular file as raw bytes, bounded.
   *
   * @param target - the resolved target.
   * @param signal - aborts the read.
   * @param maxBytes - inclusive byte cap.
   * @returns the bytes.
   */
  async readBytes(target: ResolvedTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return this.fs.readWholeBytes(target, signal, maxBytes);
  }

  /**
   * Read one byte window of a regular file.
   *
   * @param target - the resolved target.
   * @param range - the window.
   * @param signal - aborts the read.
   * @returns the window's bytes.
   */
  async readByteRange(target: ResolvedTarget, range: { offset: number, length: number }, signal?: AbortSignal): Promise<Uint8Array> {
    return this.fs.readByteWindow(target, range, signal);
  }

  /**
   * List one directory's direct children.
   *
   * @param target - the resolved directory.
   * @param signal - aborts between children.
   */
  async listDir(target: ResolvedTarget, signal?: AbortSignal): Promise<Array<{ name: string, type: string, target: { displayPath: string, targetKey: string }, version?: string, size?: number }>> {
    return this.fs.listChildren(target, signal);
  }

  /**
   * Write a whole text file with the host backend's orchestration: probe,
   * guard, best-effort diff basis, atomic publication, outcome shape. The
   * guard is FORWARDED — a guarded create publishes with the distro-side
   * no-replace link (atomic), and a `replaceIfVersion` write carries its
   * version into the op, where the agent re-verifies it before
   * the rename and refuses with `FS_STALE_VERSION` on a mismatch.
   *
   * @param target - the resolved target.
   * @param content - the full new file content.
   * @param options - creation mode for new files and optional write guard.
   * @param signal - cancels the write.
   * @param policy - the resolved policy this write was fenced with; selects
   *   the confined resident when stage-two routing is wired.
   */
  async writeText(target: ResolvedTarget, content: string, options: { createMode: number, expected?: { kind: string, version?: string } }, signal?: AbortSignal, policy?: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<{ operation: string, version: string, before: string | null, after: string }> {
    const validated = requireWriteOptions(target.displayPath, options);
    const expected = validated.expected;
    const mutationAgent = await this.mutationAgent(policy);
    return this.lock(target.targetKey, async () => {
      const linuxPath = this.linuxOf(target);
      const existing = await this.fs.stat(linuxPath, { signal });
      if (existing && existing.type !== "f") {
        throw new FsCodedError(`cannot write "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      }
      if (expected?.kind === "replaceIfVersion") {
        if (!existing) throw new FsCodedError(`cannot write "${target.displayPath}": file no longer exists`, "FS_STALE_VERSION");
        if (existing.version !== expected.version) {
          throw new FsCodedError(`cannot write "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
        }
      } else if (expected?.kind === "createIfAbsent" && existing) {
        throw new FsCodedError(`cannot overwrite existing "${target.displayPath}" without reading it first`, "FS_NOT_OBSERVED");
      }
      const before =
        existing !== null && Buffer.byteLength(content, "utf8") < this.diffBasisMaxBytes
          ? await this.fs.readTextForDiff(target, this.diffBasisMaxBytes, signal, existing)
          : null;
      await this.fs.writeFileAtomic(linuxPath, content, {
        mode: existing ? existing.mode & 0o777 : undefined,
        createMode: existing ? undefined : validated.createMode,
        createIfAbsent: expected?.kind === "createIfAbsent" ? { displayPath: target.displayPath } : undefined,
        expectedVersion: expected?.kind === "replaceIfVersion" ? expected.version : undefined,
        signal,
        agent: mutationAgent,
      });
      const after = await this.fs.stat(linuxPath, { signal });
      return {
        operation: existing ? "update" : "create",
        version: after ? after.version : `missing:${target.targetKey}`,
        before,
        after: normalizeLineEndings(content),
      };
    });
  }

  /**
   * Write a whole file from exact bytes with the host backend's orchestration:
   * probe, guard, atomic publication, outcome shape — no decoding, no diff
   * basis, no line-ending normalization. The guard is FORWARDED the same way
   * `writeText` forwards it: a guarded create publishes with the distro-side
   * no-replace link, and a `replaceIfVersion` write carries its version into
   * the op, where the agent re-verifies it before the rename and refuses with
   * `FS_STALE_VERSION` on a mismatch.
   *
   * @param target - the resolved target.
   * @param data - the exact bytes to store.
   * @param options - creation mode for new files and optional write guard.
   * @param signal - cancels the write.
   * @param policy - the resolved policy this write was fenced with; selects
   *   the confined resident when stage-two routing is wired.
   */
  async writeBytes(target: ResolvedTarget, data: Uint8Array, options: { createMode: number, expected?: { kind: string, version?: string } }, signal?: AbortSignal, policy?: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<{ operation: string, version: string }> {
    const validated = requireWriteOptions(target.displayPath, options);
    const expected = validated.expected;
    const mutationAgent = await this.mutationAgent(policy);
    return this.lock(target.targetKey, async () => {
      const linuxPath = this.linuxOf(target);
      const existing = await this.fs.stat(linuxPath, { signal });
      if (existing && existing.type !== "f") {
        throw new FsCodedError(`cannot write "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      }
      if (expected?.kind === "replaceIfVersion") {
        if (!existing) throw new FsCodedError(`cannot write "${target.displayPath}": file no longer exists`, "FS_STALE_VERSION");
        if (existing.version !== expected.version) {
          throw new FsCodedError(`cannot write "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
        }
      } else if (expected?.kind === "createIfAbsent" && existing) {
        throw new FsCodedError(`cannot overwrite existing "${target.displayPath}" without reading it first`, "FS_NOT_OBSERVED");
      }
      await this.fs.writeFileAtomic(linuxPath, data, {
        mode: existing ? existing.mode & 0o777 : undefined,
        createMode: existing ? undefined : validated.createMode,
        createIfAbsent: expected?.kind === "createIfAbsent" ? { displayPath: target.displayPath } : undefined,
        expectedVersion: expected?.kind === "replaceIfVersion" ? expected.version : undefined,
        signal,
        agent: mutationAgent,
      });
      const after = await this.fs.stat(linuxPath, { signal });
      return {
        operation: existing ? "update" : "create",
        version: after ? after.version : `missing:${target.targetKey}`,
      };
    });
  }

  /**
   * Edit a text file with the host backend's orchestration: probe, version
   * guard, LF-normalized read, literal replacement, line-ending restore,
   * atomic publication, outcome shape. The version the edit was based on
   * rides the write op and is re-verified distro-side before the
   * rename, narrowing but not eliminating the concurrent-write race.
   *
   * @param target - the resolved target.
   * @param edit - the literal request.
   * @param expected - the version guard.
   * @param signal - cancels the edit.
   * @param policy - the resolved policy this edit was fenced with; selects
   *   the confined resident when stage-two routing is wired.
   */
  async editText(target: ResolvedTarget, edit: { oldString: string, newString: string, replaceAll?: boolean }, expected: { version: string } | undefined, signal?: AbortSignal, policy?: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<{ version: string, before: string, after: string }> {
    const mutationAgent = await this.mutationAgent(policy);
    return this.lock(target.targetKey, async () => {
      const linuxPath = this.linuxOf(target);
      const existing = await this.fs.stat(linuxPath, { signal });
      if (!existing) {
        throw new FsCodedError(`cannot edit "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      }
      if (existing.type !== "f") {
        throw new FsCodedError(`cannot edit "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      }
      if (expected && existing.version !== expected.version) {
        throw new FsCodedError(`cannot edit "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      }
      const original = await this.fs.readForEdit(target, signal);
      const edited = applyLiteralEdit(original.content, edit.oldString, edit.newString, edit.replaceAll, target.displayPath);
      const content = restoreLineEndings(edited.content, original.lineEndings);
      await this.fs.writeFileAtomic(linuxPath, content, { mode: existing.mode, expectedVersion: existing.version, signal, agent: mutationAgent });
      const after = await this.fs.stat(linuxPath, { signal });
      return {
        version: after ? after.version : `missing:${target.targetKey}`,
        before: original.content,
        after: edited.content,
      };
    });
  }

  /**
   * Apply parsed hunks to a text file (protocol 7): the peer's `patchText`
   * semantics, using the peer's own `applyHunks` for matching and its exact
   * `FS_PATCH_MISMATCH` dialect, then the same guarded atomic publication a
   * write takes. The hunks travel in-process; the distro sees one read and
   * one guarded replace.
   *
   * @param target - the resolved regular file.
   * @param hunks - ordered hunks from the caller's patch parse.
   * @param expected - the version the patch was based on.
   * @param signal - cancels the patch.
   * @param policy - the resolved policy this patch was fenced with.
   * @returns the pre/post text and the published version.
   */
  async patchText(target: ResolvedTarget, hunks: readonly PatchHunk[], expected: { version: string } | undefined, signal?: AbortSignal, policy?: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<{ version: string, before: string, after: string }> {
    const mutationAgent = await this.mutationAgent(policy);
    return this.lock(target.targetKey, async () => {
      const linuxPath = this.linuxOf(target);
      const existing = await this.fs.stat(linuxPath, { signal });
      if (!existing) throw new FsCodedError(`cannot patch "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      if (existing.type !== "f") throw new FsCodedError(`cannot patch "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      if (expected && existing.version !== expected.version) {
        throw new FsCodedError(`cannot patch "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      }
      const original = await this.fs.readForEdit(target, signal);
      const result = applyHunks(original.content, hunks);
      if (!result.ok) {
        throw patchMismatchError(target.displayPath, result.failure);
      }
      const content = restoreLineEndings(result.after, original.lineEndings);
      await this.fs.writeFileAtomic(linuxPath, content, { mode: existing.mode, expectedVersion: existing.version, signal, agent: mutationAgent });
      const after = await this.fs.stat(linuxPath, { signal });
      return {
        version: after ? after.version : `missing:${target.targetKey}`,
        before: original.content,
        after: result.after,
      };
    });
  }

  /**
   * Remove one regular file (protocol 7), mirroring the peer's
   * `deleteFile`: missing/stale/mismatched targets refuse, the read-basis is
   * best effort and bounded by `diffBasisMaxBytes`, and the removal itself is
   * re-guarded distro-side by the expected version.
   *
   * @param target - the resolved file.
   * @param expected - the version the removal was based on.
   * @param signal - cancels the removal.
   * @param policy - the resolved policy this removal was fenced with.
   * @returns the bounded pre-removal text basis.
   */
  async deleteFile(target: ResolvedTarget, expected: { version: string } | undefined, signal?: AbortSignal, policy?: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<{ before: string | null }> {
    const mutationAgent = await this.mutationAgent(policy);
    await mutationAgent.start();
    return this.lock(target.targetKey, async () => {
      const linuxPath = this.linuxOf(target);
      const existing = await this.fs.stat(linuxPath, { signal });
      if (!existing) throw new FsCodedError(`cannot delete "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      if (existing.type !== "f") throw new FsCodedError(`cannot delete "${target.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      if (expected && existing.version !== expected.version) {
        throw new FsCodedError(`cannot delete "${target.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      }
      const before = await this.fs.readTextForDiff(target, this.diffBasisMaxBytes, signal, existing);
      // Guard the removal with the version this delete was actually based on,
      // even when the caller passed no explicit expected version: the stat
      // just above is still the read-basis, and the agent re-verifies it
      // before unlinking. Passing `-` there left an unguarded delete racing
      // any writer between that stat and the unlink.
      await this.fs.removeFile(linuxPath, existing.version, signal, mutationAgent);
      return { before };
    });
  }

  /**
   * Move a regular file (protocol 7), mirroring the peer's `moveFile`: the
   * source passes `requireFile`, the destination `writeTarget`, an optional
   * hunk set transforms the text on the way, and the two effects (publish,
   * remove) are reported separately — a destination that landed while the
   * source survived returns `sourceDeleted: false` plus the failure.
   *
   * @param source - the resolved source.
   * @param destination - the resolved destination.
   * @param options - the hunks and the source/destination guards.
   * @param signal - cancels before publication.
   * @param policy - the resolved policy both paths run under.
   * @returns the bounded source basis and the destination outcome.
   */
  async moveFile(source: ResolvedTarget, destination: ResolvedTarget, options: {
    hunks?: readonly PatchHunk[],
    expectedSource?: { version: string },
    expectedDestination?: { kind: string, version?: string },
  }, signal?: AbortSignal, policy?: { mode: string, workspaceRoot: string, sessionId?: string } | undefined): Promise<{
    sourceBefore: string | null,
    sourceDeleted: boolean,
    sourceFailure?: { code: string, message: string },
    destination: { operation: string, version: string, before: string | null, after: string },
  }> {
    if (source.targetKey === destination.targetKey) {
      throw new FsCodedError(`cannot move "${source.displayPath}" to itself`, "FS_SAME_TARGET");
    }
    const mutationAgent = await this.mutationAgent(policy);
    await mutationAgent.start();
    const keys = [source.targetKey, destination.targetKey].sort();
    return this.lock(keys[0] as string, () => this.lock(keys[1] as string, async () => {
      const sourcePath = this.linuxOf(source);
      const destinationPath = this.linuxOf(destination);
      const sourceInfo = await this.fs.stat(sourcePath, { signal });
      if (!sourceInfo) throw new FsCodedError(`cannot move "${source.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      if (sourceInfo.type !== "f") throw new FsCodedError(`cannot move "${source.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      if (options.expectedSource && sourceInfo.version !== options.expectedSource.version) {
        throw new FsCodedError(`cannot move "${source.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
      }
      const destinationExisting = await this.fs.stat(destinationPath, { signal });
      if (destinationExisting && destinationExisting.type !== "f") {
        throw new FsCodedError(`cannot write "${destination.displayPath}": not a regular file`, "FS_NOT_REGULAR_FILE");
      }
      if (options.expectedDestination?.kind === "replaceIfVersion") {
        if (!destinationExisting) throw new FsCodedError(`cannot write "${destination.displayPath}": file no longer exists`, "FS_STALE_VERSION");
        if (destinationExisting.version !== options.expectedDestination.version) {
          throw new FsCodedError(`cannot write "${destination.displayPath}": file changed since it was read`, "FS_STALE_VERSION");
        }
      } else if (options.expectedDestination?.kind === "createIfAbsent" && destinationExisting) {
        throw new FsCodedError(`cannot overwrite existing "${destination.displayPath}" without reading it first`, "FS_NOT_OBSERVED");
      }
      const original = await this.fs.readForEdit(source, signal);
      let after = original.content;
      let content = original.content;
      if (options.hunks !== undefined) {
        const patched = applyHunks(original.content, options.hunks);
        if (!patched.ok) {
          throw patchMismatchError(source.displayPath, patched.failure);
        }
        after = patched.after;
        content = restoreLineEndings(after, original.lineEndings);
      }
      const destinationBefore = destinationExisting !== null && Buffer.byteLength(content, "utf8") < this.diffBasisMaxBytes
        ? await this.fs.readTextForDiff(destination, this.diffBasisMaxBytes, signal, destinationExisting)
        : null;
      // A hunk set transforms the text on the way, so the agent cannot copy
      // the source bytes: publish the patched content through the guarded
      // write, then remove the source (the two effects stay separate).
      let destinationRow: { version: string };
      let sourceFailure: { code?: string, reason?: string, message: string } | undefined;
      if (options.hunks !== undefined) {
        await this.fs.writeFileAtomic(destinationPath, content, {
          mode: sourceInfo.mode,
          createIfAbsent: options.expectedDestination?.kind === "createIfAbsent" ? { displayPath: destination.displayPath } : undefined,
          expectedVersion: options.expectedDestination?.kind === "replaceIfVersion" ? options.expectedDestination.version : undefined,
          signal,
          agent: mutationAgent,
        });
        const published = await this.fs.stat(destinationPath, { signal });
        destinationRow = { version: published ? published.version : `missing:${destination.targetKey}` };
        try {
          await this.fs.removeFile(sourcePath, sourceInfo.version, signal, mutationAgent);
        } catch (error) {
          // Preserve the source-delete refusal (stale, permission, sandbox
          // denial, abort, …) instead of flattening every non-stale failure
          // into a generic I/O error.
          sourceFailure = {
            ...(error instanceof FsCodedError ? { code: error.code } : {}),
            message: error instanceof Error ? error.message : String(error),
          };
        }
      } else {
        const moved = await this.fs.moveAtomic(sourcePath, destinationPath, {
          mode: sourceInfo.mode,
          guard: options.expectedDestination?.kind === "createIfAbsent" ? "no-replace" : "replace",
          sourceVersion: sourceInfo.version,
          destinationVersion: options.expectedDestination?.kind === "replaceIfVersion" ? options.expectedDestination.version : undefined,
          size: sourceInfo.size,
          signal,
          agent: mutationAgent,
        });
        destinationRow = { version: moved.destination.version };
        sourceFailure = moved.sourceFailure;
      }
      const destinationOutcome = {
        operation: destinationExisting ? "update" : "create",
        version: destinationRow.version,
        before: destinationBefore,
        after: normalizeLineEndings(after),
      };
      const sourceBefore = Buffer.byteLength(original.content, "utf8") < this.diffBasisMaxBytes ? original.content : null;
      if (sourceFailure !== undefined) {
        const code = sourceFailure.code
          ?? reasonToCode(sourceFailure.reason ?? "io", sourceFailure.message);
        return {
          sourceBefore,
          destination: destinationOutcome,
          sourceDeleted: false,
          sourceFailure: { code, message: sourceFailure.message },
        };
      }
      return { sourceBefore, destination: destinationOutcome, sourceDeleted: true };
    }));
  }
}
