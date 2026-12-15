/**
 * The agent-backed execution handle for the file-search spawn.
 *
 * `dsh-tool-fs-search` consumes a deliberately small slice of the subprocess
 * handle: it awaits `handle.done` for `{exitCode, signal}`, then reads
 * `handle.collected.stdout/stderr.readFrom(0)` — nothing else. This module
 * builds exactly that surface around one resident-agent `exec`, so a distro
 * search pays one round trip on the warm agent (~10 ms) instead of a one-shot
 * `wsl.exe` spawn (~400 ms of process startup for a few ms of rg).
 *
 * The agent being out is not an error condition here — it is the fallback
 * cue. `spawnFallback` (the shipped one-shot handle the caller builds) is
 * consulted lazily inside `done`. Cancellation shares one channel: the
 * caller's `signal` and `kill()` abort the agent exec, which settles `done`
 * as killed (`{exitCode: null, signal: "SIGTERM"}`) — the same shape the
 * one-shot path reports for a killed search.
 *
 * ## Failure surfacing: the tool must read rg's own failure, not a provider blow-up
 *
 * rg's exit codes are a contract the tool reads: `1` is "no matches", `2` is
 * "rg itself failed", and anything else is a provider-class failure. A distro
 * without ripgrep is the common, actionable failure — `docs/LIMITATIONS.md`
 * promises it surfaces as exit 127 with the bootstrap remedy — so this module
 * turns the agent's two local failures into that shape instead of rejecting
 * `done` (which the tool renders as an opaque "ripgrep provider failure", with
 * no program name and no remedy):
 *
 * - A `SpawnError` means the agent could not start the program. The native
 *   agent reports both a missing executable and a missing working directory
 *   that way, without naming either, so the synthesized message names both
 *   possibilities and the install remedy; the exit code is 127.
 * - A `CwdError` names the directory that could not be entered. It is
 *   synthesized as rg's own error exit code (`2`) with relay-shaped text —
 *   never `1`, which the tool would read as "no matches" and report as an
 *   empty success.
 *
 * Neither failure falls back to the one-shot path. A missing program would
 * only produce the relay's `execvpe(rg) failed` at exit `1` (again the
 * "no matches" dialect), and a missing directory is worse: `wsl.exe --cd`
 * does not fail on it — it warns, runs the command in `/`, and exits 0. The
 * shell executor can afford the one-shot retry because it decorates the
 * result with its workdir verdict; this handle has no such decoration point.
 * Everything else — a genuine agent failure that is not `AgentUnavailableError`
 * — still propagates through `done` as a rejection.
 *
 * The agent's capture cap is the tool's raw-output budget. A stream the
 * agent cut there is reported `lossy`, exactly as the one-shot delegate's
 * own reader reports it — the cut leaves the stream at exactly the budget,
 * so a length cannot show it, and a result read as whole was missing every
 * match past the cap.
 *
 * The one-shot delegate is post-processed the same way, because the agent
 * being out must not change what a broken environment looks like: a missing
 * program's `execvpe(rg) failed` line (exit 1) becomes the same 127, and the
 * relay's `chdir(...) failed` warning — which `wsl.exe` writes while it runs
 * the search in `/` and exits 0/1 — becomes the same explicit directory
 * failure instead of a silent wrong-directory result.
 *
 * ## The deny guard: refused, excluded, or untouched — never unchecked
 *
 * The search runs on the plain resident, which no sandbox profile masks, so a
 * `denyReads` list needs its own check here. With one configured, `guard` runs
 * before anything else in `done` (`lib/search-deny.js`). A refusal settles
 * the way rg's own failure does — exit `2` with the reason on stderr, never
 * `1` — so the tool reports a failure that carries the reason to the model: a
 * target that is a listed path, a target no exclude could be written for, or
 * a list that could not be checked. An excluding verdict replaces the argv
 * on BOTH transports: the resident runs it, and the one-shot fallback is
 * handed the same one, because the agent being out must not widen what a
 * search can see. An empty list mounts no guard, and this handle then
 * behaves exactly as documented above.
 *
 * Pure shaping over injected collaborators, so the handle semantics are
 * unit-testable without a distro.
 *
 * This is a TypeScript source built to `lib/search-exec.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and `pnpm test`
 * fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/search-exec
 */

import { AgentUnavailableError, CwdError, SpawnError } from "./agent-errors.js";
import type { AgentExecRunner } from "./agent-exec.js";
import {
  collectedAgentExec,
  type CollectedRouteHandle,
} from "./collected-exec.js";
import { execProgramFailure, workdirFailure } from "./wsl.js";
import { t } from "./messages.js";
import type { SearchDenyVerdict } from "./search-deny.js";

/** The program the search spawn runs, when the caller's argv does not say. */
const SEARCH_PROGRAM = "rg";

/**
 * The exit code the synthesized results use for a failed search. `2` is rg's
 * own error code: `1` belongs to "no matches", which the tool renders as an
 * empty result rather than a failure.
 */
const SEARCH_ERROR_EXIT = 2;

/** The exit code a shell reports for a command it could not run. */
const COMMAND_NOT_FOUND_EXIT = 127;

/**
 * The slice of the subprocess handle the file-search tool consumes
 * (`dsh-tool-fs-search` `runRipgrep`): settle on `done`, then read the
 * collected streams. Nothing else of the handle is contract.
 */
export type SearchExecutionHandle = CollectedRouteHandle;

/**
 * The synthesized failure one search settles with when the program could not
 * start: rg's error dialect is not available, so the message carries both
 * plausible causes (a missing program and a missing directory) and the
 * install remedy the docs promise.
 *
 * @param object - the failure facts.
 * @returns the stderr text.
 */
function programFailureText({ program, distro, detail }: { program: string, distro: string, detail: string }): string {
  return t("searchProgramMissing", { program, distro, detail });
}

/**
 * The relay-shaped stderr one search settles with when its working directory
 * is gone — the same line the typed `CwdError` carries into a shell command's
 * synthesized result, plus the directory's own remedy.
 *
 * @param linuxPath - the directory the agent could not enter.
 * @returns the stderr text.
 */
function workdirFailureText(linuxPath: string): string {
  return `<3>WSL: CreateProcessCommon: chdir(${linuxPath}) failed: No such file or directory\n${t("searchWorkdirMissing", { path: linuxPath })}`;
}

/**
 * The model-facing reason of a guard's refusal: a target that is a listed
 * path, a target no exclude could be written for, or a list that could not be
 * checked. Each names what happened and the step that helps; none offers a
 * wider permission mode, which is not the remedy for an operator's list.
 *
 * @param verdict - the guard's refusal.
 * @param distro - the distro the search runs in.
 * @returns the stderr text.
 */
function guardRefusalText(verdict: Extract<SearchDenyVerdict, { refuse: string }>, distro: string): string {
  if (verdict.refuse === "denied") return t("searchPathDenied", { path: verdict.path });
  if (verdict.refuse === "spelling") return t("searchPathUnenforceable", { path: verdict.path });
  return t("searchDenyUnresolved", { distro, detail: verdict.detail });
}

/**
 * Run one search command through the agent and present it as a search handle.
 *
 * @param object - the handle's collaborators.
 * @returns the search handle (`done`, `collected`, `kill`).
 */
export function searchExecutionHandle({ agent, cwd, argv, distro, maxOutputBytes = 0, signal, guard, spawnFallback }: {
  /**
   * The {@link WslAgent}-like runner: `exec` accepting
   * `{cwd, argv, maxOutputBytes, signal}` and resolving
   * `{exitCode, stdout, stderr}`; throws `AgentUnavailableError` when out.
   */
  agent: AgentExecRunner,
  /** The Linux working directory to search from. */
  cwd: string,
  /** The distro-side argv (`rg` and its arguments). */
  argv: string[],
  /**
   * The distro name, for the failures' remedies and the relay
   * post-processing. The synthesized text names the distro so the model can
   * relay an install command without another probe.
   */
  distro: string,
  /**
   * Per-stream capture ceiling the agent enforces; the tool's own raw-output
   * budget rides here.
   */
  maxOutputBytes?: number,
  /** The caller's cancellation. */
  signal?: AbortSignal,
  /**
   * The denyReads check that runs before anything else in `done` (see
   * `lib/search-deny.js`): it refuses the search, or hands back the argv to
   * run — the caller's own when nothing is listed. Absent for an empty list,
   * so a profile without `denyReads` pays no probe and no round trip.
   */
  guard?: (signal: AbortSignal) => Promise<SearchDenyVerdict>,
  /**
   * Builds the one-shot handle the facade delegates to when the agent is out;
   * called at most once, lazily, with the argv the search is running — the
   * guarded one when a guard rewrote it, so the fallback never searches more
   * than the resident would have.
   */
  spawnFallback: (argv: string[]) => SearchExecutionHandle,
}): SearchExecutionHandle {
  const program = argv[0] ?? SEARCH_PROGRAM;
  return collectedAgentExec<SearchExecutionHandle>({
    agent,
    cwd,
    argv,
    maxOutputBytes,
    ...(signal === undefined ? {} : { signal }),
    spawnFallback,
    ...(guard === undefined ? {} : {
      async prepare(execSignal, { settleFailure }) {
        // The deny check comes first: a refused search must not reach the
        // resident, and an excluding one changes what both transports run. A
        // search that is already cancelled skips the guard entirely (the
        // shared lifecycle checks the signal before prepare). Check it again
        // after the guard before settling a refusal, so cancellation never
        // leaves refusal text for a caller that reads the streams.
        const verdict = await guard(execSignal);
        if (execSignal.aborted) return;
        if ("refuse" in verdict) return { outcome: settleFailure(SEARCH_ERROR_EXIT, guardRefusalText(verdict, distro)) };
        return { argv: verdict.argv };
      },
    }),
    onError(error, { fallback, settleFailure }) {
      if (error instanceof CwdError) {
        // The directory is gone. Synthesize rg's own error code with the
        // relay-shaped line, so the tool reports a failure that names the
        // path instead of rejecting as a provider failure.
        return settleFailure(SEARCH_ERROR_EXIT, workdirFailureText(error.linuxPath));
      }
      if (error instanceof SpawnError) {
        // The agent could not start the program. The native agent reports
        // both a missing executable and a missing workdir this way, so the
        // message names both and the remedy makes it actionable.
        return settleFailure(COMMAND_NOT_FOUND_EXIT, programFailureText({ program, distro, detail: error.message }));
      }
      if (error instanceof AgentUnavailableError) return fallback();
      throw error;
    },
    onDelegate(delegate, outcome, { settleFailure }) {
      if (outcome.exitCode === null) return outcome;
      const text = delegate.collected.stderr?.readFrom(0).text ?? "";
      // `wsl.exe --cd <missing>` warns, then runs the command in `/` and exits
      // 0/1 — a silent wrong-directory search. The relay warning is the only
      // evidence, so it becomes the same explicit failure the agent's CwdError
      // produces.
      const missingDir = workdirFailure("", text);
      if (missingDir !== undefined) return settleFailure(SEARCH_ERROR_EXIT, workdirFailureText(missingDir));
      // A missing program surfaces as `execvpe(rg) failed` at exit 1 — the
      // tool's no-matches dialect. Translate it into the documented 127.
      const relayFailure = execProgramFailure("", text);
      if (relayFailure !== undefined) {
        return settleFailure(COMMAND_NOT_FOUND_EXIT, programFailureText({ program, distro, detail: relayFailure }));
      }
      return outcome;
    },
  });
}
