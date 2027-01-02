#!/usr/bin/env node
/**
 * Parallel static gate runner for `pnpm run test:static`.
 *
 * The static gates are independent of one another: none writes lib/ or src/
 * (`lint:build` compiles into a temporary directory, `lint:types` is --noEmit,
 * and the remaining gates only read). Running them through `pnpm run a && pnpm
 * run b && ...` serialized ~32s of work and spawned seven pnpm wrappers, and
 * stopped at the first failure so a contributor fixed lint errors one stage
 * per run.
 *
 * This runner invokes each step directly with `process.execPath` (no shell,
 * no pnpm wrapper — cross-platform safe on Windows), runs tasks on a bounded
 * concurrency pool (default 4, DSH_STATIC_CONCURRENCY overrides), and always
 * runs EVERY task before reporting so one run surfaces every static failure.
 * Within a multi-step task (lint:style), steps stay sequential and stop on
 * that task's first failing step. Output is buffered per task and printed in
 * deterministic task order, with full captured output for failed tasks.
 *
 *   node scripts/run-static-checks.mjs
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_CONCURRENCY = 4;
const MAX_CAPTURE_CHARS = 2_000_000;

/**
 * @typedef {Object} StaticTask
 * @property {string} name - package.json script this task covers.
 * @property {string[][]} steps - node argv lists run in order under process.execPath.
 *
 * @typedef {Object} StepResult
 * @property {number} code - exit status (1 on spawn error or signal termination).
 * @property {string} output - captured stdout and stderr.
 *
 * @typedef {Object} TaskResult
 * @property {string} name
 * @property {boolean} ok
 * @property {number} code - first failing step's code, or 0 when ok.
 * @property {string} failedArgv - command of the failing step (empty when ok).
 * @property {string} output - combined output of executed steps.
 * @property {number} durationMs
 *
 * @typedef {Object} StaticSummary
 * @property {TaskResult[]} results - in input task order.
 * @property {number} passed
 * @property {number} failed
 * @property {number} durationMs
 */

/**
 * The static gate tasks in stable reporting order.
 * @returns {StaticTask[]}
 */
export function staticTasks() {
  return [
    { name: "lint:style", steps: [["test/style.mjs"], ["scripts/lint-ts-rules.mjs"]] },
    { name: "lint:links", steps: [["scripts/check-links.mjs"]] },
    { name: "lint:requirements", steps: [["scripts/check-requirements.mjs"]] },
    { name: "lint:docs", steps: [["scripts/check-doc-consistency.mjs"]] },
    { name: "test:syntax", steps: [["test/syntax.mjs"]] },
    { name: "lint:build", steps: [["test/build-freshness.mjs"]] },
    { name: "lint:types", steps: [["node_modules/typescript/bin/tsc", "--noEmit"]] },
  ];
}

/**
 * Parse DSH_STATIC_CONCURRENCY-style values: positive integer, else fallback.
 * @param {string | number | undefined} value - raw setting.
 * @param {number} [fallback] - default when unset or invalid.
 * @returns {number} integer concurrency >= 1.
 */
export function parseConcurrency(value, fallback = DEFAULT_CONCURRENCY) {
  const base = Number.isInteger(fallback) && fallback >= 1 ? fallback : DEFAULT_CONCURRENCY;
  if (value === undefined || value === null || value === "") return base;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return base;
  return Math.min(64, n);
}

/**
 * Run async workers over items with at most `concurrency` in flight, returning
 * results in input order.
 * @template T, R
 * @param {readonly T[]} items - input items (not mutated).
 * @param {number} concurrency - maximum concurrent workers.
 * @param {(item: T, index: number) => Promise<R>} worker - per-item async body.
 * @returns {Promise<R[]>} results in the same order as items.
 */
export async function mapWithConcurrency(items, concurrency, worker) {
  const n = items.length;
  /** @type {R[]} */
  const results = new Array(n);
  if (n === 0) return results;
  const limit = Math.max(1, Math.min(n, Math.floor(concurrency) || 1));
  let next = 0;
  const runOne = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= n) return;
      const item = items[index];
      if (item !== undefined) results[index] = await worker(item, index);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runOne()));
  return results;
}

/**
 * Spawn one node step without a shell and capture its output.
 * @param {string[]} argv - node arguments after process.execPath.
 * @returns {Promise<StepResult>}
 */
export function defaultExecStep(argv) {
  return new Promise((resolve) => {
    /** @type {string[]} */
    const chunks = [];
    let chars = 0;
    let settled = false;
    /** @param {number} code @param {string} [extra] */
    const finish = (code, extra = "") => {
      if (settled) return;
      settled = true;
      resolve({ code, output: chunks.join("") + extra });
    };
    let child;
    try {
      child = spawn(process.execPath, argv, { cwd: ROOT, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      finish(1, String(error instanceof Error ? error.message : error));
      return;
    }
    /** @param {Buffer | string} chunk */
    const onData = (chunk) => {
      if (chars >= MAX_CAPTURE_CHARS) return;
      const text = String(chunk);
      chars += text.length;
      chunks.push(text);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (error) => {
      finish(1, "spawn error: " + error.message + "\n");
    });
    child.on("close", (code, signal) => {
      finish(code === null ? 1 : code, signal ? "\n[terminated by signal " + signal + "]\n" : "");
    });
  });
}

/**
 * Run all static tasks on a bounded pool and collect every outcome.
 * @param {{ tasks?: StaticTask[], concurrency?: number, execStep?: (argv: string[]) => Promise<StepResult> }} [options]
 * @returns {Promise<StaticSummary>}
 */
export async function runStaticChecks(options = {}) {
  const tasks = options.tasks ?? staticTasks();
  const concurrency = parseConcurrency(options.concurrency, DEFAULT_CONCURRENCY);
  const execStep = options.execStep ?? defaultExecStep;
  const started = Date.now();
  const results = await mapWithConcurrency(tasks, concurrency, async (task) => {
    const t0 = Date.now();
    const parts = [];
    let code = 0;
    let failedArgv = "";
    for (const argv of task.steps) {
      const r = await execStep(argv);
      if (task.steps.length > 1) parts.push("$ node " + argv.join(" ") + "\n" + r.output);
      else parts.push(r.output);
      if (r.code !== 0) {
        code = r.code;
        failedArgv = argv.join(" ");
        break;
      }
    }
    return /** @type {TaskResult} */ ({
      name: task.name,
      ok: code === 0,
      code,
      failedArgv,
      output: parts.join("").trim(),
      durationMs: Date.now() - t0,
    });
  });
  const passed = results.filter((r) => r.ok).length;
  return { results, passed, failed: results.length - passed, durationMs: Date.now() - started };
}

/**
 * Render a deterministic human-readable summary; failed tasks include full output.
 * @param {StaticSummary} summary
 * @param {number} concurrency
 * @returns {string}
 */
export function formatStaticReport(summary, concurrency) {
  const lines = [];
  for (const r of summary.results) {
    const sec = (r.durationMs / 1000).toFixed(1) + "s";
    if (r.ok) {
      lines.push("PASS  " + r.name + " (" + sec + ")");
    } else {
      lines.push("FAIL  " + r.name + " (exit " + r.code + ", " + sec + (r.failedArgv ? ", step: " + r.failedArgv : "") + ")");
      if (r.output.length > 0) {
        for (const line of r.output.split("\n")) lines.push("  " + line);
      }
    }
  }
  lines.push("");
  lines.push("static: " + summary.passed + "/" + summary.results.length + " passed in " + (summary.durationMs / 1000).toFixed(1) + "s (concurrency " + concurrency + ")");
  return lines.join("\n");
}

async function main() {
  const concurrency = parseConcurrency(process.env.DSH_STATIC_CONCURRENCY);
  const summary = await runStaticChecks({ concurrency });
  console.log(formatStaticReport(summary, concurrency));
  if (summary.failed > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
