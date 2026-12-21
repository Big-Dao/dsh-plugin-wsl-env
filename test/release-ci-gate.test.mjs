/**
 * Unit tests for the release workflow's CI-status gate.
 *
 *   node --test test/release-ci-gate.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { checkReleaseCi } from "../scripts/check-release-ci.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";

/**
 * @param {Array<{ status: number | null, stdout?: string | null, stderr?: string | null, error?: Error, signal?: string | null }>} results
 */
function fakeRunner(results) {
  /** @type {Array<{ command: string, args: string[], options: Record<string, unknown> }>} */
  const calls = [];
  return {
    calls,
    /** @param {string} command @param {string[]} args @param {Record<string, unknown>} options */
    run(command, args, options) {
      calls.push({ command, args, options });
      const result = results.shift();
      if (result === undefined) throw new Error("unexpected extra gh call");
      return result;
    },
  };
}

test("finds the tagged commit's main CI push run and watches it to success", () => {
  const fake = fakeRunner([
    { status: 0, stdout: "50825497366\n", stderr: "" },
    { status: 0, stdout: "", stderr: "" },
  ]);
  const result = checkReleaseCi({ sha: SHA, run: fake.run });
  assert.deepEqual(result, { ok: true, runId: "50825497366" });
  assert.deepEqual(fake.calls[0], {
    command: "gh",
    args: [
      "run", "list",
      "--workflow=ci.yml",
      `--commit=${SHA}`,
      "--event", "push",
      "--branch", "main",
      "--limit", "1",
      "--json", "databaseId",
      "--jq", ".[0].databaseId // empty",
    ],
    options: { encoding: "utf8", env: process.env },
  });
  assert.deepEqual(fake.calls[1], {
    command: "gh",
    args: ["run", "watch", "50825497366", "--interval", "15", "--exit-status"],
    options: { stdio: "inherit", env: process.env },
  });
});

test("refuses to release when no CI push run exists for the commit", () => {
  const fake = fakeRunner([{ status: 0, stdout: "", stderr: "" }]);
  const result = checkReleaseCi({ sha: SHA, run: fake.run });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "list");
  assert.match(result.message ?? "", /No CI push run exists for 0123456789abcdef0123456789abcdef01234567 on main/u);
  assert.equal(fake.calls.length, 1, "a missing run is never watched");
});

test("surfaces a gh query failure instead of treating it as a missing run", () => {
  const fake = fakeRunner([{ status: 1, stdout: "", stderr: "HTTP 403: Resource not accessible" }]);
  const result = checkReleaseCi({ sha: SHA, run: fake.run });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "list");
  assert.match(result.message ?? "", /gh run list failed.*HTTP 403/u);
});

test("fails the gate when the watched CI run is red or cancelled", () => {
  const fake = fakeRunner([
    { status: 0, stdout: "42\n", stderr: "" },
    { status: 1, stdout: "", stderr: "" },
  ]);
  const result = checkReleaseCi({ sha: SHA, run: fake.run });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "watch");
  assert.equal(result.runId, "42");
  assert.match(result.message ?? "", /CI run 42 .* did not finish green/u);
});

test("rejects a malformed commit sha before calling gh", () => {
  const fake = fakeRunner([]);
  const result = checkReleaseCi({ sha: "HEAD", run: fake.run });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "args");
  assert.equal(fake.calls.length, 0);
});
