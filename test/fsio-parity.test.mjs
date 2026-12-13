/**
 * Golden parity between this plugin's fsio text mechanics and the upstream
 * `@deepseek-ai/dsh-fs-patch` matcher.
 *
 * `test/fixtures/fsio-parity/golden.json` is the shared corpus: the line-ending
 * cases pin the LF basis the plugin hands to the peer, the patch cases pin the
 * peer's hunk application and structured failures, and the edit cases pin the
 * plugin's refusal dialect. A failure here means either the mirrored text rules
 * or the peer's patch semantics drifted from what the plugin publishes to the
 * model.
 *
 *   node --test test/fsio-parity.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { FS_ERROR_CODES } from "@deepseek-ai/dsh-fs";
import { applyHunks, parsePatch } from "@deepseek-ai/dsh-fs-patch";
import {
  applyLiteralEdit,
  detectLineEndings,
  FsCodedError,
  normalizeLineEndings,
  PATCH_MISMATCH_CODE,
  patchMismatchError,
  restoreLineEndings,
} from "../lib/fsio-text.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GOLDEN = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "fsio-parity", "golden.json"), "utf8"));

test("line endings normalize to the LF basis the peer matcher consumes", () => {
  for (const entry of GOLDEN.lineEndings) {
    assert.equal(detectLineEndings(entry.text), entry.detected, entry.name);
    const normalized = normalizeLineEndings(entry.text);
    assert.equal(normalized, entry.normalized, entry.name);
    assert.equal(normalized.includes("\r\n"), false, `${entry.name}: the LF basis keeps no CRLF`);
    assert.equal(restoreLineEndings(normalized, entry.detected), entry.restored, entry.name);
  }
});

test("literal edits match the golden refusal dialect", () => {
  for (const entry of GOLDEN.edits) {
    if (entry.expect.code !== undefined) {
      assert.ok(FS_ERROR_CODES.includes(entry.expect.code), `${entry.name}: code is in the peer vocabulary`);
      assert.throws(
        () => applyLiteralEdit(entry.content, entry.oldString, entry.newString, entry.replaceAll, GOLDEN.displayPath),
        (error) => {
          assert.ok(error instanceof FsCodedError, entry.name);
          assert.equal(error.code, entry.expect.code, entry.name);
          assert.equal(error.message, entry.expect.message, entry.name);
          return true;
        },
      );
      continue;
    }
    assert.deepEqual(
      applyLiteralEdit(entry.content, entry.oldString, entry.newString, entry.replaceAll, GOLDEN.displayPath),
      entry.expect,
      entry.name,
    );
  }
});

test("hunk application and failures match the peer's golden outcomes", () => {
  assert.equal(PATCH_MISMATCH_CODE, "FS_PATCH_MISMATCH");
  for (const entry of GOLDEN.patches) {
    if (entry.expect.parseError !== undefined) {
      assert.throws(
        () => parsePatch(entry.patch),
        (error) => {
          const parseFailure = /** @type {{ name?: string, lineNumber?: number, reason?: string }} */ (error);
          assert.equal(parseFailure.name, entry.expect.parseError.name, entry.name);
          assert.equal(parseFailure.lineNumber, entry.expect.parseError.lineNumber, entry.name);
          assert.equal(parseFailure.reason, entry.expect.parseError.reason, entry.name);
          return true;
        },
      );
      continue;
    }
    const normalized = normalizeLineEndings(entry.content);
    const [operation] = parsePatch(entry.patch);
    assert.equal(operation?.kind, "update", entry.name);
    const result = applyHunks(normalized, operation.hunks);
    if (entry.expect.ok) {
      assert.equal(result.ok, true, entry.name);
      assert.equal(result.after, entry.expect.after, entry.name);
      assert.equal(restoreLineEndings(result.after, detectLineEndings(entry.content)), entry.expect.restored, entry.name);
      continue;
    }
    assert.equal(result.ok, false, entry.name);
    assert.deepEqual(
      {
        stage: result.failure.stage,
        lineNumber: result.failure.hunkLineNumber,
        searchStart: result.failure.searchStart,
        pattern: result.failure.pattern,
      },
      entry.expect.failure,
      entry.name,
    );
    const refusal = patchMismatchError(GOLDEN.displayPath, result.failure);
    assert.equal(refusal.code, entry.expect.code, entry.name);
    assert.ok(/** @type {readonly string[]} */ (FS_ERROR_CODES).includes(refusal.code), `${entry.name}: code is in the peer vocabulary`);
    assert.equal(refusal.message, entry.expect.message, entry.name);
  }
});
