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

interface TurnState {
  turn: number;
  cwd: string;
  /** Native WSL cwd passed to the remote snapshot engine; the summary keeps the placeholder cwd for display mapping. */
  remoteCwd: string;
  recorder: RemoteChangeRecorder;
  baseline: Promise<RemoteGitSnapshot | undefined>;
  lastToolSeq: number;
  attemptedAfterSeq: number;
  lastSeq?: number;
  pendingBaseline?: { promise: Promise<RemoteGitSnapshot | undefined>; recorder: RemoteChangeRecorder };
}

interface SessionState {
  cwd: string;
  lifetime: AbortController;
  chain: Promise<void>;
  current: TurnState | undefined;
  records: Map<number, StoredRemoteRecord>;
  pendingBaselines: Set<{ promise: Promise<RemoteGitSnapshot | undefined>; recorder: RemoteChangeRecorder }>;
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
    }
    return new RemoteChangeRecorder(git);
  };

  const stateFor = (session: RemoteSessionLike): SessionState | undefined => {
    if (localized.has(session)) return undefined;
    let state = states.get(session);
    if (state !== undefined) return state;
    const cwd = String(session.header?.cwd ?? "");
    if (store.length === 0) return undefined;
    let mapped;
    try { mapped = mapRemoteWorkspaceLocalPathSync(store, cwd); } catch (error) { warn(error); return undefined; }
    if (mapped === undefined) return undefined;
    state = { cwd, lifetime: new AbortController(), chain: Promise.resolve(), current: undefined, records: new Map(), pendingBaselines: new Set() };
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
    void Promise.all([...state.records.values()].map((entry) =>
      entry.recorder.dispose(entry.record, lifetime.signal).catch(() => {})));
    for (const pending of state.pendingBaselines) {
      void pending.promise.then(async (baseline) => {
        if (baseline !== undefined) {
          await pending.recorder.dispose({ root: baseline.root, before: baseline, after: baseline, entries: [] }, lifetime.signal).catch(() => {});
        }
      });
    }
    state.pendingBaselines.clear();
    state.records.clear();
  };

  const record = async (session: RemoteSessionLike, state: SessionState, turn: TurnState): Promise<void> => {
    if (state.current !== turn || turn.lastToolSeq < 0 || turn.attemptedAfterSeq >= turn.lastToolSeq) return;
    turn.attemptedAfterSeq = turn.lastToolSeq;
    const before = await turn.baseline;
    if (turn.pendingBaseline !== undefined) state.pendingBaselines.delete(turn.pendingBaseline);
    if (before === undefined) { reportWorkspaceChangesDiagnostic(String(session.id), "record-skipped-no-baseline"); return; }
    reportWorkspaceChangesDiagnostic(String(session.id), "finish-starting");
    const signal = AbortSignal.any([lifetime.signal, state.lifetime.signal]);
    let finished;
    try { finished = await turn.recorder.finish(turn.remoteCwd, before, signal); }
    catch (error) {
      await turn.recorder.dispose({ root: before.root, before, after: before, entries: [] }, signal).catch(() => {});
      throw error;
    }
    const record: RemoteChangeRecord = finished;
    if (record.entries.length === 0 && turn.lastSeq === undefined) {
      await turn.recorder.dispose(record, signal).catch(() => {});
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
    if (previous !== undefined) await previous.recorder.dispose(previous.record, signal).catch(() => {});
    state.records.set(event.seq, { summary, record, root: record.root, entries: kept, recorder: turn.recorder });
    turn.lastSeq = event.seq;
  };

  ctx.on("session/event", (session, rawEvent) => {
    const event = rawEvent as unknown as { type: string; data?: { turn?: number; cwd?: unknown }; seq?: number };
    const owner = session as unknown as RemoteSessionLike;
    if (event.type === "workspace-root/change") {
      const state = states.get(owner);
      if (state !== undefined && typeof event.data?.cwd === "string") {
        let stillRemote = false;
        try { stillRemote = store.length > 0 && mapRemoteWorkspaceLocalPathSync(store, event.data.cwd) !== undefined; } catch { stillRemote = false; }
        if (stillRemote) { localized.delete(owner); state.cwd = event.data.cwd; }
        else { localized.add(owner); forget(owner); }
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
      const turn: TurnState = {
        turn: turnNumber,
        cwd,
        remoteCwd: mapped.cwd,
        recorder,
        baseline: Promise.resolve(undefined),
        lastToolSeq: -1,
        attemptedAfterSeq: -1,
      };
      turn.baseline = (async () => {
        try { const baseline = await recorder.begin(mapped.cwd, signal); reportWorkspaceChangesDiagnostic(String(owner.id), "baseline-ready"); return baseline; } catch (error) { reportWorkspaceChangesDiagnostic(String(owner.id), "baseline-failed", error instanceof Error ? error.message : String(error)); warn(error); return undefined; }
      })();
      turn.pendingBaseline = { promise: turn.baseline, recorder };
      state.pendingBaselines.add(turn.pendingBaseline);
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

  ctx.effect(() => async () => {
    lifetime.abort();
    for (const state of states.values()) state.lifetime.abort();
    states.clear();
    byId.clear();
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
  ctx.provide("workspaceChanges", service);
}
