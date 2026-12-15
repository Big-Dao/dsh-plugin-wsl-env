/**
 * Shared runner for the repository's sequential named-check tests.
 *
 * Tests register named async/sync assertions through `check()` and finish with
 * `await runChecks("<label>")`. The runner prints one verdict per check and
 * sets the process exit code when any check fails, matching the old in-file
 * harness while keeping the boilerplate in one place.
 */

import { Skipped } from "./skip.mjs";

/**
 * Create a sequential check runner.
 * @returns {{
 *   check: (name: string, fn: () => void | Promise<void>) => void,
 *   runChecks: (label: string) => Promise<void>,
 * }} the runner's public operations.
 */
export function createCheckHarness() {
  let passed = 0;
  /** @type {Array<[string, () => void | Promise<void>]>} */
  const checks = [];

  /**
   * Register one named check.
   * @param {string} name - the check name.
   * @param {() => void | Promise<void>} fn - the assertions.
   */
  const check = (name, fn) => {
    checks.push([name, fn]);
  };

  /**
   * Run one check and report its verdict.
   * @param {string} name - the check name.
   * @param {() => void | Promise<void>} fn - the assertions.
   */
  async function runCheck(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (error) {
      console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
      process.exitCode = 1;
    }
  }

  /**
   * Run every registered check in declaration order and print the summary.
   * @param {string} label - the suite label used in the summary line.
   */
  async function runChecks(label) {
    for (const [name, fn] of checks) await runCheck(name, fn);
    console.log(`\n${passed}/${checks.length} ${label} checks pass`);
    if (passed < checks.length) process.exitCode = 1;
  }

  return { check, runChecks };
}

/**
 * Create a runner for tests that call checks as they are declared.
 * @returns {{
 *   check: (name: string, fn: () => void | Promise<void>) => Promise<void>,
 *   summary: (label: string) => void,
 * }} the runner's public operations.
 */
export function createImmediateChecks() {
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  /**
   * Run one named check now.
   * @param {string} name - the check name.
   * @param {() => void | Promise<void>} fn - the assertions.
   */
  async function check(name, fn) {
    try {
      await fn();
      passed += 1;
      console.log(`PASS  ${name}`);
    } catch (error) {
      if (error instanceof Skipped) {
        skipped += 1;
        console.log(`SKIP  ${name}: ${error.reason}`);
        return;
      }
      failed += 1;
      console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
      process.exitCode = 1;
    }
  }

  /**
   * Print the final summary and fail the process when a check failed.
   * @param {string} label - the suite label used in the summary line.
   */
  function summary(label) {
    const skipNote = skipped > 0 ? `, ${skipped} skipped` : "";
    console.log(`\n${passed}/${passed + failed} ${label} checks pass${skipNote}`);
    if (failed > 0) process.exitCode = 1;
  }

  return { check, summary };
}
