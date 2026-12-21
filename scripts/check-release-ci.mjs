#!/usr/bin/env node
/**
 * Release gate: wait for the tagged commit's main CI push run to finish green.
 *
 * GitHub's tag push has no `github.event.before` range to compare, so the
 * release workflow asks this script to find the existing `CI` push run for the
 * exact commit and watch it. A missing, cancelled or failed CI run blocks
 * publishing; a manual release dry-run never invokes this job.
 *
 *   node scripts/check-release-ci.mjs --sha "$GITHUB_SHA"
 *
 * @module dsh-plugin-wsl-env/scripts/check-release-ci
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{ status: number | null, stdout?: string | Buffer | null, stderr?: string | Buffer | null, error?: Error, signal?: string | null }} RunResult
 * @typedef {{ sha: string, branch?: string, workflow?: string, env?: Record<string, string | undefined>, run?: (command: string, args: string[], options: Record<string, unknown>) => RunResult }} CheckOptions
 * @typedef {{ ok: boolean, runId?: string, stage?: "args" | "list" | "watch", message?: string }} CheckResult
 */

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Query and watch the CI push run for one commit.
 * @param {CheckOptions} options - commit, target branch/workflow and an injectable runner for tests.
 * @returns {CheckResult} the verdict and the matching run id on success.
 */
export function checkReleaseCi({ sha, branch = "main", workflow = "ci.yml", env = process.env, run = (command, args, options) => spawnSync(command, args, options) }) {
  if (!/^[0-9a-f]{40}$/iu.test(sha)) {
    return { ok: false, stage: "args", message: "a 40-character commit SHA is required (--sha or GITHUB_SHA)" };
  }
  const listed = run("gh", [
    "run", "list",
    `--workflow=${workflow}`,
    `--commit=${sha}`,
    "--event", "push",
    "--branch", branch,
    "--limit", "1",
    "--json", "databaseId",
    "--jq", ".[0].databaseId // empty",
  ], { encoding: "utf8", env });
  if (listed.error !== undefined) {
    return { ok: false, stage: "list", message: `could not query CI runs for ${sha}: ${messageOf(listed.error)}` };
  }
  if (listed.status !== 0) {
    const detail = String(listed.stderr ?? "").trim();
    return { ok: false, stage: "list", message: `gh run list failed for ${sha}${detail.length > 0 ? `: ${detail}` : ` (exit ${String(listed.status)})`}` };
  }
  const runId = String(listed.stdout ?? "").trim();
  if (!/^\d+$/u.test(runId)) {
    return { ok: false, stage: "list", message: `No CI push run exists for ${sha} on ${branch}; push the commit to ${branch} and wait for CI before tagging it.` };
  }
  const watched = run("gh", ["run", "watch", runId, "--interval", "15", "--exit-status"], { stdio: "inherit", env });
  if (watched.error !== undefined) {
    return { ok: false, stage: "watch", runId, message: `could not watch CI run ${runId}: ${messageOf(watched.error)}` };
  }
  if (watched.status !== 0) {
    return { ok: false, stage: "watch", runId, message: `CI run ${runId} for ${sha} did not finish green${watched.signal ? ` (signal ${watched.signal})` : ""}` };
  }
  return { ok: true, runId };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      allowPositionals: false,
      options: {
        sha: { type: "string" },
        branch: { type: "string", default: "main" },
        workflow: { type: "string", default: "ci.yml" },
      },
    });
    const sha = values.sha ?? process.env.GITHUB_SHA ?? "";
    const result = checkReleaseCi({ sha, branch: values.branch ?? "main", workflow: values.workflow ?? "ci.yml" });
    if (!result.ok) {
      console.error(`::error::${result.message ?? "release CI check failed"}`);
      process.exitCode = 1;
    } else {
      console.log(`release-ci-gate: CI run ${result.runId} for ${sha} is green`);
    }
  } catch (error) {
    console.error(`::error::release-ci-gate: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}
