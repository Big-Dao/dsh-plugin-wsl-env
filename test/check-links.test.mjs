/**
 * Regression checks for the mdast-backed link extractor in check-links.mjs.
 *
 *   node --test test/check-links.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { markdownLinkTargets } from "../scripts/check-links.mjs";

test("markdownLinkTargets reads inline and reference links from real mdast nodes", () => {
  const text = [
    "[inline](docs/a.md#section)",
    "[reference][ref]",
    "[shortcut]",
    "![image only](image.png)",
    "",
    "[ref]: <docs/with space.md>",
    "[shortcut]: docs/shortcut.md",
  ].join("\n");
  assert.deepEqual(markdownLinkTargets(text), [
    "docs/a.md#section",
    "docs/with space.md",
    "docs/shortcut.md",
  ]);
});

test("markdownLinkTargets ignores lookalikes in code, comments and escapes", () => {
  const text = [
    "`[code span](fake-span.md)`",
    "```md",
    "[fenced](fake-fence.md)",
    "```",
    "<!-- [comment](fake-comment.md) -->",
    "\\[escaped](fake-escaped.md)",
    "[real](real.md)",
  ].join("\n");
  assert.deepEqual(markdownLinkTargets(text), ["real.md"]);
});
