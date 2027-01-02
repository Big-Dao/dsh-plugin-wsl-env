/**
 * Plugin-owned workspaceChanges replacement (authorized rc.4 extension).
 *
 * Local and Layer A sessions stay on the upstream recorder: this row calls
 * upstream's apply() on a proxy that captures its provided service instead of
 * registering it. Remote-workspace placeholder sessions are recorded with the
 * WSL-hosted RemoteChangeRecorder, then both services are merged under the
 * single `workspaceChanges` name.
 *
 * @module dsh-plugin-wsl-env/workspace-changes-wsl
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import * as upstream from "@deepseek-ai/dsh-workspace-changes";
import type { WorkspaceChanges, WorkspaceChangesSummary, WorkspaceFileDiff } from "@deepseek-ai/dsh-workspace-changes/types";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import { RemoteGitSnapshots, type RemoteGitSnapshot } from "./remote-git.js";
import { RemoteChangeRecorder, type RemoteChangeEntry, type RemoteChangeRecord } from "./remote-changes.js";
import { mapRemoteWorkspaceLocalPathSync } from "./remote-workspace-files.js";
import { resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { mountTakeover } from "./service-takeover.js";
import { reportWorkspaceChangesDiagnostic } from "./environment-wsl-core.js";

/** Upstream config plus the placeholder store whose sessions use remote recording. */
export interface Config extends upstream.Config {
  remoteWorkspaceStore: string;
}

interface StoredRemoteRecord {
  summary: WorkspaceChangesSummary;
  record: RemoteChangeRecord;
  root: string;
  entries: RemoteChangeEntry[];
  recorder: RemoteChangeRecorder;
}

/**
 * One turn's baseline snapshot and its release lifecycle. Entries stay tracked
 * in {@link SessionState.baselines} until disposed, failed or owned by a stored
 * record, so neither session disposal nor a superseding turn can lose track of
 * a scratch directory whose `begin()` is still in flight.
 */
interface BaselineEntry {
  promise: Promise<RemoteGitSnapshot | undefined>;
  recorder: RemoteChangeRecorder;
  released: boolean;
  settled: boolean;
  snapshot?: RemoteGitSnapshot;
}

interface TurnState {
  turn: number;
  cwd: string;
  /** Native WSL cwd passed to the remote snapshot engine; the summary keeps the placeholder cwd for display mapping. */
  remoteCwd: string;
  recorder: RemoteChangeRecorder;
  baseline: Promise<RemoteGitSnapshot | undefined>;
  baselineEntry: BaselineEntry;
  lastToolSeq: number;
  attemptedAfterSeq: number;
  lastSeq?: number;
}

interface SessionState {
  cwd: string;
  lifetime: AbortController;
  chain: Promise<void>;
  current: TurnState | undefined;
  records: Map<number, StoredRemoteRecord>;
  baselines: Set<BaselineEntry>;
}

interface RemoteSessionLike {
  id: unknown;
  header?: { cwd?: unknown };
  append(type: "workspace/changes", data: { turn: number }): { seq: number };
}

/** Stable Loader identity. */
export const name = "workspace-changes-wsl";
export const inject: string[] = [];
export const Config: z<Config> = z.intersect([
  upstream.Config,
  z.object({ remoteWorkspaceStore: z.string().default("") }),
]);

/**
 * @param ctx - root context.
 * @param config - upstream limits plus the remote placeholder store.
 */
export function apply(ctx: Context, config: Config): void {
  let local: WorkspaceChanges | undefined;
  const capture = new Proxy(ctx, {
    get(target, property) {
      if (property === "provide") {
        return (key: string, value: unknown) => {
          if (key === "workspaceChanges") { local = value as WorkspaceChanges; return; }
          return Reflect.apply(target.provide as (...args: unknown[]) => unknown, target, [key, value]);
        };
      }
      // The row declares no inject list so it can mount in minimal
      // compositions; upstream handlers close over this proxy and access
      // `ctx.fs`/`ctx.subprocess`. Read those through the sanctioned get(),
      // which also works without Cordis inject declarations.
      if (property === "fs" || property === "subprocess") {
        const service = target.get(property);
        if (service !== undefined) return service;
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  upstream.apply(capture, config as upstream.Config);

  const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  const lifetime = new AbortController();
  const states = new Map<object, SessionState>();
  const byId = new Map<string, SessionState>();
  const localized = new WeakSet<object>();
  const gitByHost = new Map<string, RemoteGitSnapshots>();
  const sweptHosts = new Set<string>();
  const warn = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    reportWorkspaceChangesDiagnostic("global", "error", message);
    ctx.logger?.warn?.(`workspace-changes-wsl: ${message}`);
  };

  const recorderFor = (host: string): RemoteChangeRecorder | undefined => {
    const registry = ctx.get("execHosts") as Pick<ExecHostRegistry, "define" | "handle"> | undefined;
    if (registry === undefined) { reportWorkspaceChangesDiagnostic("global", "execHosts-unavailable"); return undefined; }
    let git = gitByHost.get(host);
    if (git === undefined) {
      git = new RemoteGitSnapshots(registry, host);
      gitByHost.set(host, git);
      if (!sweptHosts.has(host)) {
        sweptHosts.add(host);
        const sweepSignal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
        void git.sweepOrphans({ keep: [...retainedScratches()] }, sweepSignal).then(() => undefined, () => undefined);
      }
    }
    return new RemoteChangeRecorder(git);
  };

  /** In-flight and completed scratch removals, deduplicated per scratch path. */
  const scratchDisposals = new Map<string, Promise<void>>();

  /**
   * Scratch paths still referenced by live state: every retained record's
   * before/after snapshots and every unreleased turn baseline. Disposal skips
   * every path in this set so `rm -rf` never removes a snapshot still in use.
   */
  const retainedScratches = (omit?: { state: SessionState; record: StoredRemoteRecord }, extraKeep: readonly string[] = []): Set<string> => {
    const keep = new Set<string>(extraKeep);
    for (const sessionState of states.values()) {
      for (const stored of sessionState.records.values()) {
        if (omit !== undefined && omit.state === sessionState && omit.record === stored) continue;
        keep.add(stored.record.before.scratch);
        keep.add(stored.record.after.scratch);
      }
      for (const entry of sessionState.baselines) {
        if (!entry.released && entry.snapshot !== undefined) keep.add(entry.snapshot.scratch);
      }
    }
    return keep;
  };

  /**
   * Best-effort parallel `rm -rf` of candidate snapshots that nothing live
   * retains. Every removal uses a fresh short-timeout signal so an aborted turn
   * or session signal can never cancel cleanup. Never rejects.
   */
  const disposeUnretained = (
    candidates: ReadonlyArray<{ recorder: RemoteChangeRecorder; snapshot: RemoteGitSnapshot }>,
    options?: { omit?: { state: SessionState; record: StoredRemoteRecord }; extraKeep?: readonly string[] },
  ): Promise<void> => {
    const keep = retainedScratches(options?.omit, options?.extraKeep ?? []);
    const seen = new Set<string>();
    const running: Array<Promise<void>> = [];
    for (const candidate of candidates) {
      const scratch = candidate.snapshot.scratch;
      if (seen.has(scratch) || keep.has(scratch) || scratchDisposals.has(scratch)) continue;
      seen.add(scratch);
      const snapshot = candidate.snapshot;
      const done = candidate.recorder
        .dispose({ root: snapshot.root, before: snapshot, after: snapshot, entries: [] }, AbortSignal.timeout(5_000))
        .then(() => undefined, () => undefined);
      scratchDisposals.set(scratch, done);
      running.push(done);
    }
    return Promise.all(running).then(() => undefined, () => undefined);
  };

  /** Dispose released baselines that no live record or unreleased baseline retains. */
  const flushReleasedBaselines = (sessionState: SessionState): void => {
    const candidates: Array<{ recorder: RemoteChangeRecorder; snapshot: RemoteGitSnapshot }> = [];
    for (const entry of sessionState.baselines) {
      if (!entry.released || !entry.settled) continue;
      if (entry.snapshot !== undefined) candidates.push({ recorder: entry.recorder, snapshot: entry.snapshot });
    }
    if (candidates.length > 0) void disposeUnretained(candidates).catch(() => {});
    for (const entry of [...sessionState.baselines]) {
      if (entry.released && entry.settled) sessionState.baselines.delete(entry);
    }
  };

  const stateFor = (session: RemoteSessionLike): SessionState | undefined => {
    if (localized.has(session)) return undefined;
    let state = states.get(session);
    if (state !== undefined) return state;
    const wd = ctx.get("workingDirectory") as { get?: (target: unknown) => string | undefined } | undefined;
    let liveCwd: string | undefined;
    try { liveCwd = wd?.get?.(session); } catch { liveCwd = undefined; }
    const cwd = typeof liveCwd === "string" && liveCwd.length > 0 ? liveCwd : String(session.header?.cwd ?? "");
    if (store.length === 0) return undefined;
    let mapped;
    try { mapped = mapRemoteWorkspaceLocalPathSync(store, cwd); } catch (error) { warn(error); return undefined; }
    if (mapped === undefined) return undefined;
    state = { cwd, lifetime: new AbortController(), chain: Promise.resolve(), current: undefined, records: new Map(), baselines: new Set() };
    states.set(session, state);
    byId.set(String(session.id), state);
    reportWorkspaceChangesDiagnostic(String(session.id), "state-created", `host=${mapped.host}`);
    return state;
  };

  const enqueue = (state: SessionState, task: () => Promise<void>): Promise<void> => {
    state.chain = state.chain.then(task, task).catch(warn);
    return state.chain;
  };

  const forget = (owner: RemoteSessionLike): void => {
    const state = states.get(owner);
    if (state === undefined) return;
    states.delete(owner);
    byId.delete(String(owner.id));
    state.lifetime.abort();
    state.current = undefined;
    const candidates: Array<{ recorder: RemoteChangeRecorder; snapshot: RemoteGitSnapshot }> = [];
    for (const entry of state.records.values()) {
      candidates.push({ recorder: entry.recorder, snapshot: entry.record.before }, { recorder: entry.recorder, snapshot: entry.record.after });
    }
    state.records.clear();
    for (const entry of state.baselines) {
      entry.released = true;
      if (entry.snapshot !== undefined) {
        candidates.push({ recorder: entry.recorder, snapshot: entry.snapshot });
      } else if (!entry.settled) {
        const settled = Promise.all([state.chain, entry.promise]).then(async ([, baseline]) => {
          if (baseline !== undefined) await disposeUnretained([{ recorder: entry.recorder, snapshot: baseline }]);
        });
        void settled.then(() => undefined, () => undefined).catch(() => {});
      }
    }
    state.baselines.clear();
    void disposeUnretained(candidates).catch(() => {});
  };

  const record = async (session: RemoteSessionLike, state: SessionState, turn: TurnState): Promise<void> => {
    if (state.current !== turn || turn.baselineEntry.released) return;
    if (turn.lastToolSeq < 0) {
      // A turn without tool calls never diffs, so its baseline scratch would
      // otherwise sit in /tmp until the whole session is disposed.
      turn.baselineEntry.released = true;
      flushReleasedBaselines(state);
      return;
    }
    if (turn.attemptedAfterSeq >= turn.lastToolSeq) return;
    turn.attemptedAfterSeq = turn.lastToolSeq;
    const before = await turn.baseline;
    if (before === undefined) {
      turn.baselineEntry.released = true;
      flushReleasedBaselines(state);
      reportWorkspaceChangesDiagnostic(String(session.id), "record-skipped-no-baseline");
      return;
    }
    reportWorkspaceChangesDiagnostic(String(session.id), "finish-starting");
    const signal = AbortSignal.any([lifetime.signal, state.lifetime.signal]);
    let finished;
    try { finished = await turn.recorder.finish(turn.remoteCwd, before, signal); }
    catch (error) {
      if (signal.aborted) {
        turn.baselineEntry.released = true;
        await disposeUnretained([{ recorder: turn.recorder, snapshot: before }]);
        flushReleasedBaselines(state);
      }
      throw error;
    }
    const record: RemoteChangeRecord = finished;
    if (signal.aborted) {
      turn.baselineEntry.released = true;
      await disposeUnretained([{ recorder: turn.recorder, snapshot: record.before }, { recorder: turn.recorder, snapshot: record.after }]);
      flushReleasedBaselines(state);
      return;
    }
    if (record.entries.length === 0 && turn.lastSeq === undefined) {
      await disposeUnretained([{ recorder: turn.recorder, snapshot: record.before }, { recorder: turn.recorder, snapshot: record.after }]);
      return;
    }
    const kept = record.entries.slice(0, config.maxFiles);
    const event = session.append("workspace/changes", { turn: turn.turn });
    reportWorkspaceChangesDiagnostic(String(session.id), "record-appended", record.entries.length);
    const files: WorkspaceChangesSummary["files"] = kept.map((entry) => ({
      path: entry.path,
      display: entry.path,
      added: entry.binary ? 0 : entry.added,
      deleted: entry.binary ? 0 : entry.deleted,
      ...(entry.binary ? { binary: true } : {}),
    }));
    const summary: WorkspaceChangesSummary = {
      turn: turn.turn,
      cwd: turn.cwd,
      files,
      total: record.entries.length,
      added: files.reduce((sum, file) => sum + file.added, 0),
      deleted: files.reduce((sum, file) => sum + file.deleted, 0),
      snapshot: { before: record.before.tree, after: record.after.tree },
    };
    const previous = turn.lastSeq === undefined ? undefined : state.records.get(turn.lastSeq);
    state.records.set(event.seq, { summary, record, root: record.root, entries: kept, recorder: turn.recorder });
    turn.lastSeq = event.seq;
    if (previous !== undefined) {
      await disposeUnretained(
        [{ recorder: previous.recorder, snapshot: previous.record.before }, { recorder: previous.recorder, snapshot: previous.record.after }],
        { omit: { state, record: previous }, extraKeep: [record.before.scratch, record.after.scratch] },
      );
    }
  };

  ctx.on("session/event", (session, rawEvent) => {
    const event = rawEvent as unknown as { type: string; data?: { turn?: number; cwd?: unknown }; seq?: number };
    const owner = session as unknown as RemoteSessionLike;
    if (event.type === "workspace-root/change") {
      if (typeof event.data?.cwd === "string") {
        let stillRemote = false;
        try { stillRemote = store.length > 0 && mapRemoteWorkspaceLocalPathSync(store, event.data.cwd) !== undefined; } catch { stillRemote = false; }
        const state = states.get(owner);
        if (stillRemote) {
          localized.delete(owner);
          const targetState = state ?? stateFor(owner);
          if (targetState !== undefined) targetState.cwd = event.data.cwd;
        } else if (state !== undefined) {
          localized.add(owner);
          forget(owner);
        }
      }
      return;
    }
    if (event.type === "tool/result") {
      const turn = states.get(owner)?.current;
      if (turn !== undefined && event.data?.turn === turn.turn) turn.lastToolSeq = Number(event.seq ?? -1);
      return;
    }
    if (event.type === "turn/start") {
      const turnNumber = event.data?.turn;
      if (typeof turnNumber !== "number") return;
      reportWorkspaceChangesDiagnostic(String(owner.id), "turn-start-seen");
      const state = stateFor(owner);
      const cwd = state?.cwd ?? String(owner.header?.cwd ?? "");
      if (state === undefined || store.length === 0) { reportWorkspaceChangesDiagnostic(String(owner.id), "state-unavailable"); return; }
      let mapped;
      try { mapped = mapRemoteWorkspaceLocalPathSync(store, cwd); } catch (error) { warn(error); return; }
      if (mapped === undefined) return;
      const recorder = recorderFor(mapped.host);
      if (recorder === undefined) { reportWorkspaceChangesDiagnostic(String(owner.id), "record-created", `host=${mapped.host}`); warn("execHosts is unavailable for a remote workspace turn"); return; }
      reportWorkspaceChangesDiagnostic(String(owner.id), "baseline-starting", `host=${mapped.host}`);
      const signal = AbortSignal.any([lifetime.signal, state.lifetime.signal]);
      const baselineEntry: BaselineEntry = { promise: Promise.resolve(undefined), recorder, released: false, settled: false };
      const baselinePromise = (async () => {
        try {
          const baseline = await recorder.begin(mapped.remotePath, signal);
          baselineEntry.snapshot = baseline;
          reportWorkspaceChangesDiagnostic(String(owner.id), "baseline-ready");
          return baseline;
        } catch (error) {
          reportWorkspaceChangesDiagnostic(String(owner.id), "baseline-failed", error instanceof Error ? error.message : String(error));
          warn(error);
          return undefined;
        } finally {
          baselineEntry.settled = true;
        }
      })();
      baselineEntry.promise = baselinePromise;
      const turn: TurnState = {
        turn: turnNumber,
        cwd,
        remoteCwd: mapped.remotePath,
        recorder,
        baseline: baselinePromise,
        baselineEntry,
        lastToolSeq: -1,
        attemptedAfterSeq: -1,
      };
      state.baselines.add(baselineEntry);
      // A turn that ends before its baseline finishes must still release the
      // scratch once `begin()` resolves. Run on the session chain so an older
      // in-flight record never loses its baseline mid-diff.
      void baselinePromise.then(() => {
        if (baselineEntry.released) void enqueue(state, async () => { flushReleasedBaselines(state); });
      }, () => {});
      const previousTurn = state.current;
      if (previousTurn !== undefined) {
        previousTurn.baselineEntry.released = true;
        void enqueue(state, async () => { flushReleasedBaselines(state); });
      }
      state.current = turn;
      return;
    }
    if (event.type === "turn/end") {
      const state = states.get(owner);
      const current = state?.current;
      if (state !== undefined && current !== undefined && current.turn === event.data?.turn) {
        void enqueue(state, () => record(owner, state, current));
      }
    }
  });

  ctx.on("agent/turn-stopping", async ({ agent, turn }) => {
    const owner = agent.session as unknown as RemoteSessionLike;
    const state = states.get(owner);
    const current = state?.current;
    if (state !== undefined && current !== undefined && current.turn === turn) {
      await enqueue(state, () => record(owner, state, current));
    }
  });

  ctx.on("session/disposed", (session) => {
    const owner = session as unknown as RemoteSessionLike;
    forget(owner);
  });

  ctx.effect(() => () => {
    const candidates: Array<{ recorder: RemoteChangeRecorder; snapshot: RemoteGitSnapshot }> = [];
    lifetime.abort();
    for (const state of states.values()) {
      state.lifetime.abort();
      state.current = undefined;
      for (const entry of state.records.values()) {
        candidates.push({ recorder: entry.recorder, snapshot: entry.record.before }, { recorder: entry.recorder, snapshot: entry.record.after });
      }
      for (const entry of state.baselines) {
        entry.released = true;
        if (entry.snapshot !== undefined) {
          candidates.push({ recorder: entry.recorder, snapshot: entry.snapshot });
        } else if (!entry.settled) {
          void entry.promise.then((baseline) => baseline === undefined
            ? undefined
            : disposeUnretained([{ recorder: entry.recorder, snapshot: baseline }]), () => {}).then(() => undefined, () => undefined).catch(() => {});
        }
      }
      state.records.clear();
      state.baselines.clear();
    }
    states.clear();
    byId.clear();
    void Promise.allSettled([disposeUnretained(candidates)]).then(() => undefined, () => undefined).catch(() => {});
  }, "workspace-changes-wsl lifetime");

  const service: WorkspaceChanges = {
    summary: (sessionId, seq) => local?.summary(sessionId, seq) ?? byId.get(String(sessionId))?.records.get(seq)?.summary,
    async diff(sessionId, seq, index, signal): Promise<WorkspaceFileDiff | undefined> {
      const entry = byId.get(String(sessionId))?.records.get(seq);
      if (entry === undefined) return local?.diff(sessionId, seq, index, signal);
      const changed = entry.entries[index];
      if (changed === undefined) return undefined;
      return entry.recorder.diff(entry.root, entry.record, changed, {
        maxBytes: config.maxFileBytes,
        diffTimeoutMs: config.diffTimeoutMs,
        signal: AbortSignal.any([signal, lifetime.signal]),
      });
    },
  };
  // Same-name deferred registration on live bundle toggle: an outgoing provider
  // (upstream `workspace-changes` re-enabled during disable) can still hold the
  // name while this row mounts; the row stays ACTIVE and takes over on release.
  mountTakeover(ctx, "workspaceChanges", () => {
    ctx.provide("workspaceChanges", service);
  });
}
