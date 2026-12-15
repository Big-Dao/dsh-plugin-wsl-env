/**
 * The agent-backed execution handle for the git-snapshot spawn.
 *
 * `workspace-changes`' `GitRunner` consumes a small slice of the subprocess
 * handle: `handle.done` for `{exitCode, signal}`, then
 * `handle.collected.stdout/stderr.readFrom(0)` for `{text, lossy}` — with
 * per-stream caps applied by the caller's `stdio` spec (a generous stdout
 * budget and a 16 KiB stderr tail). This module builds exactly that surface
 * around one resident-agent `exec`, so a distro snapshot pays the warm agent's
 * ~2 ms round trip per git call instead of the one-shot `wsl.exe`'s ~230 ms
 * process startup — measured 2026-11-01 on `ubuntu`; a full snapshot's 6-8
 * calls (plus per-file `cat-file`) used to spend over a second inside
 * `wsl.exe` alone.
 *
 * The caps map onto the agent's single per-request capture ceiling as the
 * larger of the two stream budgets; the reader then slices each stream to its
 * own budget and reports `lossy` from that slice, so the caller's contract
 * (per-stream cut flags) holds even though the wire carries one cap. A stream
 * is lossy when the agent cut it at the wire cap OR when it runs past its own
 * budget, and a cut keeps the TAIL — what the one-shot handle's own reader
 * keeps (an in-memory tail window), so the last line of a failure survives
 * on both transports. What the agent discarded is gone: the wire carries one
 * cap, so a stream with the smaller budget can be cut beyond recovery before
 * this reader sees it.
 *
 * Environment rides the agent's per-request `env` (an `env --` argv prefix —
 * no `SETENV` global pollution), holding only the translated `GIT_*` names:
 * the one-shot path forwards exactly those through `WSLENV`, and forwarding a
 * host `PATH` into the distro would be wrong, not just different.
 *
 * The agent being out is the fallback cue, exactly as `search-exec.ts`:
 * `spawnFallback` (the caller's one-shot `wsl.exe` handle) is consulted
 * lazily inside `done`, and from that point the facade proxies the delegate
 * verbatim unless its relay named a broken program or directory. Cancellation
 * shares one channel: the caller's `signal` and `kill()` abort the agent
 * exec, settling `done` as killed.
 *
 * ## Failure surfacing: a broken distro must not look like "no changes"
 *
 * `GitRunner` reads git's own exit codes and stderr; a rejection from
 * `handle.done` is an opaque snapshot failure the model cannot act on. The
 * agent's two local failures therefore become git's own dialect instead:
 *
 * - A `SpawnError` means the agent could not start the program. The native
 *   agent reports both a missing executable and a missing working directory
 *   that way, without naming either — so the synthesized message names both
 *   and the install remedy, at exit 127 (a shell's command-not-found; never
 *   `1`, which several git subcommands use for a normal negative answer, nor
 *   `128`, which `GitRunner` reads as "not a repository").
 * - A `CwdError` names the directory that could not be entered. It becomes
 *   git's fatal class — `fatal: cannot change to '<path>': No such file or
 *   directory` at exit 128 — which is exactly what `git -C <missing>` itself
 *   prints.
 *
 * Neither failure falls back to the one-shot path. A missing program would
 * only produce the relay's `execvpe(git) failed` at exit `1`, and a missing
 * directory is worse: `wsl.exe --cd` does not fail on it — it warns, runs in
 * `/`, and exits 0 — where `git` then answers "not a git repository", which
 * the snapshot reads as a clean, empty result. The one-shot delegate is
 * post-processed for both relay markers, so the agent being out cannot turn a
 * broken environment into a silent "no changes" either. Other failures still
 * propagate through `done` as rejections.
 *
 * A discovery call's absolute-path answer is translated on BOTH transports:
 * the one-shot delegate's stdout is taken over and passed through
 * `translateDiscoveryOutput` exactly as the agent's result is, so change
 * review sees the same UNC paths whether or not the resident is up.
 *
 * Pure shaping over injected collaborators, unit-testable without a distro.
 *
 * This is a TypeScript source built to `lib/git-exec.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/git-exec
 */

import { AgentUnavailableError, CwdError, SpawnError } from "./agent-errors.js";
import type { AgentExecRunner } from "./agent-exec.js";
import {
  collectedAgentExec,
  type CollectedRouteHandle,
  type CollectedStreamCaps,
} from "./collected-exec.js";
import { t } from "./messages.js";
import { translateDiscoveryOutput } from "./git-route.js";
import { execProgramFailure, workdirFailure } from "./wsl.js";

/**
 * The slice of the subprocess handle `GitRunner` consumes: settle on `done`,
 * then read the collected streams.
 */
export type GitExecutionHandle = CollectedRouteHandle;

/** The exit code a shell reports for a command it could not run. */
const COMMAND_NOT_FOUND_EXIT = 127;

/**
 * git's fatal-error exit code. A directory that cannot be entered is what
 * `git -C <missing>` itself reports this way, so the synthesized line speaks
 * git's own dialect rather than inventing a code.
 */
const GIT_FATAL_EXIT = 128;

/**
 * The stderr one snapshot settles with when its working directory is gone:
 * git's own fatal line, then the directory's remedy.
 *
 * @param linuxPath - the directory the agent could not enter.
 * @returns the stderr text.
 */
function workdirFailureText(linuxPath: string): string {
  return `fatal: cannot change to '${linuxPath}': No such file or directory\n${t("gitWorkdirMissing", { path: linuxPath })}`;
}

/**
 * Run one git command through the agent and present it as a git-snapshot
 * handle.
 *
 * @param object - the handle's collaborators.
 * @returns the snapshot handle (`done`, `collected`, `kill`).
 */
export function gitExecutionHandle({ agent, cwd, argv, env, stdin, caps, distro, discovery, signal, spawnFallback }: {
  /** The {@link WslAgent}-like runner; throws `AgentUnavailableError` when out. */
  agent: AgentExecRunner,
  /** The Linux working directory to snapshot from. */
  cwd: string,
  /** The distro-side argv (`git` and its arguments). */
  argv: string[],
  /**
   * The distro name; used by the discovery translation (absolute path lines
   * become `\\wsl.localhost\<distro><path>`) and by every failure's remedy.
   */
  distro: string,
  /**
   * True for a SENTINEL discovery call (`--show-toplevel` /
   * `--absolute-git-dir` / `--git-path` answered by the distro git): the
   * captured stdout's absolute Linux path lines are translated into UNC form
   * before the caller reads them. Snapshot calls leave this unset.
   */
  discovery?: boolean,
  /**
   * Per-request environment: the caller's entries with path-shaped values
   * translated into distro form. Empty entries are dropped; nothing but
   * `GIT_*` names should reach here.
   */
  env: Record<string, string>,
  /** The child's entire stdin, or undefined for an empty one. */
  stdin?: Uint8Array,
  /** Per-stream capture budgets from the caller's `stdio` spec. */
  caps: CollectedStreamCaps,
  /** The caller's cancellation (its own timeout races in through `AbortSignal.any`). */
  signal?: AbortSignal,
  /**
   * Builds the one-shot handle the facade delegates to when the agent is out;
   * called at most once, lazily.
   */
  spawnFallback: () => GitExecutionHandle,
}): GitExecutionHandle {
  return collectedAgentExec<GitExecutionHandle>({
    agent,
    cwd,
    argv,
    env,
    ...(stdin === undefined ? {} : { stdin }),
    maxOutputBytes: Math.max(caps.stdout, caps.stderr),
    caps,
    ...(signal === undefined ? {} : { signal }),
    spawnFallback,
    transformStdout: (buffer) => discovery === true ? translateDiscoveryOutput(distro, buffer) : buffer,
    onError(error, { fallback, settleFailure }) {
      if (error instanceof CwdError) {
        // The directory is gone: git's own fatal dialect, so the snapshot
        // reports the path instead of rejecting as a provider failure.
        return settleFailure(GIT_FATAL_EXIT, workdirFailureText(error.linuxPath));
      }
      if (error instanceof SpawnError) {
        // The agent could not start the program. The native agent reports
        // both a missing executable and a missing workdir this way, so the
        // message names both and the remedy makes it actionable.
        return settleFailure(COMMAND_NOT_FOUND_EXIT, t("gitProgramMissing", { distro, detail: error.message }));
      }
      if (error instanceof AgentUnavailableError) return fallback();
      throw error;
    },
    onDelegate(delegate, outcome, { settleFailure, adoptDelegate }) {
      if (outcome.exitCode === null) return outcome;
      const text = delegate.collected.stderr?.readFrom(0).text ?? "";
      const missingDir = workdirFailure("", text);
      if (missingDir !== undefined) return settleFailure(GIT_FATAL_EXIT, workdirFailureText(missingDir));
      const relayFailure = execProgramFailure("", text);
      if (relayFailure !== undefined) {
        return settleFailure(COMMAND_NOT_FOUND_EXIT, t("gitProgramMissing", { distro, detail: relayFailure }));
      }
      // A discovery call's Linux absolute paths must become UNC on the
      // one-shot transport too, or change review would depend on which
      // transport answered. Adopting the streams applies transformStdout and
      // carries the delegate's own per-stream lossy flags.
      if (discovery === true) adoptDelegate(delegate);
      return outcome;
    },
  });
}
