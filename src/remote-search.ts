/**
 * SubprocessHandle adapter for workspace-files searches in remote WSL
 * workspaces. The official search service still spawns packaged ripgrep via
 * `ctx.subprocess`; this handle runs `rg` inside the registered execution
 * host and exposes its collected result through the streaming handle surface
 * the search consumer reads.
 *
 * @module dsh-plugin-wsl-env/remote-search
 */

import { PassThrough } from "node:stream";
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec, SubprocessOutputMode, SubprocessCollectedOutputs, SubprocessOutputReader } from "@deepseek-ai/dsh-subprocess";
import type { WslRemoteCommandResult } from "./exec-host-files.js";

/** Collected text and whether its head was dropped at a byte cap. */
interface BoundedText {
  text: string;
  truncated: boolean;
}

/** Keep the last maxBytes of one UTF-8 string, marking truncation. */
function boundedTail(text: string, maxBytes: number | undefined): BoundedText {
  if (maxBytes === undefined) return { text, truncated: false };
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(bytes.length - maxBytes).toString("utf8"), truncated: true };
}

/** Offset reader over one already-collected stream. */
function readerFor(getText: () => string, isTruncated: () => boolean): SubprocessOutputReader {
  return {
    readFrom(fromByte: number) {
      const text = getText();
      return {
        text: fromByte === 0 ? text : "",
        nextOffset: fromByte + Buffer.byteLength(text, "utf8"),
        lossy: isTruncated(),
      };
    },
  };
}

/** Collected text of one stdio disposition, or undefined when it was not collected. */
function collectCap(mode: SubprocessOutputMode): number | undefined {
  return mode === "pipe" || mode === "inherit" ? undefined : mode.maxBytes;
}

/**
 * Build a SubprocessHandle that starts one remote `rg` command. The handle is
 * returned synchronously; its stdout is a real readable stream fed from the
 * execution-host result and `done` settles with rg's exit facts.
 *
 * @param spec - original subprocess spawn request.
 * @param run - executes the rewritten argv in the WSL workspace root.
 * @returns synthetic handle for the official workspace search consumer.
 */
export function createRemoteSearchHandle(
  spec: SubprocessSpawnSpec,
  run: (argv: readonly string[], cwd: string, signal: AbortSignal) => Promise<WslRemoteCommandResult>,
  argv: readonly string[],
  cwd: string,
): SubprocessHandle {
  const controller = new AbortController();
  const signal = spec.signal === undefined ? controller.signal : AbortSignal.any([spec.signal, controller.signal]);
  const stdoutMode = spec.stdio.stdout;
  const stderrMode = spec.stdio.stderr;
  const stdout = stdoutMode === "pipe" ? new PassThrough() : undefined;
  let settleDone!: (outcome: SubprocessOutcome) => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<SubprocessOutcome>((resolve, reject) => {
    settleDone = resolve;
    rejectDone = reject;
  });
  let stderrText = "";
  let stderrTruncated = false;
  let stdoutText = "";
  let stdoutTruncated = false;

  void run(argv, cwd, signal).then((result) => {
    stdoutTruncated = result.stdoutTruncated;
    if (stdout !== undefined) {
      if (result.stdout.length > 0) stdout.write(result.stdout);
      stdout.end();
    } else if (stdoutMode !== "inherit") {
      const collected = boundedTail(result.stdout, collectCap(stdoutMode));
      stdoutText = collected.text;
      stdoutTruncated ||= collected.truncated;
    }
    const err = boundedTail(result.stderr, collectCap(stderrMode));
    stderrText = err.text;
    stderrTruncated = err.truncated;
    settleDone({
      // The search service treats exit 2 as "incomplete", not fatal; a
      // truncated stdout listing must not look complete.
      exitCode: result.stdoutTruncated ? 2 : result.exitCode,
      signal: result.signal as NodeJS.Signals | null,
    });
  }, (error: unknown) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    if (stdout !== undefined && !stdout.destroyed) stdout.destroy(failure);
    rejectDone(failure);
  });

  const collected: SubprocessCollectedOutputs = {
    ...(stdoutMode !== "pipe" && stdoutMode !== "inherit"
      ? { stdout: readerFor(() => stdoutText, () => stdoutTruncated) }
      : {}),
    ...(stderrMode !== "pipe" && stderrMode !== "inherit"
      ? { stderr: readerFor(() => stderrText, () => stderrTruncated) }
      : {}),
  };

  return {
    stdin: undefined,
    stdout,
    stderr: undefined,
    control: undefined,
    collected,
    // The caller receives the outcome through `done`; avoid an unhandled
    // rejection when a consumer only observes a destroyed stdout stream.
    done,
    terminate() { controller.abort(); },
    async waitForExit(waitSignal?: AbortSignal): Promise<boolean> {
      if (waitSignal?.aborted) return false;
      const outcome = done.then(() => true, () => true);
      if (waitSignal === undefined) return outcome;
      return Promise.race([
        outcome,
        new Promise<boolean>((resolve) => waitSignal.addEventListener("abort", () => resolve(false), { once: true })),
      ]);
    },
  };
}
