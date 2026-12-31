/** @file The CI matrix must not gate any leg on the pull request's repository. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const workflow = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".github", "workflows", "ci.yml"), "utf8");

test("no step in ci.yml is skipped because a pull request comes from a fork", () => {
  assert.equal(workflow.includes("head.repo.fork"), false, "the fork gate would drop the Windows legs from fork PRs again");
  const unit = workflow.slice(workflow.indexOf("  unit:"), workflow.indexOf("  coverage:"));
  const gated = unit.split("\n").filter((line) => /^\s+if:/.test(line) && line.includes("windows-latest") && line.includes("pull_request"));
  assert.deepEqual(gated, [], "no step-level condition may tie a windows-latest leg to the pull_request event");
});
