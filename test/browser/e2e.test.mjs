/**
 * Browser-level end-to-end checks for the web client.
 *
 * These run the real `client.js` bundle in headless Chromium with real React
 * (the same hook API the Desktop host supplies), mount the plugin's slot
 * components into a real DOM, and drive them with real pointer input. The
 * Node suite (`test/client.test.mjs`) owns the loader wiring and the
 * state-machine branches; this suite owns what only a browser can show:
 * actual layout, visibility, focusable buttons, and effect timing across two
 * mounted components.
 *
 * The harness does not boot the Desktop app; it isolates the plugin's web
 * bundle from the host so a failure names the plugin, not the shell. The
 * Desktop integration remains the real-machine probe's job.
 *
 *   pnpm exec playwright install chromium   # once
 *   pnpm run test:browser
 *
 * @module test/browser/e2e
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { createClientCoverage, summarizeClientCoverage } from "./coverage.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WSL = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const LEGACY = "\\\\wsl.localhost\\Ubuntu\\home\\you\\legacy";
const REMOTE_PLACEHOLDER = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
const REMOTE_CWD = "/home/you/project";

/**
 * One session entry for a browser mode snapshot.
 * @param {Record<string, unknown>} [overrides] - fields replacing the defaults.
 * @returns {Record<string, unknown>} the session entry.
 */
const modeSession = (overrides = {}) => ({
  sessionId: "s1",
  type: "wsl-b",
  preset: "standard",
  mismatch: false,
  repair: { needed: false, targetAvailable: false, state: "none" },
  ...overrides,
});

/**
 * A complete browser mode snapshot, with optional overrides.
 * @param {Record<string, unknown>} [overrides] - fields replacing the defaults.
 * @returns {Record<string, unknown>} the snapshot.
 */
const modeSnapshot = (overrides = {}) => ({
  ok: true,
  autoRepair: true,
  policyAvailable: true,
  repairSeam: { state: "active", reason: "test" },
  officialBundleAvailable: true,
  workspaces: [],
  sessions: [],
  ...overrides,
});

const built = await build({
  entryPoints: [join(HERE, "harness.js")],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: ["chrome120"],
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    "decode-named-character-reference": join(HERE, "../../node_modules/decode-named-character-reference/index.js"),
  },
  sourcemap: "inline",
  logLevel: "silent",
});
const bundle = built.outputFiles?.[0]?.text;
assert.ok(typeof bundle === "string" && bundle.length > 0, "esbuild produced the harness bundle");
const clientCoverage = createClientCoverage(bundle);

/** @type {import("playwright").Browser | undefined} */
let browser;
/** @type {import("node:http").Server | undefined} */
let server;
let origin = "";

before(async () => {
  server = createServer((request, response) => {
    if (request.url === "/bundle.js") {
      response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      response.end(bundle);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html><html><body style="margin:0;background:#1f1f1f;color:#e6e6e6;font-family:sans-serif"></body></html>
<script>
  window.__moduleDefinition = null;
  window.__ModuleLoader__ = { load(definition) { window.__moduleDefinition = definition; } };
</script>
<script src="/bundle.js"></script>`);
  });
  await new Promise((resolve) => { server?.listen(0, "127.0.0.1", () => resolve(undefined)); });
  const address = server?.address();
  assert.ok(address !== null && typeof address === "object", "the harness server got a port");
  origin = `http://127.0.0.1:${address.port}`;
  try {
    browser = await chromium.launch();
  } catch (error) {
    throw new Error(
      `headless Chromium is unavailable: ${/** @type {Error} */ (error).message}\n` +
      "install it once with: pnpm exec playwright install chromium",
    );
  }
});

after(async () => {
  await browser?.close();
  await new Promise((resolve) => server?.close(resolve));
  const rows = clientCoverage.report();
  const { text, violations } = summarizeClientCoverage(rows);
  console.log(text);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary !== undefined && summary.length > 0) {
    mkdirSync(dirname(summary), { recursive: true });
    appendFileSync(summary, `### Browser client coverage\n\n${text}\n\n${violations.length === 0 ? "All client coverage floors met." : violations.join("\n")}\n`);
  }
  const report = process.env.DSH_CLIENT_COVERAGE_REPORT?.trim();
  if (report !== undefined && report.length > 0) {
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, `${JSON.stringify({ text, violations, rows }, null, 2)}\n`, "utf8");
  }
  if (violations.length > 0) {
    for (const row of rows) {
      const linePct = row.linesTotal === 0 ? 100 : row.linesCovered * 100 / row.linesTotal;
      const functionPct = row.functionsTotal === 0 ? 100 : row.functionsCovered * 100 / row.functionsTotal;
      console.log(`  ${row.file}: lines ${linePct.toFixed(1)}% (${row.linesCovered}/${row.linesTotal}), functions ${functionPct.toFixed(1)}% (${row.functionsCovered}/${row.functionsTotal})`);
    }
  }
  assert.deepEqual(violations, [], `client coverage floors failed:\n${violations.join("\n")}`);
});

/**
 * A fresh page with the client loaded and the E2E bridge available.
 * @param {number} [width] - the viewport width, for layout checks.
 * @returns {Promise<import("playwright").Page>} the page.
 */
const open = async (width = 1000) => {
  assert.ok(browser !== undefined, "the browser is running");
  const page = await browser.newPage({ viewport: { width, height: 700 } });
  await page.goto(origin);
  await page.waitForFunction(() => Boolean(/** @type {any} */ (globalThis).__E2E__));
  await page.coverage.startJSCoverage({ resetOnNavigation: false });
  const close = page.close.bind(page);
  page.close = async (options) => {
    try {
      clientCoverage.add(await page.coverage.stopJSCoverage());
    } finally {
      await close(options);
    }
  };
  return page;
};

/**
 * Render one scenario in the page.
 * @param {import("playwright").Page} page - the page.
 * @param {Record<string, unknown>} config - the scenario.
 * @returns {Promise<{ slots: string[], menus: number }>} what was mounted.
 */
const render = async (page, config) => page.evaluate((/** @type {any} */ next) => (
  /** @type {any} */ (globalThis).__E2E__.render(next)
), config);

/**
 * Read the client's recorded calls.
 * @param {import("playwright").Page} page - the page.
 * @returns {Promise<{ selects: unknown[], updates: any[], fetches: any[], modeFetches: any[], sessionCreates: any[], workspaceCreates: any[], workspaceDeletes: any[], openedSessions: any[] }>} the records.
 */
const calls = async (page) => page.evaluate(() => {
  const e2e = /** @type {any} */ (globalThis).__E2E__;
  return {
    selects: e2e.records.selects,
    updates: e2e.records.updates,
    fetches: e2e.records.fetches,
    modeFetches: e2e.records.modeFetches,
    sessionCreates: e2e.records.sessionCreates,
    workspaceCreates: e2e.records.workspaceCreates,
    workspaceDeletes: e2e.records.workspaceDeletes,
    openedSessions: e2e.records.openedSessions,
  };
});

/**
 * Create one workspace through the client's live `workspaces` service.
 * @param {import("playwright").Page} page - the page.
 * @param {unknown} input - the create options.
 * @returns {Promise<{ created: any, error: string | null, workspaceCreates: unknown[], fetches: any[] }>} what the call recorded.
 */
const createWorkspace = (page, input) => page.evaluate(async (options) => {
  const e2e = /** @type {any} */ (globalThis).__E2E__;
  try {
    const created = await e2e.getServices().workspaces.create(options);
    return { created, error: null, workspaceCreates: e2e.records.workspaceCreates, fetches: e2e.records.fetches };
  } catch (error) {
    return {
      created: null,
      error: String(/** @type {any} */ (error).message ?? error),
      workspaceCreates: e2e.records.workspaceCreates,
      fetches: e2e.records.fetches,
    };
  }
}, input);

/**
 * The computed display and radius of one element.
 * @param {import("playwright").Locator} locator - the element.
 * @returns {Promise<{ display: string, borderRadius: string }>} the computed style.
 */
const boxStyle = async (locator) => locator.evaluate((element) => {
  const style = /** @type {any} */ (globalThis).getComputedStyle(element);
  return { display: style.display, borderRadius: style.borderRadius };
});

test("the browser renders the host-mode warning with the shipped layout", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL, blank: true },
      preset: "standard",
      target: "wsl",
      paths: [],
    });
    const banner = page.getByRole("status");
    await banner.waitFor({ state: "visible" });
    const text = await banner.innerText();
    assert.match(text, /当前会话运行在 Windows 宿主模式/);
    assert.match(text, /PowerShell/);
    assert.match(text, /9p/);
    assert.match(text, /Ubuntu/);
    assert.deepEqual(await boxStyle(banner), { display: "flex", borderRadius: "8px" });
    const fallbackWidth = await banner.evaluate((element) => element.getBoundingClientRect().width);
    assert.ok(fallbackWidth <= 712, `without host tokens the banner stays capped (${fallbackWidth}px)`);
    await page.evaluate(() => {
      const root = /** @type {any} */ (globalThis).document.documentElement;
      root.style.setProperty("--dsh-composer-card-max-width", "600px");
      root.style.setProperty("--dsh-composer-dock-inset", "8px");
      root.style.setProperty("--dsh-composer-side-clearance", "16px");
    });
    const tokenWidth = await banner.evaluate((element) => element.getBoundingClientRect().width);
    assert.equal(Math.round(tokenWidth), 568, "with host tokens the banner matches card-max-width minus 4 dock insets");
    await page.evaluate(() => {
      const root = /** @type {any} */ (globalThis).document.documentElement;
      root.style.removeProperty("--dsh-composer-card-max-width");
      root.style.removeProperty("--dsh-composer-dock-inset");
      root.style.removeProperty("--dsh-composer-side-clearance");
    });
    await page.getByRole("button", { name: "切换为 WSL 模式" }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "收起" }).waitFor({ state: "visible" });

    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL },
      preset: "wsl",
      target: "wsl",
      paths: [],
    });
    assert.equal(await page.getByRole("status").count(), 0, "a WSL-preset session stays silent");

    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL },
      preset: "wsl-exec-host",
      execHost: { id: "wsl-Ubuntu", cwd: "/home/you/proj" },
      target: "wsl",
      paths: [],
    });
    assert.equal(await page.getByRole("status").count(), 0, "a session bound to a WSL execution host stays silent");

    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL },
      preset: "wsl-exec-host",
      target: "wsl",
      paths: [],
    });
    const unbound = page.getByRole("status");
    await unbound.waitFor({ state: "visible" });
    assert.match(await unbound.innerText(), /无法绑定到这个旧版 WSL 工作区/);
  } finally {
    await page.close();
  }
});

test("the browser switch records the preset and the access-record correction", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL, blank: true },
      preset: "standard",
      target: "wsl",
      paths: [WSL],
    });
    await page.getByRole("button", { name: "切换为 WSL 模式" }).click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.selects.length === 1 && e2e.records.updates.length === 1;
    });
    const recorded = await calls(page);
    assert.deepEqual(recorded.selects, [["s1", "wsl"]]);
    assert.equal(recorded.updates[0]?.ns, "auto-preset");
    assert.equal(recorded.updates[0]?.revision, 7);
    assert.deepEqual(recorded.updates[0]?.patch.windowsWorkspaces, []);
  } finally {
    await page.close();
  }
});

test("the browser shows the session mode badge, row mark, workspace mark and mode banner", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["badge", "row", "workspaceMark", "modeBanner"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeSnapshot: modeSnapshot({
        workspaces: [{
          workspaceId: "w-1",
          title: "proj",
          mode: "mixed",
          tags: ["multi-directory", "bundle-unavailable"],
          migration: { state: "migrated" },
          sessionCount: 1,
        }],
        sessions: [modeSession({
          workspaceId: "w-1",
          workspaceMode: "mixed",
          workspaceMigration: { state: "migrated" },
          type: "legacy-wsl-b",
          mismatch: true,
        })],
      }),
    });
    const badge = page.locator("#slot-badge");
    const chip = badge.getByText("Switching to WSL", { exact: true });
    await chip.waitFor({ state: "visible" });
    for (const text of ["Mixed folders", "Legacy workspace"]) {
      await badge.getByText(text, { exact: true }).waitFor({ state: "visible" });
    }
    assert.equal(await badge.getByText("Upgraded", { exact: true }).count(), 0, "migrated state stays out of daily header chips");
    await page.locator("#slot-row").getByText("→WSL", { exact: true }).waitFor({ state: "visible" });
    await page.locator("#slot-workspaceMark")
      .getByText("Mixed folders · Multiple folders · Execution Host bundle unavailable", { exact: true })
      .waitFor({ state: "visible" });
    const banner = page.locator("#slot-modeBanner").getByRole("status");
    await banner.waitFor({ state: "visible" });
    const bannerText = await banner.innerText();
    assert.match(bannerText, /Environment/);
    assert.match(bannerText, /This session uses WSL while this workspace is still on legacy WSL; new sessions use legacy WSL\./);
    const chipStyle = await boxStyle(chip);
    assert.equal(chipStyle.borderRadius, "999px", "the type label is a rounded pill");
    assert.equal((await boxStyle(page.locator("#slot-badge span").first())).display, "inline-flex", "the badge is an inline flex row");
    assert.deepEqual(await boxStyle(page.locator("#slot-row span").first()), { display: "inline-flex", borderRadius: "4px" });
    assert.deepEqual(await boxStyle(page.locator("#slot-workspaceMark span").first()), { display: "inline-flex", borderRadius: "4px" });
    const recorded = await calls(page);
    assert.ok(recorded.modeFetches.some((entry) => entry.url === "/api/wsl-env/session-modes"), "the marks read the mode snapshot route");
    assert.ok(recorded.fetches.every((entry) => !String(entry.url).startsWith("/api/wsl-env/session-modes")), "mode traffic stays out of the generic fetch log");
  } finally {
    await page.close();
  }
});

test("the browser auto-repairs a pending legacy session once and the marks never post", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["badge", "row", "workspaceMark"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeSnapshot: modeSnapshot({
        workspaces: [{
          workspaceId: "w-1",
          title: "proj",
          mode: "wsl-b",
          tags: [],
          migration: { state: "not-needed" },
          sessionCount: 1,
        }],
        sessions: [modeSession({
          workspaceId: "w-1",
          workspaceMode: "wsl-b",
          workspaceMigration: { state: "not-needed" },
          type: "legacy-wsl-b",
          repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending", from: "standard" },
        })],
      }),
    });
    await page.locator("#slot-badge").getByText("Switching to WSL", { exact: true }).waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.filter((/** @type {any} */ entry) => String(entry.url).endsWith("/repair")).length >= 1;
    });
    await page.waitForTimeout(400);
    const recorded = await calls(page);
    const repairs = recorded.modeFetches.filter((entry) => String(entry.url).endsWith("/repair"));
    assert.equal(repairs.length, 1, "exactly one repair POST for the current session");
    assert.equal(repairs[0]?.method, "POST");
    assert.deepEqual(JSON.parse(String(repairs[0]?.body)), { sessionId: "s1" });
    assert.equal(await page.locator("#slot-row").getByText("→WSL", { exact: true }).count(), 1, "the row mark renders without its own repair");
    assert.equal(await page.locator("#slot-workspaceMark").getByText("WSL", { exact: true }).count(), 1, "the workspace mark renders concisely without its own repair");
  } finally {
    await page.close();
  }
});

test("the browser mode banner covers every repair and migration state", async () => {
  const page = await open();
  try {
    /** @type {Array<{ name: string, snapshot: Record<string, unknown>, text: string, repairs: number, retry?: boolean }>} */
    const scenarios = [
      {
        name: "policy unavailable",
        snapshot: modeSnapshot({ policyAvailable: false, sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
        text: "Access policy is unavailable; legacy sessions will not be repaired automatically.",
        repairs: 0,
      },
      {
        name: "seam unavailable",
        snapshot: modeSnapshot({ repairSeam: { state: "inactive", reason: "test" }, sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
        text: "This host version does not support automatic legacy-session repair.",
        repairs: 0,
      },
      {
        name: "automatic repair off",
        snapshot: modeSnapshot({ autoRepair: false, sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
        text: "Automatic repair is off; legacy sessions keep their current setting.",
        repairs: 0,
      },
      {
        name: "B unavailable",
        snapshot: modeSnapshot({ officialBundleAvailable: false, sessions: [modeSession({ type: "wsl-b" })] }),
        text: "WSL environment is unavailable: enable the official Execution Host bundle.",
        repairs: 0,
      },
      {
        name: "repair failed",
        snapshot: modeSnapshot({ sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "failed" } })] }),
        text: "Legacy session repair failed; you can retry the conversion.",
        repairs: 1,
        retry: true,
      },
      {
        name: "repair pending",
        snapshot: modeSnapshot({ sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
        text: "This legacy session will switch to WSL when opened.",
        repairs: 1,
      },
      {
        name: "mode mismatch",
        snapshot: modeSnapshot({ sessions: [modeSession({ type: "wsl-a", workspaceMode: "wsl-b", mismatch: true })] }),
        text: "This session continues on legacy WSL; new sessions in this workspace use WSL.",
        repairs: 0,
      },
      {
        name: "converted legacy session",
        snapshot: modeSnapshot({ sessions: [modeSession({ type: "wsl-a", repair: { needed: false, target: "wsl-a", targetAvailable: true, state: "converted" } })] }),
        text: "This legacy session was switched to WSL (legacy); history is preserved.",
        repairs: 0,
      },
      {
        name: "migration failed",
        snapshot: modeSnapshot({ sessions: [modeSession({ type: "wsl-b", workspaceMigration: { state: "failed" } })] }),
        text: "Legacy workspace upgrade failed; see Settings → WSL Environment.",
        repairs: 0,
      },
      {
        name: "migration pending",
        snapshot: modeSnapshot({ sessions: [modeSession({ type: "wsl-b", workspaceMigration: { state: "pending" } })] }),
        text: "Legacy workspace upgrade is pending.",
        repairs: 0,
      },
    ];
    for (const scenario of scenarios) {
      await render(page, {
        slots: ["modeBanner"],
        locale: "en",
        summary: { cwd: WSL },
        preset: "wsl",
        modeSnapshot: scenario.snapshot,
      });
      const banner = page.locator("#slot-modeBanner").getByRole("status");
      await banner.waitFor({ state: "visible" });
      await banner.getByText(scenario.text, { exact: true }).waitFor({ state: "visible", timeout: 10000 });
      if (scenario.repairs === 1) {
        await page.waitForFunction(() => {
          const e2e = /** @type {any} */ (globalThis).__E2E__;
          return e2e.records.modeFetches.filter((/** @type {any} */ entry) => String(entry.url) === "/api/wsl-env/session-modes").length >= 2;
        }, undefined, { timeout: 10000 });
        await page.waitForTimeout(150);
        await banner.getByText(scenario.text, { exact: true }).waitFor({ state: "visible", timeout: 10000 });
      }
      if (scenario.retry === true) {
        await banner.getByRole("button", { name: "Retry conversion" }).waitFor({ state: "visible" });
      } else {
        assert.equal(await banner.getByRole("button", { name: "Retry conversion" }).count(), 0, `${scenario.name}: offers no retry`);
      }
    }

    await render(page, {
      slots: ["modeBanner"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeRepairDelayMs: 900,
      modeSnapshot: modeSnapshot({ sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
    });
    const repairing = page.locator("#slot-modeBanner").getByRole("status");
    await repairing.getByText("Repairing", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
    await repairing.getByText("This legacy session will switch to WSL when opened.", { exact: true }).waitFor({ state: "visible", timeout: 10000 });

    await render(page, {
      slots: ["modeBanner"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeSnapshot: modeSnapshot({ sessions: [modeSession()] }),
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.length > 0;
    });
    assert.equal(await page.locator("#slot-modeBanner").getByRole("status").count(), 0, "a healthy session shows no mode banner");
  } finally {
    await page.close();
  }
});

test("the browser mode badge reports loading and unavailable snapshots", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["badge"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeSnapshotDelayMs: 900,
    });
    const badge = page.locator("#slot-badge");
    await badge.getByText("Checking environment", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
    await badge.getByText("Environment unavailable", { exact: true }).waitFor({ state: "visible", timeout: 10000 });

    await render(page, {
      slots: ["badge"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeSnapshot: "error",
    });
    await page.locator("#slot-badge").getByText("Environment unavailable", { exact: true }).waitFor({ state: "visible", timeout: 10000 });

    await render(page, {
      slots: ["row", "workspaceMark"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.length > 0;
    });
    assert.equal(await page.locator("#slot-row").innerText(), "", "a ready snapshot without the session hides the row mark");
    assert.equal(await page.locator("#slot-workspaceMark").innerText(), "", "a ready snapshot without the workspace hides the workspace mark");

    await render(page, {
      slots: ["badge", "row", "workspaceMark"],
      locale: "en",
      summary: { cwd: "C:\\proj" },
      preset: "standard",
      modeSnapshot: modeSnapshot({
        workspaces: [{
          workspaceId: "w-win",
          title: "win",
          mode: "windows",
          tags: [],
          migration: { state: "not-applicable" },
          sessionCount: 1,
        }],
        sessions: [modeSession({
          workspaceId: "w-win",
          workspaceMode: "windows",
          workspaceMigration: { state: "not-applicable" },
          type: "windows",
        })],
      }),
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.length > 0;
    });
    assert.equal(await page.locator("#slot-badge").innerText(), "", "a healthy Windows session hides the badge");
    assert.equal(await page.locator("#slot-row").innerText(), "", "a healthy Windows session hides the row mark");
    assert.equal(await page.locator("#slot-workspaceMark").innerText(), "", "a healthy Windows workspace hides the workspace mark");

    await render(page, {
      slots: ["badge", "row", "workspaceMark"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl-exec-host",
      modeSnapshot: modeSnapshot({
        workspaces: [{
          workspaceId: "w-wsl",
          title: "proj",
          mode: "wsl-b",
          tags: [],
          migration: { state: "not-needed" },
          sessionCount: 1,
        }],
        sessions: [modeSession({
          workspaceId: "w-wsl",
          workspaceMode: "wsl-b",
          workspaceMigration: { state: "not-needed" },
          type: "wsl-b",
        })],
      }),
    });
    await page.locator("#slot-badge").getByText("WSL", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
    assert.equal(await page.locator("#slot-badge").innerText(), "WSL", "a healthy WSL session shows only one WSL chip");
    assert.equal(await page.locator("#slot-row").innerText(), "WSL");
    assert.equal(await page.locator("#slot-workspaceMark").innerText(), "WSL");
  } finally {
    await page.close();
  }
});

test("the browser host-mode access warning yields to a pending mode repair", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["banner", "modeBanner"],
      locale: "en",
      summary: { cwd: WSL, blank: true },
      preset: "standard",
      target: "wsl",
      paths: [],
      modeSnapshot: modeSnapshot({ sessions: [modeSession({ type: "legacy-wsl-b", repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending" } })] }),
    });
    await page.locator("#slot-modeBanner")
      .getByText("This legacy session will switch to WSL when opened.", { exact: true })
      .waitFor({ state: "visible", timeout: 10000 });
    assert.equal(await page.locator("#slot-banner").getByRole("status").count(), 0, "the old host-mode warning yields to the mode banner");

    await render(page, {
      slots: ["banner"],
      locale: "en",
      summary: { cwd: WSL, blank: true },
      preset: "standard",
      target: "wsl",
      paths: [],
      modeSnapshot: modeSnapshot({ sessions: [modeSession({ type: "windows-access" })] }),
    });
    const access = page.locator("#slot-banner").getByRole("status");
    await access.waitFor({ state: "visible", timeout: 10000 });
    assert.match(await access.innerText(), /This session runs in Windows host mode/);
  } finally {
    await page.close();
  }
});

test("the browser corrects a recorded Windows-access directory", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["banner"],
      locale: "en",
      summary: { cwd: WSL, blank: false },
      preset: "standard",
      target: "wsl",
      paths: [WSL],
      modeSnapshot: modeSnapshot({ sessions: [modeSession({ type: "windows-access" })] }),
    });
    const banner = page.locator("#slot-banner").getByRole("status");
    await banner.waitFor({ state: "visible" });
    await banner.getByRole("button", { name: "Open with WSL from now on" }).click();
    await banner
      .getByText("Recorded: new sessions in this workspace will use WSL mode; this session stays in host mode.", { exact: true })
      .waitFor({ state: "visible", timeout: 10000 });
    const recorded = await calls(page);
    assert.equal(recorded.updates.length, 1, "exactly one settings write");
    assert.equal(recorded.updates[0]?.ns, "auto-preset");
    assert.equal(recorded.updates[0]?.revision, 7);
    assert.deepEqual(recorded.updates[0]?.patch.windowsWorkspaces, []);
    assert.equal(await banner.getByRole("button", { name: "Open with WSL from now on" }).count(), 0, "the action is spent");
  } finally {
    await page.close();
  }
});

test("the browser collapses the host-mode warning while the mode badge stays", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["banner", "badge"],
      locale: "en",
      summary: { cwd: WSL, blank: false },
      preset: "standard",
      target: "wsl",
      paths: [WSL],
      modeSnapshot: modeSnapshot({ sessions: [modeSession({ type: "windows-access" })] }),
    });
    const banner = page.locator("#slot-banner").getByRole("status");
    await banner.waitFor({ state: "visible" });
    await page.locator("#slot-badge").getByText("Opened in Windows", { exact: true }).waitFor({ state: "visible" });
    await banner.getByRole("button", { name: "Collapse" }).click();
    await page.locator("#slot-banner").getByRole("status").waitFor({ state: "detached" });
    assert.equal(await page.locator("#slot-banner").getByRole("status").count(), 0, "the access warning is collapsed");
    await page.locator("#slot-badge").getByText("Opened in Windows", { exact: true }).waitFor({ state: "visible" });
  } finally {
    await page.close();
  }
});

test("the browser refreshes the mode snapshot on workspace and auto-preset settings changes", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["badge"],
      locale: "en",
      summary: { cwd: WSL },
      preset: "wsl",
      modeSnapshot: modeSnapshot(),
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.length === 1;
    }, undefined, { timeout: 5000 });
    await page.evaluate(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      e2e.addWorkspace({ workspaceId: "w-new", path: "C:\\new" });
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.length === 2;
    }, undefined, { timeout: 5000 });
    await page.evaluate(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      e2e.fireSettings("auto-preset");
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return e2e.records.modeFetches.length === 3;
    }, undefined, { timeout: 5000 });
    await page.evaluate(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      e2e.fireSettings("other-namespace");
    });
    await page.waitForTimeout(400);
    const recorded = await calls(page);
    assert.equal(recorded.modeFetches.length, 3, "only workspace changes and the auto-preset namespace refresh the snapshot");
  } finally {
    await page.close();
  }
});

test("the browser panel lists the recorded Windows-access directories", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [WSL, LEGACY],
      status: { distros: [], cached: [], running: [] },
    });
    await page.getByText("Windows 访问工作区", { exact: true }).waitFor({ state: "visible" });
    await page.getByText(WSL, { exact: true }).waitFor({ state: "visible" });
    await page.getByText(LEGACY, { exact: true }).waitFor({ state: "visible" });
    await page.getByText("高级：工作区与会话运行环境明细", { exact: true }).click();
    await page.getByText("未发现工作区", { exact: true }).waitFor({ state: "visible" });
    const callsNow = await calls(page);
    assert.ok(callsNow.fetches.some((entry) => entry.url === "/api/wsl-env/status"), "the panel read the status route");
  } finally {
    await page.close();
  }
});

test("the browser panel shows every workspace mode and session type count without repairing", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: modeSnapshot({
        workspaces: [
          {
            workspaceId: "w-1",
            title: "proj",
            mode: "wsl-b",
            tags: ["multi-directory", "bundle-unavailable"],
            migration: { state: "migrated" },
            sessionCount: 2,
          },
          {
            workspaceId: "w-2",
            title: "win",
            mode: "windows",
            tags: [],
            migration: { state: "not-needed" },
            sessionCount: 1,
          },
          {
            workspaceId: "w-3",
            title: "mixed",
            mode: "mixed",
            tags: ["windows-access"],
            migration: { state: "pending" },
            sessionCount: 1,
          },
        ],
        sessions: [
          modeSession({ sessionId: "s-1", type: "wsl-b" }),
          modeSession({ sessionId: "s-2", type: "wsl-b" }),
          modeSession({
            sessionId: "s-3",
            type: "legacy-wsl-a",
            repair: { needed: true, target: "wsl-a", targetAvailable: true, state: "pending" },
          }),
          modeSession({ sessionId: "s-4", type: "windows" }),
        ],
      }),
    });
    await page.getByText("Advanced: workspace and session environments", { exact: true }).click();
    await page.getByText("Workspaces", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("Sessions", { exact: true }).waitFor({ state: "visible" });
    for (const text of [
      "proj — WSL · Upgraded · Multiple folders · Execution Host bundle unavailable",
      "win — Windows",
      "mixed — Mixed folders · Upgrade pending · Windows access",
      "2 × WSL",
      "1 × Switching to WSL (legacy)",
      "1 × Windows",
    ]) {
      await page.getByText(text, { exact: true }).waitFor({ state: "visible" });
    }
    await page.getByText("Legacy WSL workspace upgrade", { exact: true }).waitFor({ state: "visible" });
    const recorded = await calls(page);
    assert.ok(
      recorded.modeFetches.some((entry) => entry.url === "/api/wsl-env/session-modes" && entry.method === "GET"),
      "the panel read the shared mode snapshot",
    );
    assert.equal(
      recorded.modeFetches.filter((entry) => String(entry.url).endsWith("/repair") || entry.method === "POST").length,
      0,
      "the panel overview never posts a session repair",
    );
    assert.ok(
      recorded.fetches.some((entry) => entry.url === "/api/wsl-env/migrations" && entry.method === "GET"),
      "the migration card still reads its own status",
    );
  } finally {
    await page.close();
  }
});

test("the browser panel reports mode loading, empty and unavailable states and retries without repairing", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshotDelayMs: 600,
      modeSnapshot: modeSnapshot({
        workspaces: [{
          workspaceId: "w-1",
          title: "proj",
          mode: "wsl-b",
          tags: [],
          migration: { state: "migrated" },
          sessionCount: 1,
        }],
        sessions: [modeSession({ sessionId: "s-1", type: "wsl-b" })],
      }),
    });
    await page.getByText("Advanced: workspace and session environments", { exact: true }).click();
    await page.getByText("Loading environments…", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("proj — WSL · Upgraded", { exact: true }).waitFor({ state: "visible" });

    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: modeSnapshot(),
    });
    await page.getByText("Advanced: workspace and session environments", { exact: true }).click();
    await page.getByText("No workspaces", { exact: true }).waitFor({ state: "visible" });

    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: "error",
    });
    await page.getByText("Advanced: workspace and session environments", { exact: true }).click();
    await page.getByText("Environments unavailable", { exact: true }).waitFor({ state: "visible" });
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    await retry.waitFor({ state: "visible" });
    await retry.click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return /** @type {Array<{ url: string, method: string }>} */ (e2e.records.modeFetches)
        .filter((entry) => entry.url === "/api/wsl-env/session-modes" && entry.method === "GET").length >= 2;
    });
    const recorded = await calls(page);
    assert.equal(
      recorded.modeFetches.filter((entry) => String(entry.url).endsWith("/repair") || entry.method === "POST").length,
      0,
      "mode loading, failure and retry never post a session repair",
    );
  } finally {
    await page.close();
  }
});

test("the browser panel offers the one-click upgrade and reports the result", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      status: { distros: [], cached: [], running: [] },
      plugin: {
        installed: "0.26.4",
        running: "0.26.4",
        status: "available",
        checkedAt: 1,
        cached: false,
        updateSupported: true,
        canUpdate: true,
        latest: {
          version: "0.27.0",
          tags: ["latest"],
          prerelease: false,
          bundle: true,
          publishedAt: "2026-11-19T00:00:00.000Z",
        },
      },
    });
    await page.getByText("插件新版本 0.27.0 可用", { exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "一键升级", exact: true }).click();
    await page.getByText("已升级到 0.27.0；刷新页面后加载新版本的面板。", { exact: true }).waitFor({ state: "visible" });
    const callsNow = await calls(page);
    assert.ok(
      callsNow.fetches.some((entry) => entry.url === "/api/wsl-env/plugin-update" && entry.method === "POST"),
      "the click posted to the upgrade route",
    );
  } finally {
    await page.close();
  }
});

test("the browser keeps the warning when the settings read throws", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL, blank: true },
      preset: "standard",
      target: "wsl",
      paths: [],
      settings: "throws",
    });
    await page.getByRole("status").waitFor({ state: "visible" });
    await page.getByRole("button", { name: "切换为 WSL 模式" }).waitFor({ state: "visible" });
  } finally {
    await page.close();
  }
});

test("the browser menu posts only a WSL workspace to the open-in-app route", async () => {
  const page = await open();
  try {
    await render(page, { slots: [], sessions: { s1: { cwd: WSL }, win: { cwd: "C:\\\\Users\\\\you" } } });
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const menu = e2e.records.menus[0];
      const items = menu.resolve({ sessionId: "s1" });
      const winItems = menu.resolve({ sessionId: "win" });
      await items[0].run();
      return {
        label: items[0].label,
        wslCount: items.length,
        winCount: winItems.length,
        fetches: e2e.records.fetches,
      };
    });
    assert.equal(result.wslCount, 1);
    assert.equal(result.winCount, 0, "a Windows folder keeps the shipped menu");
    assert.match(result.label, /VS Code/);
    assert.equal(result.fetches.length, 1);
    assert.equal(result.fetches[0].url, "/api/wsl-env/open-in-app");
    assert.equal(result.fetches[0].method, "POST");
    assert.deepEqual(JSON.parse(result.fetches[0].body), { path: WSL });
  } finally {
    await page.close();
  }
});


test("the access prompt takes focus, traps Tab and restores focus on Escape", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["overlay"],
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: "C:\\Users\\you" }] },
    });
    // A page control to return to; the prompt must not strand focus inside it.
    await page.evaluate(() => {
      const anchor = /** @type {any} */ (globalThis).document.createElement("button");
      anchor.id = "restore-target";
      anchor.textContent = "restore-target";
      /** @type {any} */ (globalThis).document.body.append(anchor);
      anchor.focus();
    });
    await page.evaluate(() => /** @type {any} */ (globalThis).__E2E__.addWorkspace({
      workspaceId: "w2",
      path: "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj",
    }));

    const dialog = page.getByRole("dialog", { name: "选择 WSL 工作区的打开方式" });
    await dialog.waitFor({ state: "visible" });
    /** @returns {Promise<string>} the focused element's text. */
    const focusedText = () => page.evaluate(() => String(/** @type {any} */ (globalThis).document.activeElement?.textContent ?? ""));
    assert.equal(await focusedText(), "在 WSL 内运行（推荐）", "the recommended choice takes focus on open");

    await page.keyboard.press("Tab");
    assert.equal(await focusedText(), "Windows 访问（经 9p 共享）", "Tab moves within the dialog");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focusedText(), "在 WSL 内运行（推荐）", "Shift+Tab cycles back");

    await page.evaluate(() => { const active = /** @type {any} */ (globalThis).document.activeElement; active?.blur?.(); });
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focusedText(), "Windows 访问（经 9p 共享）", "with nothing focused, Shift+Tab enters at the last choice");
    await page.keyboard.press("Tab");
    assert.equal(await focusedText(), "在 WSL 内运行（推荐）", "Tab from the last choice wraps to the first");

    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    const restored = await page.evaluate(() => String(/** @type {any} */ (globalThis).document.activeElement?.id ?? ""));
    assert.equal(restored, "restore-target", "closing returns focus to where it was");

    await page.evaluate(() => /** @type {any} */ (globalThis).__E2E__.addWorkspace({
      workspaceId: "w3",
      path: "\\\\wsl.localhost\\Ubuntu\\home\\you\\other",
    }));
    await dialog.waitFor({ state: "visible" });
    await page.mouse.click(4, 4);
    await dialog.waitFor({ state: "detached" });
  } finally {
    await page.close();
  }
});

test("the browser Windows-access choice records the path and switches blank workspace sessions", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["overlay"],
      workspaceServices: true,
      sessions: { s1: { sessionId: "s1", cwd: WSL, blank: true } },
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: "C:\\Users\\you", sessionIds: [] }] },
    });
    await page.evaluate((item) => /** @type {any} */ (globalThis).__E2E__.addWorkspace(item), {
      workspaceId: "w2",
      path: WSL,
      sessionIds: ["s1"],
    });
    const dialog = page.getByRole("dialog", { name: "选择 WSL 工作区的打开方式" });
    await dialog.waitFor({ state: "visible" });
    await dialog.getByRole("button", { name: "Windows 访问（经 9p 共享）" }).click();
    await dialog.waitFor({ state: "detached" });
    const recorded = await page.evaluate(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return { updates: e2e.records.updates, selects: e2e.records.selects };
    });
    assert.equal(recorded.updates.length, 1, "one settings write records the Windows-access path");
    assert.equal(recorded.updates[0].ns, "auto-preset");
    assert.equal(recorded.updates[0].revision, 7);
    assert.deepEqual(recorded.updates[0].patch.windowsWorkspaces, [WSL]);
    assert.deepEqual(recorded.selects, [["s1", "standard"]], "a blank session in the workspace moves to the host default preset");
  } finally {
    await page.close();
  }
});

test("the browser wraps the warning inside a narrow composer without horizontal overflow", async () => {
  const page = await open(420);
  try {
    await render(page, {
      slots: ["banner"],
      summary: { cwd: WSL, blank: true },
      preset: "standard",
      target: "wsl",
      paths: [],
    });
    const banner = page.getByRole("status");
    await banner.waitFor({ state: "visible" });
    const metrics = await banner.evaluate((element) => ({
      width: element.getBoundingClientRect().width,
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }));
    assert.ok(metrics.width <= 420, `the banner stays inside the viewport (${metrics.width}px)`);
    assert.ok(metrics.scroll <= metrics.client + 1, "the warning does not overflow horizontally");
    await page.getByRole("button", { name: "切换为 WSL 模式" }).waitFor({ state: "visible" });
  } finally {
    await page.close();
  }
});

/** One blocked quick-check result, as the status route stores it. */
const BLOCKED_VIEW = {
  distro: "Ubuntu",
  verdict: "blocked",
  full: false,
  repaired: false,
  repairs: [],
  repairable: ["runtime.scopes"],
  checkedAt: Date.now() - 120_000,
  cached: true,
  source: "user",
  counts: { ok: 1, warn: 1, fail: 1, info: 0, skipped: 0, unknown: 0 },
  sections: [{ section: "sandbox", ok: 0, warn: 0, fail: 1, unknown: 0 }],
  failures: [{ id: "sandbox.bwrap", detail: "bwrap 缺失", remedy: "安装 bubblewrap" }],
  warnings: [
    { id: "runtime.scopes", detail: "1 个残留 session scope" },
    { id: "session.linger", detail: "Linger 未启用" },
  ],
  checks: [
    { id: "sandbox.bwrap", title: "bubblewrap", status: "fail", detail: "bwrap 缺失", remedy: "安装 bubblewrap", section: "sandbox" },
    { id: "session.linger", title: "Linger", status: "warn", detail: "Linger 未启用", section: "session" },
  ],
  notRun: 3,
  blockers: ["sandbox.bwrap"],
};

test("the browser panel renders a blocked verdict, its rows and its remedies", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: [], cached: [BLOCKED_VIEW] },
      statusFor: { Ubuntu: BLOCKED_VIEW },
    });
    await page.getByText("异常 · 1 项", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("待修项（1）", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("sandbox.bwrap", { exact: true }).first().waitFor({ state: "visible" });
    assert.equal(await page.getByText("可自动修复", { exact: true }).count(), 0, "a quick report does not advertise repair before full diagnosis");
    await page.getByRole("button", { name: "快速检查", exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "完整诊断", exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.getByRole("button", { name: "重新检查", exact: true }).count(), 0, "the quick action keeps its name after a result");
    assert.equal(await page.getByRole("button", { name: /修复插件状态/ }).count(), 0, "a quick report does not offer a repair before full diagnosis");
    await page.getByRole("button", { name: "快速检查", exact: true }).click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string }>} */ (e2e.records.fetches);
      return fetches.filter((entry) => entry.url.endsWith("refresh=1")).length === 1;
    });
    await page.getByRole("button", { name: "快速检查", exact: true }).click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string }>} */ (e2e.records.fetches);
      return fetches.filter((entry) => entry.url.endsWith("refresh=1")).length === 2;
    });
    await page.getByText("查看检查详情（2 项）", { exact: true }).click();
    await page.getByText(/处理：安装 bubblewrap/).waitFor({ state: "visible" });
    const callsNow = await calls(page);
    assert.ok(callsNow.fetches.some((entry) => entry.url === "/api/wsl-env/status" && entry.method === "GET"), "the panel read the status list");
  } finally {
    await page.close();
  }
});

test("the browser panel renders English and understandable check details when the locale is en", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      locale: "en",
      status: { distros: ["Ubuntu"], running: [], cached: [BLOCKED_VIEW] },
      statusFor: { Ubuntu: BLOCKED_VIEW },
    });
    await page.getByRole("button", { name: "Quick check", exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Full diagnosis", exact: true }).waitFor({ state: "visible" });
    await page.getByText("Blocked · 1", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("To fix (1)", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("Warnings (2)", { exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.getByRole("button", { name: "快速检查", exact: true }).count(), 0, "no Chinese chrome leaks into the English panel");
    await page.getByText("Show check details (2)", { exact: true }).click();
    await page.getByText("Sandbox (1)", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("Result / remedy", { exact: true }).waitFor({ state: "visible" });
    // The one-line description is the check name's hover tooltip, not a row.
    await page.getByTitle("Whether the bwrap sandbox binary is installed in the distro.").waitFor({ state: "attached" });
    await page.getByText(/fix: 安装 bubblewrap/).waitFor({ state: "visible" });
  } finally {
    await page.close();
  }
});

test("the browser keeps help collapsed and supports keyboard navigation", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: [], cached: [] },
    });
    await page.getByRole("heading", { name: "发行版与环境状态", exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.locator("details[open]").count(), 0, "long explanations start collapsed");

    const helpSummary = page.getByText("检查与修复说明", { exact: true });
    await helpSummary.focus();
    assert.equal(await helpSummary.evaluate((element) => /** @type {any} */ (globalThis).document.activeElement === element), true, "the native summary is keyboard focusable");
    await helpSummary.press("Enter");
    assert.equal(await page.locator("details[open]").count(), 1, "Enter expands the focused help");

    const quickCheck = page.getByRole("button", { name: "快速检查", exact: true });
    await quickCheck.focus();
    assert.equal(await quickCheck.evaluate((element) => /** @type {any} */ (globalThis).document.activeElement === element), true, "action buttons can receive keyboard focus");
    await quickCheck.press("Enter");
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string }>} */ (e2e.records.fetches);
      return fetches.some((entry) => entry.url.endsWith("refresh=1"));
    });
  } finally {
    await page.close();
  }
});

test("the browser clears one distro's verdict and then all of them", async () => {
  const page = await open();
  try {
    const debian = { ...BLOCKED_VIEW, distro: "Debian" };
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu", "Debian"], running: [], cached: [BLOCKED_VIEW, debian] },
    });
    const rowClear = page.getByRole("button", { name: "清除", exact: true });
    assert.equal(await rowClear.count(), 2, "each checked row offers clear");
    await rowClear.first().click();
    await page.getByText("已清除 Ubuntu 的检测结果；需要时可再次检查。", { exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.getByRole("button", { name: "清除", exact: true }).count(), 1, "Debian keeps its result");
    await page.getByText("尚未检查：选择快速检查或完整诊断。检查可能启动已停止的发行版。", { exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "清除全部", exact: true }).click();
    await page.getByText("已清除全部检测结果（1 项）；发行版需要再次检查。", { exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.getByRole("button", { name: "清除", exact: true }).count(), 0, "no row has a verdict left");
    assert.equal(
      await page.getByText("尚未检查：选择快速检查或完整诊断。检查可能启动已停止的发行版。", { exact: true }).count(),
      2,
      "both rows return to the unchecked state",
    );
    assert.equal(await page.getByRole("button", { name: "快速检查", exact: true }).count(), 2, "both rows offer quick check");
    assert.equal(await page.getByRole("button", { name: "完整诊断", exact: true }).count(), 2, "both rows offer full diagnosis");
    assert.equal(await page.getByRole("button", { name: "检查", exact: true }).count(), 0, "there is no generic check button");
    assert.ok(await page.getByRole("button", { name: "清除全部", exact: true }).isDisabled(), "clear-all is disabled without results");
    const callsNow = await calls(page);
    assert.ok(
      callsNow.fetches.some((entry) => entry.url === "/api/wsl-env/status?distro=Ubuntu" && entry.method === "DELETE"),
      "the row clear deletes the named distro",
    );
    assert.ok(
      callsNow.fetches.some((entry) => entry.url === "/api/wsl-env/status" && entry.method === "DELETE"),
      "clear-all deletes every stored verdict",
    );
  } finally {
    await page.close();
  }
});

test("the browser separates full read-only diagnosis from plugin-state repair", async () => {
  const page = await open();
  try {
    const fullDiagnosis = { ...BLOCKED_VIEW, full: true, cached: false, source: "user" };
    const repaired = {
      ...BLOCKED_VIEW,
      verdict: "ready",
      full: true,
      repaired: true,
      repairs: [{ id: "runtime.scopes", title: "Session scope", status: "ok", detail: "removed 1 stale scope" }],
      repairable: [],
      counts: { ok: 2, warn: 0, fail: 0, info: 0, skipped: 0, unknown: 0 },
      failures: [],
      warnings: [],
      checks: [],
      notRun: 0,
      cached: false,
      source: "user",
    };
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: [], cached: [BLOCKED_VIEW] },
      statusFor: { Ubuntu: BLOCKED_VIEW },
      full: fullDiagnosis,
      fullDelayMs: 200,
      repair: repaired,
      repairDelayMs: 200,
    });
    await page.getByRole("button", { name: "完整诊断", exact: true }).click();
    const fullProgress = page.getByRole("status").filter({ hasText: "正在启动发行版（若已停止）并运行只读的完整诊断…" });
    await fullProgress.waitFor({ state: "visible" });
    assert.equal(await page.locator('[aria-busy="true"]').count(), 1, "the distro row exposes its busy state");
    await page.getByText(/完整诊断完成：发现 1 项插件状态可修复/).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "修复插件状态（1）", exact: true }).waitFor({ state: "visible" });
    await page.getByText("可自动修复", { exact: true }).waitFor({ state: "visible" });
    let callsNow = await calls(page);
    assert.ok(
      callsNow.fetches.some((entry) => entry.url === "/api/wsl-env/status?distro=Ubuntu&full=1" && entry.method === "GET"),
      "full diagnosis is a GET read-only request",
    );
    assert.equal(callsNow.fetches.filter((entry) => entry.method === "POST").length, 0, "diagnosis does not repair");
    await page.getByRole("button", { name: "修复插件状态（1）", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "正在启动发行版（若已停止），修复插件自有状态并复检…" }).waitFor({ state: "visible" });
    await page.getByText("插件状态修复完成：已在 Ubuntu 修复 1 项；复检通过。", { exact: true }).waitFor({ state: "visible" });
    await page.getByRole("status").filter({ hasText: "插件状态修复完成" }).waitFor({ state: "visible" });
    await page.getByText(/removed 1 stale scope/).waitFor({ state: "visible" });
    callsNow = await calls(page);
    const posts = callsNow.fetches.filter((entry) => entry.method === "POST");
    assert.equal(posts.length, 1, "repair runs only after its separate action");
    assert.equal(posts[0]?.url, "/api/wsl-env/status?distro=Ubuntu", "the repair names the distro");
  } finally {
    await page.close();
  }
});

test("the page-load background refresh leaves a full diagnosis and a repair alone", async () => {
  const page = await open();
  try {
    const repairedView = {
      ...BLOCKED_VIEW,
      verdict: "ready",
      full: true,
      repaired: true,
      repairs: [{ id: "runtime.scopes", title: "Session scope", status: "ok", detail: "removed 1 stale scope" }],
      repairable: [],
      failures: [],
      warnings: [],
      checkedAt: 1,
    };
    const backgroundFetches = async () => (await calls(page)).fetches.filter((entry) => entry.url.includes("background=1")).length;

    // A stored result older than a minute is what the page load re-checks.
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: ["Ubuntu"], cached: [{ ...BLOCKED_VIEW, full: true, checkedAt: 1 }] },
    });
    await page.getByText("可自动修复", { exact: true }).waitFor({ state: "visible" });
    await page.waitForTimeout(150);
    assert.equal(await backgroundFetches(), 0, "a full diagnosis is the user's own result: no quick re-check replaces it");

    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: ["Ubuntu"], cached: [repairedView] },
    });
    await page.getByText(/removed 1 stale scope/).waitFor({ state: "visible" });
    await page.waitForTimeout(150);
    assert.equal(await backgroundFetches(), 0, "and neither does a repair's before → after evidence");

    // The control: a stored QUICK result of the same age is re-checked.
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: ["Ubuntu"], cached: [{ ...BLOCKED_VIEW, checkedAt: 1 }] },
    });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return /** @type {Array<{ url: string }>} */ (e2e.records.fetches).some((entry) => entry.url.includes("background=1"));
    });
  } finally {
    await page.close();
  }
});

test("a check in flight disables the list refresh until its answer lands", async () => {
  const page = await open();
  try {
    const fullDiagnosis = { ...BLOCKED_VIEW, full: true, cached: false, source: "user" };
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: ["Ubuntu"], running: [], cached: [BLOCKED_VIEW] },
      statusFor: { Ubuntu: BLOCKED_VIEW },
      full: fullDiagnosis,
      fullDelayMs: 600,
    });
    const refresh = page.getByRole("button", { name: "刷新", exact: true });
    await refresh.waitFor({ state: "visible" });
    assert.equal(await refresh.isEnabled(), true, "idle, the list can be re-read");
    await page.getByRole("button", { name: "完整诊断", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "正在启动发行版（若已停止）并运行只读的完整诊断…" }).waitFor({ state: "visible" });
    // A list read now would put the row's stored result back under
    // re-enabled buttons, and a second doctor could start beside the first.
    assert.equal(await refresh.isDisabled(), true, "the refresh waits for the in-flight check");
    await page.getByText(/完整诊断完成：发现 1 项插件状态可修复/).waitFor({ state: "visible" });
    assert.equal(await refresh.isEnabled(), true, "and is back once the answer landed");
    assert.equal(await page.getByRole("button", { name: "修复插件状态（1）", exact: true }).count(), 1, "the full result is what the row shows");
  } finally {
    await page.close();
  }
});

test("the browser panel renders the 3-step onboarding guide, empty install hint, and hidden internal distros without overflow", async () => {
  const page = await open(520);
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: {
        distros: [],
        internalDistros: ["docker-desktop", "docker-desktop-data"],
        running: [],
        cached: [],
      },
    });
    await page.getByText("First-time setup guide (3 steps)", { exact: true }).waitFor({ state: "visible" });
    await page.getByText("No distros found.", { exact: true }).waitFor({ state: "visible" });
    await page.getByText(/wsl --install/).first().waitFor({ state: "visible" });
    await page.getByText("Automatically hidden internal helper distro(s) not meant for workspaces (such as Docker Desktop): docker-desktop, docker-desktop-data.", { exact: true }).waitFor({ state: "visible" });
    const overflow = await page.evaluate(() => (
      /** @type {any} */ (globalThis).document.documentElement.scrollWidth > /** @type {any} */ (globalThis).window.innerWidth
    ));
    assert.equal(overflow, false, "onboarding and empty guide wrap cleanly at narrow widths");
  } finally {
    await page.close();
  }
});

test("the browser panel offers copyable remedy commands and 2-step confirmed install/system actions", async () => {
  const page = await open();
  try {
    await page.evaluate(() => {
      const g = /** @type {any} */ (globalThis);
      g.__copied = "";
      Object.defineProperty(g.navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (/** @type {string} */ text) => { g.__copied = text; },
        },
      });
    });
    const remedyCmd = 'wsl.exe -d Ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y bubblewrap"';
    const view = {
      distro: "Ubuntu",
      verdict: "blocked",
      full: false,
      repaired: false,
      repairs: [],
      repairable: [],
      installable: true,
      systemRepairable: ["session.linger", "git.win-safe"],
      checkedAt: Date.now(),
      cached: false,
      source: "user",
      counts: { ok: 1, warn: 2, fail: 1, info: 0, skipped: 0, unknown: 0 },
      sections: [
        { section: "sandbox", ok: 0, warn: 0, fail: 1, unknown: 0 },
        { section: "session", ok: 1, warn: 1, fail: 0, unknown: 0 },
      ],
      failures: [{ id: "sandbox.bwrap", detail: "bwrap missing", remedy: remedyCmd }],
      warnings: [
        { id: "session.linger", detail: "unset", remedy: 'wsl.exe -d Ubuntu -- loginctl enable-linger "$(id -un)"' },
        { id: "git.win-safe", detail: "untrusted", remedy: 'git config --global --add safe.directory "//wsl.localhost/*"' },
      ],
      checks: [
        { id: "sandbox.bwrap", title: "bubblewrap", status: "fail", detail: "bwrap missing", remedy: remedyCmd, section: "sandbox" },
        { id: "session.systemd", title: "systemd as PID 1", status: "ok", detail: "running", section: "session" },
        { id: "session.linger", title: "Linger", status: "warn", detail: "unset", section: "session" },
      ],
      notRun: 12,
      blockers: ["sandbox.bwrap"],
    };
    const installedView = {
      ...view,
      verdict: "ready",
      repaired: true,
      installable: false,
      systemRepairable: [],
      repairs: [{ id: "fix.install", title: "Package installation", status: "ok", detail: "completed" }],
      failures: [],
      warnings: [],
    };
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: ["Ubuntu"], running: [], cached: [view] },
      repair: installedView,
    });

    const copyBtn = page.getByRole("button", { name: `Copy command: ${remedyCmd}`, exact: true });
    await copyBtn.waitFor({ state: "visible" });
    await copyBtn.click();
    await page.getByRole("button", { name: `Copy command: ${remedyCmd}` }).filter({ hasText: "Copied" }).waitFor({ state: "visible" });
    const copied = await page.evaluate(() => /** @type {any} */ (globalThis).__copied);
    assert.equal(copied, remedyCmd, "clipboard received the self-contained command");

    await page.getByRole("button", { name: "Fix system setup (2)", exact: true }).click();
    await page.getByRole("button", { name: "Confirm apply", exact: true }).waitFor({ state: "visible" });
    assert.equal((await calls(page)).fetches.filter((entry) => entry.method === "POST").length, 0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "Confirm apply", exact: true }).count(), 0);

    await page.getByRole("button", { name: "Install bubblewrap", exact: true }).click();
    await page.getByRole("button", { name: "Confirm install (root)", exact: true }).waitFor({ state: "visible" });
    assert.equal((await calls(page)).fetches.filter((entry) => entry.method === "POST").length, 0);
    await page.getByRole("button", { name: "Confirm install (root)", exact: true }).click();
    await page.getByText(/completed/).waitFor({ state: "visible" });
    const posts = (await calls(page)).fetches.filter((entry) => entry.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.url, "/api/wsl-env/status?distro=Ubuntu&action=install");
  } finally {
    await page.close();
  }
});

test("an empty cache probe tells a cold install how to authorize and create its first cache root", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: ["Ubuntu"], cached: [], running: [] },
      policyDetect: { distro: "Ubuntu", detectedPresets: [], detectedPaths: [] },
    });

    await page.getByText("Sandbox & toolchain cache policy", { exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Detect caches", exact: true }).click();
    const notice = page.getByRole("status").filter({
      hasText: "No preset cache directories exist in Ubuntu yet.",
    });
    await notice.waitFor({ state: "visible" });
    assert.match(await notice.innerText(), /select the presets your toolchains need.*create missing dirs.*then save/i);

    const npmPreset = page.getByRole("button", { name: /npm \(~\/\.npm\)/ });
    assert.equal(await npmPreset.getAttribute("aria-pressed"), "false");
    await npmPreset.click();
    await page.waitForFunction(() => {
      const button = [.../** @type {any} */ (globalThis).document.querySelectorAll("button")].find((candidate) =>
        candidate.textContent?.includes("npm (~/.npm)"));
      return button?.getAttribute("aria-pressed") === "true";
    });
    await page.getByRole("button", { name: "Create missing dirs", exact: true }).click();
    await page.getByText(/Created in Ubuntu:/).waitFor({ state: "visible" });
    const mkdir = (await calls(page)).fetches
      .filter((entry) => entry.url === "/api/wsl-env/policy" && entry.method === "POST")
      .map((entry) => JSON.parse(entry.body))
      .find((body) => body.action === "mkdir");
    assert.deepEqual(mkdir, { action: "mkdir", distro: "Ubuntu", paths: ["~/.npm"] });
  } finally {
    await page.close();
  }
});

test("the policy card keeps its editor unavailable when the policy request fails", async () => {
  const page = await open();
  try {
    await render(page, { slots: ["panel"], locale: "en", policyLoadFailure: true });

    await page.getByText("Policy backend unavailable", { exact: true }).waitFor({ state: "visible" });
    assert.equal(await page.getByRole("button", { name: "Save & sync policy", exact: true }).count(), 0);
  } finally {
    await page.close();
  }
});

test("the policy card adds, deduplicates, removes, and saves custom paths", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      status: { distros: ["Ubuntu"], cached: [], running: [] },
    });

    const inputs = page.getByPlaceholder("Add distro path (e.g. ~/.cache/pip)", { exact: true });
    await inputs.nth(0).fill("~/.cache/my-tool");
    await inputs.nth(0).press("Enter");
    await inputs.nth(0).fill("~/.cache/my-tool");
    await inputs.nth(0).press("Enter");
    assert.equal(await page.getByRole("button", { name: "Remove ~/.cache/my-tool", exact: true }).count(), 1);

    await inputs.nth(0).fill("~/.cache/temporary");
    await inputs.nth(0).press("Enter");
    await page.getByRole("button", { name: "Remove ~/.cache/temporary", exact: true }).click();
    assert.equal(await page.getByRole("button", { name: "Remove ~/.cache/temporary", exact: true }).count(), 0);

    await inputs.nth(1).fill("~/.config/my-tool");
    await inputs.nth(1).locator("xpath=..").getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("button", { name: "Save & sync policy", exact: true }).click();
    await page.getByText(/Saved to/).waitFor({ state: "visible" });

    const saved = (await calls(page)).fetches
      .filter((entry) => entry.url === "/api/wsl-env/policy" && entry.method === "POST")
      .map((entry) => JSON.parse(entry.body))
      .find((body) => body.action === undefined);
    assert.deepEqual(saved?.writableRoots, ["~/.cache/my-tool"]);
    assert.deepEqual(saved?.denyReads, ["~/.config/my-tool"]);
  } finally {
    await page.close();
  }
});

test("the browser panel policy card configures postures, detects caches, warns on denyReads, and saves/resets", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: ["Ubuntu"], cached: [], running: [] },
    });

    await page.getByText("Sandbox & toolchain cache policy", { exact: true }).waitFor({ state: "visible" });
    await page.getByLabel("Default distro", { exact: true }).selectOption("Ubuntu");
    await page.getByLabel("Session sandbox", { exact: true }).selectOption("false");
    await page.getByLabel("Agent backend", { exact: true }).selectOption("shell");
    await page.getByRole("button", { name: "Detect caches", exact: true }).click();
    await page.getByText(/Detected in Ubuntu:/).waitFor({ state: "visible" });

    await page.getByRole("button", { name: "Create missing dirs", exact: true }).click();
    await page.getByText(/Created in Ubuntu:/).waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string }>} */ (e2e.records.fetches);
      return fetches.some((entry) => entry.url === "/api/wsl-env/status?distro=Ubuntu&refresh=1");
    });

    await page.getByRole("button", { name: "+ SSH (~/.ssh)", exact: true }).click();
    await page.getByText(/denyReads works best with Strict socket isolation/).waitFor({ state: "visible" });

    await page.getByRole("button", { name: "Strict (socket + interop masked)", exact: true }).click();
    assert.equal(await page.getByText(/denyReads works best with Strict socket isolation/).count(), 0);

    await page.getByRole("button", { name: "Save & sync policy", exact: true }).click();
    await page.getByText(/Saved to/).waitFor({ state: "visible" });

    const recorded = await calls(page);
    const policyPosts = recorded.fetches
      .filter((entry) => entry.url === "/api/wsl-env/policy" && entry.method === "POST")
      .map((entry) => JSON.parse(entry.body));
    const mkdirPost = policyPosts.find((body) => body.action === "mkdir");
    assert.deepEqual(mkdirPost, {
      action: "mkdir",
      distro: "Ubuntu",
      paths: ["~/.npm", "~/.cargo/registry", "~/.cargo/git"],
    });
    const savedBody = policyPosts.find((body) => body.action === undefined);
    assert.ok(savedBody !== undefined);
    assert.equal(savedBody.distro, "Ubuntu");
    assert.equal(savedBody.sessionSandbox, "false");
    assert.equal(savedBody.agentBackend, "shell");
    assert.deepEqual(savedBody.writableRoots, ["~/.npm", "~/.cargo/registry", "~/.cargo/git"]);
    assert.deepEqual(savedBody.denyReads, ["~/.ssh"]);
    assert.equal(savedBody.socketIsolation, "strict");
    assert.equal(savedBody.interopVisibility, "masked");
    assert.equal(Object.hasOwn(savedBody, "maskWindowsDrive"), false, "the removed boolean alias is not sent");

    // The scope selector edits one distro's own override: it starts as a copy
    // of the shared list, and saving writes the per-distro map instead of
    // demanding the same roots of every distro.
    await page.getByLabel("Path scope", { exact: true }).selectOption("Ubuntu");
    await page.getByRole("button", { name: "+ Go (~/go/pkg/mod)", exact: true }).click();
    await page.getByRole("button", { name: "Save & sync policy", exact: true }).click();
    await page.getByText(/Saved to/).waitFor({ state: "visible" });
    const scoped = (await calls(page)).fetches
      .filter((entry) => entry.url === "/api/wsl-env/policy" && entry.method === "POST")
      .map((entry) => JSON.parse(entry.body))
      .filter((body) => body.action === undefined)
      .at(-1);
    assert.deepEqual(scoped?.writableRootsByDistro, {
      Ubuntu: ["~/.npm", "~/.cargo/registry", "~/.cargo/git", "~/go/pkg/mod"],
    });

    await page.getByRole("button", { name: "Reset defaults", exact: true }).click();
    await page.getByRole("button", { name: "Confirm reset", exact: true }).click();
    await page.getByText(/Reset policy overrides/).waitFor({ state: "visible" });
  } finally {
    await page.close();
  }
});

test("the policy card warns and confirms before disabling the Layer B daemon outer sandbox", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: ["Ubuntu"], cached: [], running: [] },
    });

    await page.getByText("Sandbox & toolchain cache policy", { exact: true }).waitFor({ state: "visible" });
    await page.getByLabel("Layer B daemon outer sandbox", { exact: true }).selectOption("danger-full-access");
    await page.getByText(/Disables the outer bwrap around the Layer B WSL daemon/).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Save & sync policy", exact: true }).click();
    await page.getByText(/Disable the Layer B WSL daemon's outer bwrap/).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Confirm save", exact: true }).click();
    await page.getByText(/Saved to/).waitFor({ state: "visible" });

    const saved = (await calls(page)).fetches
      .filter((entry) => entry.url === "/api/wsl-env/policy" && entry.method === "POST")
      .map((entry) => JSON.parse(entry.body))
      .find((body) => body.action === undefined);
    assert.equal(saved?.execHostSandboxMode, "danger-full-access");
  } finally {
    await page.close();
  }
});

test("the policy card toggles allowDevices KVM with risk note, confirmation, and clean disable", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: { distros: ["Ubuntu"], cached: [], running: [] },
    });

    await page.getByText("Sandbox & toolchain cache policy", { exact: true }).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "+ KVM (/dev/kvm)", exact: true }).click();
    await page.getByText(/Passing \/dev\/kvm into confined profiles widens the kernel attack surface/).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Save & sync policy", exact: true }).click();
    await page.getByText(/Enable device passthrough \(kvm\)/).waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Confirm save", exact: true }).click();
    await page.getByText(/Saved to/).waitFor({ state: "visible" });

    await page.getByRole("button", { name: "✓ KVM (/dev/kvm)", exact: true }).click();
    assert.equal(await page.getByText(/Passing \/dev\/kvm into confined profiles widens the kernel attack surface/).count(), 0);
    await page.getByRole("button", { name: "Save & sync policy", exact: true }).click();
    await page.getByText(/Saved to/).waitFor({ state: "visible" });

    const policyPosts = (await calls(page)).fetches
      .filter((entry) => entry.url === "/api/wsl-env/policy" && entry.method === "POST")
      .map((entry) => JSON.parse(entry.body))
      .filter((body) => body.action === undefined);
    assert.deepEqual(policyPosts[0]?.allowDevices, ["kvm"]);
    assert.deepEqual(policyPosts[1]?.allowDevices, []);
  } finally {
    await page.close();
  }
});

test("the panel surfaces Electron download failure with mirror hint, busy retry, failure notice, and successful retry", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      locale: "en",
      paths: [],
      status: {
        distros: ["Ubuntu"],
        cached: [],
        running: [],
        remoteWorkspaces: {
          hosts: ["wsl-Ubuntu"],
          runtime: [{ distro: "Ubuntu", phase: "error", message: "connect ETIMEDOUT 140.82.116.3:443", timestamp: 1 }],
          electronSource: "https://github.com/electron/electron/releases/download",
          fileBridge: false,
          toolBridge: false,
          workspaceChanges: [],
        },
      },
      runtimeRetryDelayMs: 180,
      runtimeRetries: [
        { ok: false, error: "still offline from mirror too" },
        {
          ok: true,
          remoteWorkspaces: {
            hosts: ["wsl-Ubuntu"],
            runtime: [{ distro: "Ubuntu", phase: "ready", timestamp: 2 }],
            electronSource: "https://github.com/electron/electron/releases/download",
            fileBridge: true,
            toolBridge: false,
            workspaceChanges: [],
          },
        },
      ],
    });

    await page.getByText(/connect ETIMEDOUT 140\.82\.116\.3:443/).waitFor({ state: "visible" });
    await page.getByText(/https:\/\/npmmirror\.com\/mirrors\/electron/).first().waitFor({ state: "visible" });
    await page.locator('button[title="electronSource: https://npmmirror.com/mirrors/electron"]').waitFor({ state: "visible" });

    await page.getByRole("button", { name: "Retry download", exact: true }).click();
    const busy = page.getByRole("button", { name: "Retrying…", exact: true });
    await busy.waitFor({ state: "visible" });
    assert.equal(await busy.isDisabled(), true, "retry button is disabled while the download retry is running");

    await page.locator('[role="alert"]').filter({ hasText: "still offline from mirror too" }).first().waitFor({ state: "visible" });
    const retryAgain = page.getByRole("button", { name: "Retry download", exact: true });
    await retryAgain.waitFor({ state: "visible" });
    assert.equal(await retryAgain.isDisabled(), false, "retry button is usable again after failure");

    await retryAgain.click();
    await page.getByText(/Ubuntu ready/).first().waitFor({ state: "visible" });
    assert.equal(await page.getByText(/connect ETIMEDOUT 140\.82\.116\.3:443/).count(), 0, "error box cleared after successful retry");

    const retryPosts = (await calls(page)).fetches.filter((entry) => entry.url.includes("action=runtime-retry"));
    assert.equal(retryPosts.length, 2);
    assert.ok(retryPosts.every((entry) => entry.method === "POST" && entry.url.includes("distro=Ubuntu")));
  } finally {
    await page.close();
  }
});

test("the browser creates a Layer B placeholder when a WSL folder is added through workspaces.create", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      status: { distros: [], cached: [], running: [] },
    });
    const result = await createWorkspace(page, { path: WSL });
    assert.equal(result.error, null);
    const statusIndex = result.fetches.findIndex((entry) => entry.url === "/api/wsl-env/migrations" && entry.method === "GET");
    const placeIndex = result.fetches.findIndex((entry) => entry.url === "/api/wsl-env/remote-workspaces" && entry.method === "POST");
    assert.ok(statusIndex >= 0, "the add flow read the migration switch");
    assert.ok(placeIndex > statusIndex, "the add flow placed the workspace after reading the switch");
    assert.deepEqual(JSON.parse(result.fetches[placeIndex].body), { host: "wsl-Ubuntu", remoteCwd: "/home/you/proj" });
    assert.equal(result.created.path, REMOTE_PLACEHOLDER);
    assert.deepEqual(result.workspaceCreates, [REMOTE_PLACEHOLDER], "the catalog receives the placeholder path, not the UNC path");
  } finally {
    await page.close();
  }
});

test("the browser keeps a non-WSL folder on the shipped workspaces.create path", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      status: { distros: [], cached: [], running: [] },
    });
    const windowsPath = "C:\\Users\\you\\project";
    const result = await createWorkspace(page, { path: windowsPath });
    assert.equal(result.error, null);
    assert.equal(result.created.path, windowsPath);
    assert.deepEqual(result.workspaceCreates, [windowsPath]);
    assert.equal(
      result.fetches.some((entry) => entry.url === "/api/wsl-env/migrations" || entry.url === "/api/wsl-env/remote-workspaces"),
      false,
      "a non-WSL path neither reads the migration switch nor places a placeholder",
    );
  } finally {
    await page.close();
  }
});

test("the browser keeps Layer A when the migration switch opts out or the official bundle is absent", async () => {
  const page = await open();
  try {
    const base = { slots: [], workspaceServices: true, status: { distros: [], cached: [], running: [] } };
    await render(page, {
      ...base,
      migration: {
        ok: true,
        defaultMode: "a",
        autoMigrate: true,
        officialBundleAvailable: true,
        journal: null,
      },
    });
    const optedOut = await createWorkspace(page, { path: WSL });
    assert.equal(optedOut.error, null);
    assert.deepEqual(optedOut.workspaceCreates, [WSL], "defaultMode a keeps the UNC workspace");
    assert.equal(optedOut.fetches.some((entry) => entry.url === "/api/wsl-env/remote-workspaces"), false);
    assert.ok(optedOut.fetches.some((entry) => entry.url === "/api/wsl-env/migrations"), "the switch was still read");

    await render(page, {
      ...base,
      migration: { ok: false, officialBundleAvailable: false, error: "workspace migration is unavailable" },
      migrationHttpStatus: 404,
    });
    const unavailable = await createWorkspace(page, { path: WSL });
    assert.equal(unavailable.error, null);
    assert.deepEqual(unavailable.workspaceCreates, [WSL], "a 404 that names an unavailable bundle keeps Layer A");
    assert.equal(unavailable.fetches.some((entry) => entry.url === "/api/wsl-env/remote-workspaces"), false);
  } finally {
    await page.close();
  }
});

test("the browser does not install the conversion without the official exec host option", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      execHostOption: "missing",
      status: { distros: [], cached: [], running: [] },
    });
    const result = await createWorkspace(page, { path: WSL });
    assert.equal(result.error, null);
    assert.deepEqual(result.workspaceCreates, [WSL], "the shipped create path receives the WSL path unchanged");
    assert.equal(
      result.fetches.some((entry) => entry.url === "/api/wsl-env/migrations" || entry.url === "/api/wsl-env/remote-workspaces"),
      false,
      "no conversion wrapper runs without the official service",
    );
  } finally {
    await page.close();
  }
});

test("the browser leaves workspaces.create untouched when the host cannot create workspaces", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      workspacesCreate: false,
      status: { distros: [], cached: [], running: [] },
    });
    const create = await page.evaluate(() => typeof /** @type {any} */ (globalThis).__E2E__.getServices().workspaces.create);
    assert.equal(create, "undefined");
  } finally {
    await page.close();
  }
});

test("the browser conversion wrapper runs its guards and releases a no-op cleanup", async () => {
  const page = await open();
  try {
    const result = await page.evaluate(() => {
      const install = /** @type {any} */ (globalThis).__E2E__.installWorkspaceConversion;
      const noWorkspaces = install({ get: () => undefined });
      noWorkspaces();
      const noCreate = install({ get: () => ({ list: { getSnapshot: () => ({ phase: "ready", items: [] }) } }) });
      noCreate();
      const lockedCreate = async () => ({ path: "unchanged" });
      const locked = {};
      Object.defineProperty(locked, "create", {
        enumerable: true,
        configurable: false,
        get: () => lockedCreate,
      });
      const unreplaceable = install({ get: () => locked });
      unreplaceable();
      return {
        noWorkspaces: typeof noWorkspaces,
        noCreate: typeof noCreate,
        unreplaceable: typeof unreplaceable,
        stillLocked: locked.create === lockedCreate,
      };
    });
    assert.equal(result.noWorkspaces, "function");
    assert.equal(result.noCreate, "function");
    assert.equal(result.unreplaceable, "function");
    assert.equal(result.stillLocked, true, "a create method that cannot be replaced stays the original");
  } finally {
    await page.close();
  }
});

test("the browser falls back to Layer B when the migration status cannot be read", async () => {
  const page = await open();
  try {
    const base = { slots: [], workspaceServices: true, status: { distros: [], cached: [], running: [] } };
    const cases = [
      { name: "network failure", scenario: { migrationFailure: "network" } },
      { name: "unparseable body", scenario: { migrationFailure: "invalid" } },
      { name: "non-2xx answer without an explicit bundle flag", scenario: { migration: { error: "status unavailable" }, migrationHttpStatus: 503 } },
    ];
    for (const { name, scenario } of cases) {
      await render(page, { ...base, ...scenario });
      const result = await createWorkspace(page, { path: WSL });
      assert.equal(result.error, null, `${name}: the add flow still completes`);
      assert.deepEqual(result.workspaceCreates, [REMOTE_PLACEHOLDER], `${name}: the default Layer B path is used`);
      assert.ok(
        result.fetches.some((entry) => entry.url === "/api/wsl-env/remote-workspaces" && entry.method === "POST"),
        `${name}: a placeholder is placed`,
      );
    }
  } finally {
    await page.close();
  }
});

test("the browser rejects the add when the Layer B placeholder cannot be placed", async () => {
  const page = await open();
  try {
    const base = { slots: [], workspaceServices: true, status: { distros: [], cached: [], running: [] } };
    const cases = [
      { name: "route refusal", scenario: { remoteCreate: "refuse" }, message: "placing the remote workspace failed" },
      { name: "unparseable answer", scenario: { remoteCreate: "invalid" }, message: `could not create a WSL workspace for ${WSL}` },
      { name: "answer without a path", scenario: { remoteCreate: {} }, message: `could not create a WSL workspace for ${WSL}` },
    ];
    for (const { name, scenario, message } of cases) {
      await render(page, { ...base, ...scenario });
      const result = await createWorkspace(page, { path: WSL });
      assert.equal(result.error, message, `${name}: the failure reaches the caller`);
      assert.deepEqual(result.workspaceCreates, [], `${name}: no workspace is added`);
    }
  } finally {
    await page.close();
  }
});

test("the browser panel shows a skipped migration with its reason and retries it", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      migration: {
        ok: true,
        defaultMode: "b",
        autoMigrate: true,
        officialBundleAvailable: true,
        journal: {
          version: 1,
          migrationVersion: 1,
          startedAt: "2026-12-24T00:00:00.000Z",
          completedAt: "2026-12-24T00:01:00.000Z",
          entries: {
            "w-skipped": {
              workspaceId: "w-skipped",
              environmentId: "env-1",
              title: "legacy-project",
              before: [{ kind: "dir", path: WSL }],
              state: "skipped",
              reason: "the workspace uses more than one directory",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
          },
        },
      },
    });
    const card = page.locator("section").filter({ hasText: "旧版 WSL 工作区升级" });
    await card.getByText("legacy-project", { exact: true }).waitFor({ state: "visible" });
    const pill = card.getByText("升级跳过", { exact: true });
    await pill.waitFor({ state: "visible" });
    await card.getByText(WSL, { exact: true }).waitFor({ state: "visible" });
    await card.getByText("the workspace uses more than one directory", { exact: true }).waitFor({ state: "visible" });
    const retryBtn = card.getByRole("button", { name: "重试升级", exact: true });
    const cardBox = await card.boundingBox();
    const pillBox = await pill.boundingBox();
    const btnBox = await retryBtn.boundingBox();
    assert.ok(cardBox !== null && pillBox !== null && btnBox !== null, "card, pill, and retry button have layout boxes");
    assert.ok(btnBox.width < 160 && btnBox.width < cardBox.width * 0.5, `retry button must stay compact (got ${btnBox.width}px in ${cardBox.width}px card)`);
    const pillCenterY = pillBox.y + pillBox.height / 2;
    const btnCenterY = btnBox.y + btnBox.height / 2;
    assert.ok(Math.abs(pillCenterY - btnCenterY) < 12, `pill and retry button should align horizontally (delta=${Math.abs(pillCenterY - btnCenterY)}px)`);
    assert.ok(pillBox.x + pillBox.width <= btnBox.x, "pill must not overlap the retry button");
    await retryBtn.click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string, method: string }>} */ (e2e.records.fetches);
      return fetches.some((entry) => entry.url === "/api/wsl-env/migrations/retry" && entry.method === "POST")
        && fetches.filter((entry) => entry.url === "/api/wsl-env/migrations" && entry.method === "GET").length >= 2;
    });
    const recorded = await calls(page);
    const retry = recorded.fetches.find((entry) => entry.url === "/api/wsl-env/migrations/retry");
    assert.ok(retry !== undefined, "the retry button posted to the retry route");
    assert.equal(retry.method, "POST");
    assert.deepEqual(JSON.parse(retry.body), { workspaceIds: ["w-skipped"] });
    const migrationGets = recorded.fetches.filter((entry) => entry.url === "/api/wsl-env/migrations" && entry.method === "GET");
    assert.ok(migrationGets.length >= 2, "the panel reloaded the migration status after the retry");
  } finally {
    await page.close();
  }
});

test("the browser panel guides to the bundle and still rolls back without it", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      migration: {
        ok: true,
        defaultMode: "b",
        autoMigrate: true,
        officialBundleAvailable: false,
        journal: {
          version: 1,
          migrationVersion: 1,
          startedAt: "2026-12-24T00:00:00.000Z",
          completedAt: "2026-12-24T00:01:00.000Z",
          entries: {
            "w-migrated": {
              workspaceId: "w-migrated",
              environmentId: "env-1",
              title: "migrated-project",
              before: [{ kind: "dir", path: WSL }],
              after: [{ kind: "dir", path: REMOTE_PLACEHOLDER }],
              state: "migrated",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
            "w-rolled": {
              workspaceId: "w-rolled",
              environmentId: "env-2",
              title: "rolled-back-project",
              before: [{ kind: "dir", path: WSL }],
              state: "rolledBack",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
          },
        },
      },
    });
    await page.getByText(/升级旧版 WSL 工作区需要启用官方 Execution Host 扩展包/u).waitFor({ state: "visible" });
    const again = page.getByRole("button", { name: "再次升级", exact: true });
    await again.waitFor({ state: "visible" });
    assert.equal(await again.isDisabled(), true, "migrating again waits for the official bundle");
    await page.getByRole("button", { name: "回滚", exact: true }).click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string, method: string }>} */ (e2e.records.fetches);
      return fetches.some((entry) => entry.url === "/api/wsl-env/migrations/rollback" && entry.method === "POST");
    });
    const recorded = await calls(page);
    const rollback = recorded.fetches.find((entry) => entry.url === "/api/wsl-env/migrations/rollback");
    assert.ok(rollback !== undefined, "rollback still posts without the bundle");
    assert.deepEqual(JSON.parse(rollback.body), { workspaceId: "w-migrated" });
  } finally {
    await page.close();
  }
});

test("the browser panel renders mixed migration states, collapses extra upgraded entries, and covers empty/error states", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      migration: {
        ok: true,
        defaultMode: "b",
        autoMigrate: true,
        officialBundleAvailable: true,
        journal: {
          version: 1,
          migrationVersion: 1,
          startedAt: "2026-12-24T00:00:00.000Z",
          entries: {
            "w-m1": { workspaceId: "w-m1", environmentId: "e-1", title: "mig-1", before: [{ kind: "dir", path: WSL }], state: "migrated", updatedAt: "2026-12-24T00:01:00.000Z" },
            "w-m2": { workspaceId: "w-m2", environmentId: "e-2", title: "mig-2", before: [{ kind: "dir", path: WSL }], state: "migrated", updatedAt: "2026-12-24T00:01:00.000Z" },
            "w-m3": { workspaceId: "w-m3", environmentId: "e-3", title: "mig-3", before: [{ kind: "dir", path: WSL }], state: "migrated", updatedAt: "2026-12-24T00:01:00.000Z" },
            "w-m4": { workspaceId: "w-m4", environmentId: "e-4", title: "mig-4", before: [{ kind: "dir", path: WSL }], state: "migrated", updatedAt: "2026-12-24T00:01:00.000Z" },
            "w-fail": {
              workspaceId: "w-fail",
              environmentId: "e-f",
              title: "failed-proj",
              host: "wsl-Ubuntu",
              remoteCwd: "/home/you/failed",
              before: [{ kind: "dir", path: WSL }],
              state: "failed",
              reason: "placeholder write failed",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
            "w-pending": {
              workspaceId: "w-pending",
              environmentId: "e-p",
              title: "pending-proj",
              before: [{ kind: "dir", path: WSL }, { kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\you\\extra" }],
              state: "pending",
              reason: "interrupted during switch",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
            "w-skip": {
              workspaceId: "w-skip",
              environmentId: "e-s",
              title: "skipped-proj",
              remoteCwd: "/home/you/skipped",
              before: [{ kind: "dir", path: WSL }],
              state: "skipped",
              reason: "multiple folders",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
            "w-rolled": {
              workspaceId: "w-rolled",
              environmentId: "e-r",
              title: "rolled-proj",
              before: [],
              state: "rolledBack",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
            "w-m5": { workspaceId: "w-m5", environmentId: "e-5", title: "mig-5", before: [{ kind: "dir", path: WSL }], state: "migrated", updatedAt: "2026-12-24T00:01:00.000Z" },
            "w-m6": { workspaceId: "w-m6", environmentId: "e-6", title: "mig-6", before: [{ kind: "dir", path: WSL }], state: "migrated", updatedAt: "2026-12-24T00:01:00.000Z" },
          },
        },
      },
    });
    const card = page.locator("section").filter({ hasText: "旧版 WSL 工作区升级" });
    for (const label of ["已升级 6", "跳过 1", "失败 1", "已回滚 1", "待处理 1", "Ubuntu: /home/you/failed", `${WSL} (+1)`, "/home/you/skipped"]) {
      await card.getByText(label, { exact: true }).waitFor({ state: "visible" });
    }
    const expandToggle = card.getByRole("button", { name: "展开其余 3 个已升级工作区（共 10 项）", exact: true });
    await expandToggle.waitFor({ state: "visible" });
    assert.equal(await expandToggle.getAttribute("aria-expanded"), "false");
    assert.equal(await card.getByText("mig-4", { exact: true }).count(), 0);
    for (const btnName of ["重试升级", "回滚", "再次升级"]) {
      const box = await card.getByRole("button", { name: btnName, exact: true }).first().boundingBox();
      assert.ok(box !== null && box.width < 160, `${btnName} button must stay compact (got ${box?.width}px)`);
    }
    await expandToggle.click();
    const collapseToggle = card.getByRole("button", { name: "收起已升级工作区", exact: true });
    await collapseToggle.waitFor({ state: "visible" });
    assert.equal(await collapseToggle.getAttribute("aria-expanded"), "true");
    await card.getByText("mig-4", { exact: true }).waitFor({ state: "visible" });
    await card.getByText("mig-6", { exact: true }).waitFor({ state: "visible" });
    await collapseToggle.click();
    await expandToggle.waitFor({ state: "visible" });

    const legacySnapshot = modeSnapshot({
      workspaces: [{
        workspaceId: "w-legacy",
        title: "legacy-a",
        mode: "wsl-a",
        tags: [],
        migration: { state: "pending" },
        sessionCount: 1,
      }],
      sessions: [modeSession({ sessionId: "s-1", type: "wsl-a" })],
    });
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: legacySnapshot,
      migration: {
        ok: true,
        defaultMode: "b",
        autoMigrate: true,
        officialBundleAvailable: true,
        journal: { version: 1, migrationVersion: 1, startedAt: "2026-12-24T00:00:00.000Z", entries: {} },
      },
    });
    await page.getByText("尚无旧版工作区升级记录。", { exact: true }).waitFor({ state: "visible" });

    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: legacySnapshot,
      migration: { ok: false, error: "migration route failed" },
    });
    await page.getByText("migration route failed", { exact: true }).waitFor({ state: "visible" });

    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: legacySnapshot,
      migration: { ok: false, officialBundleAvailable: false },
    });
    await page.getByText(/升级旧版 WSL 工作区需要启用官方 Execution Host 扩展包/u).waitFor({ state: "visible" });

    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      modeSnapshot: legacySnapshot,
      migrationFailure: "network",
    });
    await page.getByText("migration status route unreachable", { exact: true }).waitFor({ state: "visible" });
  } finally {
    await page.close();
  }
});

test("the browser panel migrates a rolledBack workspace again", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      paths: [],
      status: { distros: [], cached: [], running: [] },
      migration: {
        ok: true,
        defaultMode: "b",
        autoMigrate: true,
        officialBundleAvailable: true,
        journal: {
          version: 1,
          migrationVersion: 1,
          startedAt: "2026-12-24T00:00:00.000Z",
          completedAt: "2026-12-24T00:01:00.000Z",
          entries: {
            "w-rolled": {
              workspaceId: "w-rolled",
              environmentId: "env-1",
              title: "rolled-back-project",
              before: [{ kind: "dir", path: WSL }],
              state: "rolledBack",
              updatedAt: "2026-12-24T00:01:00.000Z",
            },
          },
        },
      },
    });
    const again = page.getByRole("button", { name: "再次升级", exact: true });
    await again.waitFor({ state: "visible", timeout: 30000 });
    assert.equal(await again.isDisabled(), false, "the rolledBack action is enabled when the bundle is available");
    await again.click();
    await page.waitForFunction(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const fetches = /** @type {Array<{ url: string, method: string }>} */ (e2e.records.fetches);
      return fetches.some((entry) => entry.url === "/api/wsl-env/migrations/retry" && entry.method === "POST");
    });
    const recorded = await calls(page);
    const retry = recorded.fetches.find((entry) => entry.url === "/api/wsl-env/migrations/retry");
    assert.ok(retry !== undefined, "the rolledBack entry retried through the existing retry route");
    assert.deepEqual(JSON.parse(retry.body), { workspaceIds: ["w-rolled"] });
  } finally {
    await page.close();
  }
});

test("the installed display adapter maps remote snapshots and rewrites Open in app and desktop file paths", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      locale: "en",
      desktopFiles: true,
      status: { distros: ["Ubuntu"], cached: [], running: [] },
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: REMOTE_PLACEHOLDER }] },
    });
    await page.waitForFunction((cwd) => {
      const services = /** @type {any} */ (globalThis).__E2E__.getServices();
      return services.sessions.list.getSnapshot().byId.s1?.cwd === cwd;
    }, REMOTE_CWD);
    await page.evaluate(() => /** @type {any} */ (globalThis).__E2E__.getServices().workspaces.list.getSnapshot());
    await page.waitForFunction((cwd) => {
      const services = /** @type {any} */ (globalThis).__E2E__.getServices();
      return services.workspaces.list.getSnapshot().items[0]?.path === cwd;
    }, REMOTE_CWD);

    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const file = "/home/you/project/src/app.ts";
      await /** @type {any} */ (globalThis).fetch("/open-in-app/open", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: file }),
      });
      await services["remote:desktopFiles"].open({ path: file });
      await services["remote:desktopFiles"].applications({ path: "/home/you/project" });
      const stat = await services["remote:workspaceFiles"].stat("s1", { path: file });
      const read = await services["remote:workspaceFiles"].read("s1", { path: "/home/you/project/README.md" });
      return {
        fetches: e2e.records.fetches,
        desktopOpens: e2e.records.desktopOpens,
        desktopApplications: e2e.records.desktopApplications,
        workspaceFileCalls: e2e.records.workspaceFileCalls,
        stat,
        read,
      };
    });
    const expectedFile = "\\\\wsl.localhost\\Ubuntu\\home\\you\\project\\src\\app.ts";
    const expectedDir = "\\\\wsl.localhost\\Ubuntu\\home\\you\\project";
    const openPost = result.fetches.find((/** @type {any} */ entry) => entry.url === "/open-in-app/open");
    assert.deepEqual(JSON.parse(openPost?.body), { path: expectedFile });
    assert.deepEqual(result.desktopOpens, [{ path: expectedFile }]);
    assert.deepEqual(result.desktopApplications, [{ path: expectedDir }]);
    assert.deepEqual(result.workspaceFileCalls, [
      { method: "stat", sessionId: "s1", path: { path: `${REMOTE_PLACEHOLDER}\\src\\app.ts` }, rest: [] },
      { method: "read", sessionId: "s1", path: { path: `${REMOTE_PLACEHOLDER}\\README.md` }, rest: [] },
    ]);
    assert.deepEqual(result.stat, { path: "/home/you/project/src/app.ts", absolutePath: "/home/you/project/src/app.ts", kind: "file" });
    assert.deepEqual(result.read, { path: "/home/you/project/README.md", text: "hello" });
    const resolves = result.fetches.filter((/** @type {any} */ entry) => entry.url === "/api/wsl-env/remote-workspaces/resolve");
    assert.equal(resolves.length, 1, "session and workspace sharing one placeholder deduplicate into a single /resolve lookup");
  } finally {
    await page.close();
  }
});

test("the browser display adapter maps streams, previews and restores services when disposed", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      resources: true,
      desktopFiles: true,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
      sessionProjections: { s1: { values: { workingDirectory: REMOTE_PLACEHOLDER } } },
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: REMOTE_PLACEHOLDER }] },
    });
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      services.sessions.list.getSnapshot();
      for (let i = 0; i < 100 && services.sessions.list.getSnapshot().byId.s1?.cwd !== "/home/you/project"; i += 1) await wait(10);
      const mapped = services.sessions.list.getSnapshot();
      const files = services["remote:workspaceFiles"];
      const bytes = await files.readBytes("s1", { path: "/home/you/project/a.bin" });
      const listed = await files.list("s1", { path: "/home/you/project" });
      const frames = [];
      for await (const frame of files.changes("s1", { path: "/home/you/project/watch" })) frames.push(frame);
      let notifications = 0;
      const unsubscribe = services.sessions.list.subscribe(() => { notifications += 1; });
      const unsubscribed = unsubscribe();
      const wrapped = services.resources.providers.get("file");
      const opened = [];
      for await (const frame of wrapped.open("dsh-resource://file/session/s1/doc.md", {})) opened.push(frame);
      const other = [];
      for await (const frame of wrapped.open("dsh-resource://other/session/s1/doc.md", {})) other.push(frame);
      const malformed = [];
      for await (const frame of wrapped.open("dsh-resource://file/session/%E0%A4%A/doc.md", {})) malformed.push(frame);
      const previewAddresses = e2e.records.resourceOpens.slice();
      const calls = e2e.records.workspaceFileCalls.slice();
      e2e.render({ slots: [] });
      const restored = services.resources.providers.get("file");
      return {
        cwd: mapped.byId.s1?.cwd,
        workingDirectory: mapped.projectionsBySession?.s1?.values?.workingDirectory,
        bytes, listed, frames, opened, other, malformed, previewAddresses, calls,
        notifications, unsubscribed, restoredDifferent: restored !== wrapped,
      };
    });
    assert.equal(result.cwd, REMOTE_CWD);
    assert.equal(result.workingDirectory, REMOTE_CWD);
    assert.deepEqual(result.bytes, { path: "/home/you/project/a.bin", bytes: [1, 2, 3] });
    assert.equal(result.listed, null, "a primitive result passes through the mapping unchanged");
    assert.deepEqual(result.frames, [
      { ok: true, absolutePath: "/home/you/project/watch" },
      "plain-frame",
    ]);
    assert.deepEqual(result.calls.map((/** @type {any} */ call) => [call.method, call.path]), [
      ["stat", { path: `${REMOTE_PLACEHOLDER}\\src\\app.ts` }],
      ["read", { path: `${REMOTE_PLACEHOLDER}\\README.md` }],
      ["readBytes", { path: `${REMOTE_PLACEHOLDER}\\a.bin` }],
      ["list", { path: REMOTE_PLACEHOLDER }],
      ["changes", { path: `${REMOTE_PLACEHOLDER}\\watch` }],
    ].filter(([method]) => method === "readBytes" || method === "list" || method === "changes"));
    assert.deepEqual(result.opened, [
      { ok: true, value: { absolutePath: "/home/you/project/src/app.ts", kind: "file" } },
      { ok: false, reason: "not-found" },
    ]);
    assert.deepEqual(result.other, [
      { ok: true, value: { absolutePath: `${REMOTE_PLACEHOLDER}\\src\\app.ts`, kind: "file" } },
      { ok: false, reason: "not-found" },
    ]);
    assert.deepEqual(result.malformed, result.other, "a malformed session escape leaves the stream untouched");
    assert.equal(result.previewAddresses.length, 3);
    assert.equal(result.unsubscribed, undefined);
    assert.equal(result.restoredDifferent, true, "disposal restores the original file provider");
  } finally {
    await page.close();
  }
});

test("the browser display adapter caches a non-matching resolution only until its negative expiry", async () => {
  const page = await open();
  try {
    await page.evaluate(() => {
      const real = Date.now;
      let fake = real();
      Date.now = () => fake;
      /** @type {any} */ (globalThis).__advanceDisplayClock = (/** @type {number} */ ms) => { fake += ms; };
    });
    await render(page, {
      slots: [],
      workspaceServices: true,
      resolveMode: "negative",
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
    });
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const g = /** @type {any} */ (globalThis);
      const services = e2e.getServices();
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const count = () => e2e.records.fetches.filter((/** @type {any} */ entry) => entry.url === "/api/wsl-env/remote-workspaces/resolve").length;
      const placeholder = services.sessions.list.getSnapshot().byId.s1?.cwd;
      const refresh = () => e2e.setSessions({ s1: { sessionId: "s1", cwd: placeholder } });
      await wait(30);
      const first = count();
      refresh();
      const cwd = services.sessions.list.getSnapshot().byId.s1?.cwd;
      await wait(30);
      const cached = count();
      g.__advanceDisplayClock(45_001);
      refresh();
      services.sessions.list.getSnapshot();
      await wait(30);
      return { first, cached, afterExpiry: count(), cwd, placeholder };
    });
    assert.equal(result.first, 1);
    assert.equal(result.cwd, REMOTE_PLACEHOLDER);
    assert.equal(result.placeholder, REMOTE_PLACEHOLDER);
    assert.equal(result.cached, 1, "the negative answer is cached");
    assert.equal(result.afterExpiry, 2, "the cached negative answer expires and the lookup retries");
  } finally {
    await page.close();
  }
});

test("the browser display adapter backs off failures and maps projections and workspaces on success", async () => {
  const page = await open();
  try {
    await page.evaluate(() => {
      const real = Date.now;
      let fake = real();
      Date.now = () => fake;
      /** @type {any} */ (globalThis).__advanceDisplayClock = (/** @type {number} */ ms) => { fake += ms; };
    });
    await render(page, {
      slots: [],
      workspaceServices: true,
      resolveMode: "distroOnly",
      resolveFailures: 2,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
      sessionProjections: { s1: { values: { workingDirectory: REMOTE_PLACEHOLDER } } },
      workspaceSnapshot: { phase: "ready", items: [] },
    });
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const g = /** @type {any} */ (globalThis);
      const services = e2e.getServices();
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const count = () => e2e.records.fetches.filter((/** @type {any} */ entry) => entry.url === "/api/wsl-env/remote-workspaces/resolve").length;
      const placeholder = services.sessions.list.getSnapshot().byId.s1?.cwd;
      const refresh = () => e2e.setSessions({ s1: { sessionId: "s1", cwd: placeholder } }, { s1: { values: { workingDirectory: placeholder } } });
      await wait(30);
      const first = count();
      refresh();
      services.sessions.list.getSnapshot();
      await wait(30);
      const cached = count();
      g.__advanceDisplayClock(2_001);
      refresh();
      services.sessions.list.getSnapshot();
      await wait(30);
      const second = count();
      g.__advanceDisplayClock(1_000);
      refresh();
      services.sessions.list.getSnapshot();
      await wait(30);
      const backedOff = count();
      g.__advanceDisplayClock(3_001);
      refresh();
      for (let i = 0; i < 100 && services.sessions.list.getSnapshot().byId.s1?.cwd !== "/home/you/project"; i += 1) await wait(10);
      const mapped = services.sessions.list.getSnapshot();
      e2e.render({
        slots: [],
        workspaceServices: true,
        resolveMode: "distroOnly",
        workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: placeholder }] },
      });
      const next = e2e.getServices();
      for (let i = 0; i < 100 && next.workspaces.list.getSnapshot().items[0]?.path !== "/home/you/project"; i += 1) await wait(10);
      const workspace = next.workspaces.list.getSnapshot().items[0];
      return {
        first, cached, second, backedOff, mappedCwd: mapped.byId.s1?.cwd,
        projection: mapped.projectionsBySession?.s1?.values?.workingDirectory,
        workspace,
      };
    });
    assert.equal(result.first, 1);
    assert.equal(result.cached, 1, "a failed resolution is backed off");
    assert.equal(result.second, 2, "after the first backoff the lookup retries");
    assert.equal(result.backedOff, 2, "the second failure backs off exponentially");
    assert.equal(result.mappedCwd, REMOTE_CWD);
    assert.equal(result.projection, REMOTE_CWD, "projection values follow the resolved remote cwd");
    assert.equal(result.workspace?.path, REMOTE_CWD);
    assert.equal(result.workspace?.localPath, REMOTE_PLACEHOLDER);
    assert.equal(result.workspace?.remoteHost, "wsl-Ubuntu", "a distro-only mapping derives its host handle");
  } finally {
    await page.close();
  }
});

test("the browser display adapter shares one in-flight lookup and ignores an answer that lands after disposal", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      resolveMode: "delay",
      resolveDelayMs: 60,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
    });
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const count = () => e2e.records.fetches.filter((/** @type {any} */ entry) => entry.url === "/api/wsl-env/remote-workspaces/resolve").length;
      services.sessions.list.getSnapshot();
      const first = count();
      services.sessions.list.getSnapshot();
      const shared = count();
      for (let i = 0; i < 100 && services.sessions.list.getSnapshot().byId.s1?.cwd !== "/home/you/project"; i += 1) await wait(10);
      const mapped = services.sessions.list.getSnapshot().byId.s1?.cwd;
      e2e.render({
        slots: [],
        workspaceServices: true,
        resolveMode: "delay",
        resolveDelayMs: 80,
        sessions: { s2: { sessionId: "s2", cwd: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project" } },
      });
      const next = e2e.getServices();
      next.sessions.list.getSnapshot();
      const started = count();
      e2e.render({ slots: [] });
      await wait(120);
      return { first, shared, mapped, started, afterDispose: count() };
    });
    assert.equal(result.first, 1);
    assert.equal(result.shared, 1, "a second snapshot read shares the in-flight lookup");
    assert.equal(result.mapped, REMOTE_CWD);
    assert.equal(result.started, 1);
    assert.equal(result.afterDispose, 0, "a disposed adapter ignores the late resolution");
  } finally {
    await page.close();
  }
});

test("the browser display adapter handles WorkspaceLocation, hostId passthrough, search, baseFile, envelopes, and ?host= URLs", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      resources: true,
      desktopFiles: true,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
      sessionProjections: { s1: { values: { workingDirectory: REMOTE_PLACEHOLDER } } },
    });
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const files = services["remote:workspaceFiles"];
      const provider = services.resources.providers.get("file");
      const resolveCount = () => e2e.records.fetches.filter((/** @type {any} */ entry) => entry.url === "/api/wsl-env/remote-workspaces/resolve").length;

      // Explicit hostId and ?host= bypass /resolve and path rewriting.
      const hostLoc = { path: "/home/you/project/src/app.ts", hostId: "wsl-ubuntu" };
      await files.stat("s1", hostLoc);
      await files.readBytes("s1", hostLoc, { baseFile: "/home/you/project/README.md" });
      await files.search("s1", hostLoc, { query: "app" });
      const hostFrames = [];
      for await (const frame of files.changes("s1", hostLoc)) hostFrames.push(frame);
      const hostMeta = [];
      for await (const frame of provider.open("dsh-resource://file/session/s1/src/app.ts?host=wsl-ubuntu", {})) hostMeta.push(frame);
      const resolvesAfterHost = resolveCount();

      // Now trigger mapping and exercise local WorkspaceLocation, baseFile, search, and missing-mapping passthrough.
      await files.stat("unmapped", { path: "/home/you/project/src/app.ts" });
      services.sessions.list.getSnapshot();
      for (let i = 0; i < 100 && services.sessions.list.getSnapshot().byId.s1?.cwd !== "/home/you/project"; i += 1) await wait(10);
      const localPathPreserved = services.sessions.list.getSnapshot().byId.s1?.localPath;
      const localBytes = await files.readBytes("s1", { path: "" }, { baseFile: "/home/you/project/README.md" });
      const plainBytes = await files.readBytes("s1", { path: "/home/you/project/a.bin" }, {});
      const noPathObj = await files.search("s1", {}, { query: "app" });
      const localSearch = await files.search("s1", { path: "/home/you/project/src" }, { query: "app" });
      const localFrames = [];
      for await (const frame of files.changes("s1", { path: "/home/you/project/watch" })) localFrames.push(frame);
      const envStat = await files.stat("s1", { path: "/home/you/project/envelope.txt" });
      const envFrames = [];
      for await (const frame of files.changes("s1", { path: "/home/you/project/envelope.txt" })) envFrames.push(frame);
      const calls = e2e.records.workspaceFileCalls.slice();
      return {
        resolvesAfterHost,
        hostFrames,
        hostMeta,
        localPathPreserved,
        localBytes,
        plainBytes,
        noPathObj,
        localSearch,
        localFrames,
        envStat,
        envFrames,
        calls,
      };
    });
    assert.equal(result.resolvesAfterHost, 0);
    assert.equal(result.localPathPreserved, REMOTE_PLACEHOLDER);
    assert.equal(result.hostFrames[0]?.absolutePath, "/home/you/project/src/app.ts");
    assert.equal(result.hostMeta[0]?.value?.absolutePath, `${REMOTE_PLACEHOLDER}\\src\\app.ts`);
    assert.deepEqual(result.localBytes, { path: "", bytes: [1, 2, 3] });
    assert.deepEqual(result.plainBytes, { path: "/home/you/project/a.bin", bytes: [1, 2, 3] });
    assert.deepEqual(result.noPathObj, { path: undefined, matches: [] });
    assert.deepEqual(result.localSearch, { path: "/home/you/project/src", matches: [] });
    assert.deepEqual(result.localFrames[0], { ok: true, absolutePath: "/home/you/project/watch" });
    assert.deepEqual(result.envStat, { ok: true, value: { path: "/home/you/project/envelope.txt", absolutePath: "/home/you/project/envelope.txt", kind: "file" } });
    assert.deepEqual(result.envFrames, [{ kind: "change", change: { path: "/home/you/project/envelope.txt", absolutePath: "/home/you/project/envelope.txt" } }]);
    const baseFileCall = result.calls.find((/** @type {any} */ call) => call.method === "readBytes" && call.path?.path === "");
    assert.equal(baseFileCall?.rest?.[0]?.baseFile, `${REMOTE_PLACEHOLDER}\\README.md`);
  } finally {
    await page.close();
  }
});

test("the browser display adapter maps 0.4.0 environments, checkResources, unavailableDirectories, and updateEnvironment", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: [],
      workspaceServices: true,
      resolveMode: "delay",
      resolveDelayMs: 25,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
      environmentsSnapshot: [],
      unavailableSnapshot: [REMOTE_CWD, REMOTE_PLACEHOLDER, "C:\\missing\\win", 123],
    });
    const result = await page.evaluate(async (placeholder) => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const ws = services.workspaces;
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let envTicks = 0;
      let unavailTicks = 0;
      const unsubEnv = ws.environments.subscribe(() => { envTicks += 1; });
      const unsubUnavail = ws.unavailableDirectories.subscribe(() => { unavailTicks += 1; });
      e2e.setEnvironments([{ environmentId: "e1", resources: [{ kind: "dir", path: placeholder }] }, null]);
      // Trigger mapping via environments snapshot, then checkResources while in flight.
      ws.environments.getSnapshot();
      await ws.checkResources([{ kind: "dir", path: "/home/you/project" }, { kind: "dir", path: "C:\\other" }]);
      await wait(10);
      const envs = ws.environments.getSnapshot();
      const envsCached = ws.environments.getSnapshot() === envs;
      const unavail = [...ws.unavailableDirectories.getSnapshot()];
      const unavailCached = ws.unavailableDirectories.getSnapshot() === ws.unavailableDirectories.getSnapshot();
      const updated = await ws.updateEnvironment("e1", [
        { kind: "dir", path: "/home/you/project" },
        { kind: "dir", path: "/home/you/project/sub" },
      ]);
      const checkedResources = e2e.records.checkedResources.slice();
      const updatedEnvironments = e2e.records.updatedEnvironments.slice();
      unsubEnv();
      unsubUnavail();
      return { envTicks, unavailTicks, envs, envsCached, unavail, unavailCached, updated, checkedResources, updatedEnvironments };
    }, REMOTE_PLACEHOLDER);
    assert.ok(result.envTicks >= 1 && result.unavailTicks >= 1);
    assert.deepEqual(result.envs, [{ environmentId: "e1", resources: [{ kind: "dir", path: REMOTE_CWD }] }, null]);
    assert.equal(result.envsCached, true);
    assert.deepEqual(result.unavail, [REMOTE_CWD, "C:\\missing\\win", 123]);
    assert.equal(result.unavailCached, true);
    assert.deepEqual(result.checkedResources, [[{ kind: "dir", path: REMOTE_PLACEHOLDER }, { kind: "dir", path: "C:\\other" }]]);
    assert.deepEqual(result.updatedEnvironments, [{
      environmentId: "e1",
      resources: [{ kind: "dir", path: REMOTE_PLACEHOLDER }, { kind: "dir", path: `${REMOTE_PLACEHOLDER}\\sub` }],
    }]);
    assert.deepEqual(result.updated, {
      environmentId: "e1",
      resources: [{ kind: "dir", path: REMOTE_CWD }, { kind: "dir", path: `${REMOTE_CWD}/sub` }],
    });

    // Cover non-Array / non-Set / null-update passthrough branches and dispose restoration cleanly.
    await render(page, {
      slots: [],
      workspaceServices: true,
      environmentsSnapshot: null,
      unavailableSnapshot: ["C:\\plain"],
      updateEnvironmentRaw: null,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
    });
    const passthrough = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const ws = e2e.getServices().workspaces;
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      e2e.getServices().sessions.list.getSnapshot();
      await wait(15);
      const envs = ws.environments.getSnapshot();
      const unavail = [...ws.unavailableDirectories.getSnapshot()];
      const updated = await ws.updateEnvironment("e1", [null, { kind: "dir" }, { kind: "dir", path: "C:\\plain" }]);
      // Drop the resolved mapping by passing a stale non-matching array via non-object check.
      return { envs, unavail, updated };
    });
    assert.equal(passthrough.envs, null);
    assert.deepEqual(passthrough.unavail, ["C:\\plain"]);
    assert.equal(passthrough.updated, null);
  } finally {
    await page.close();
  }
});

test("the browser display adapter maps insideInstallationDirectory and optional remote:officeKit.render / remote:officePreview.open", async () => {
  const page = await open();
  try {
    // Immediate remote:officeKit + remote:officePreview mount + insideInstallationDirectory + updateEnvironment options passthrough.
    await render(page, {
      slots: [],
      workspaceServices: true,
      officeKit: true,
      officePreview: true,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
    });
    const immediate = await page.evaluate(async (remoteCwd) => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const ws = services.workspaces;
      const office = services["remote:officeKit"];
      const preview = services["remote:officePreview"];
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const collect = async (/** @type {AsyncIterable<any>} */ stream) => {
        /** @type {any[]} */
        const out = [];
        for await (const frame of stream) out.push(frame);
        return out;
      };
      services.sessions.list.getSnapshot();
      await Promise.all([
        office.render("s1", { path: `${remoteCwd}/early.docx` }, "foreground"),
        collect(preview.open("s1", { address: "a0", owner: "t0", revision: 0, path: `${remoteCwd}/early.docx` })),
      ]);
      await wait(15);
      const insideRemote = await ws.insideInstallationDirectory(remoteCwd);
      const insidePlain = await ws.insideInstallationDirectory("C:\\plain");
      const insideOther = await ws.insideInstallationDirectory(123);
      const updated = await ws.updateEnvironment("e1", [{ kind: "dir", path: remoteCwd }], { acceptInstallationDirectory: true });
      const hostRes = await office.render("s1", { path: `${remoteCwd}/doc.docx`, hostId: "wsl-ubuntu" }, "foreground");
      const localRes = await office.render("s1", { path: `${remoteCwd}/doc.docx` }, "background");
      const unmappedRes = await office.render("s-none", { path: "C:\\plain.docx" }, "foreground");
      const previewHostFrames = await collect(preview.open("s1", { address: "a1", owner: "t1", revision: 1, hostId: "wsl-ubuntu", path: `${remoteCwd}/doc.docx` }));
      const previewLocalFrames = await collect(preview.open("s1", { address: "a2", owner: "t2", revision: 2, path: `${remoteCwd}/doc.docx` }));
      const previewUnmappedFrames = await collect(preview.open("s-none", { address: "a3", owner: "t3", revision: 3, path: "C:\\plain.docx" }));
      return {
        insideRemote,
        insidePlain,
        insideOther,
        updated,
        updatedRecords: e2e.records.updatedEnvironments.slice(),
        renders: (e2e.records.officeKitRenders ?? []).slice(),
        previewOpens: (e2e.records.officePreviewOpens ?? []).slice(),
        previewHostFrames,
        previewLocalFrames,
        previewUnmappedFrames,
        hostIsBlob: hostRes.value.data instanceof Blob,
        localPath: localRes.value.absolutePath,
        localIsBlob: localRes.value.data instanceof Blob,
        unmappedOk: unmappedRes.ok === true,
      };
    }, REMOTE_CWD);
    assert.equal(immediate.insideRemote, true);
    assert.equal(immediate.insidePlain, false);
    assert.equal(immediate.insideOther, false);
    assert.equal(immediate.unmappedOk, true);
    assert.deepEqual(immediate.updatedRecords.at(-1), {
      environmentId: "e1",
      resources: [{ kind: "dir", path: REMOTE_PLACEHOLDER }],
      options: { acceptInstallationDirectory: true },
    });
    assert.equal(immediate.hostIsBlob, true);
    assert.equal(immediate.localIsBlob, true);
    assert.equal(immediate.localPath, `${REMOTE_CWD}/doc.docx`);
    assert.deepEqual(immediate.renders[1]?.location, { path: `${REMOTE_CWD}/doc.docx`, hostId: "wsl-ubuntu" });
    assert.deepEqual(immediate.renders[2]?.location, { path: `${REMOTE_PLACEHOLDER}\\doc.docx` });
    assert.deepEqual(immediate.previewOpens[1]?.request, { address: "a1", owner: "t1", revision: 1, hostId: "wsl-ubuntu", path: `${REMOTE_CWD}/doc.docx` });
    assert.deepEqual(immediate.previewOpens[2]?.request, { address: "a2", owner: "t2", revision: 2, path: `${REMOTE_PLACEHOLDER}\\doc.docx` });
    assert.deepEqual(immediate.previewOpens[3]?.request, { address: "a3", owner: "t3", revision: 3, path: "C:\\plain.docx" });
    assert.equal(immediate.previewHostFrames.length, 2);
    assert.equal(immediate.previewLocalFrames.length, 2);
    assert.equal(immediate.previewUnmappedFrames.length, 2);

    // Lazy inject branch when remote:officeKit and remote:officePreview mount after the display adapter.
    await render(page, {
      slots: [],
      workspaceServices: true,
      officeKit: false,
      officePreview: false,
      sessions: { s1: { sessionId: "s1", cwd: REMOTE_PLACEHOLDER } },
    });
    const lazy = await page.evaluate(async (remoteCwd) => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const services = e2e.getServices();
      const wait = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const collect = async (/** @type {AsyncIterable<any>} */ stream) => {
        /** @type {any[]} */
        const out = [];
        for await (const frame of stream) out.push(frame);
        return out;
      };
      services.sessions.list.getSnapshot();
      await wait(15);
      /** @type {any[]} */
      const calls = [];
      const late = {
        async render(/** @type {string} */ sessionId, /** @type {any} */ location, /** @type {unknown} */ priority) {
          calls.push({ sessionId, location, priority });
          return { ok: true, value: { absolutePath: location.path, data: new Blob(["ok"]) } };
        },
      };
      e2e.records.officeKitInject(late);
      e2e.records.officeKitInject(late);
      e2e.records.officeKitInject({});
      await late.render("s1", { path: `${remoteCwd}/late.docx` }, "foreground");
      /** @type {any[]} */
      const previewCalls = [];
      const latePreview = {
        async *open(/** @type {string} */ sessionId, /** @type {any} */ request) {
          previewCalls.push({ sessionId, request });
          yield { kind: "opened", document: { documentId: "late-1" } };
        },
      };
      e2e.records.officePreviewInject(latePreview);
      e2e.records.officePreviewInject(latePreview);
      e2e.records.officePreviewInject({});
      const latePreviewFrames = await collect(latePreview.open("s1", { address: "a-late", owner: "t-late", revision: 5, path: `${remoteCwd}/late.docx` }));
      return {
        calls,
        previewCalls,
        latePreviewFrames,
        injected: typeof e2e.records.officeKitInject === "function",
        previewInjected: typeof e2e.records.officePreviewInject === "function",
      };
    }, REMOTE_CWD);
    assert.equal(lazy.injected, true);
    assert.equal(lazy.previewInjected, true);
    assert.deepEqual(lazy.calls[0]?.location, { path: `${REMOTE_PLACEHOLDER}\\late.docx` });
    assert.deepEqual(lazy.previewCalls[0]?.request, { address: "a-late", owner: "t-late", revision: 5, path: `${REMOTE_PLACEHOLDER}\\late.docx` });
    assert.deepEqual(lazy.latePreviewFrames, [{ kind: "opened", document: { documentId: "late-1" } }]);
  } finally {
    await page.close();
  }
});

test("the sidebar workspace list survives a 60-workspace/80-session burst and pre-subscribed ProjectRow sees zero +1 mismatch", async () => {
  const page = await open();
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {string[]} */
  const react185Errors = [];
  page.on("pageerror", (error) => { pageErrors.push(String(error?.message ?? error)); });
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Minified React error #185|Maximum update depth/u.test(msg.text())) {
      react185Errors.push(msg.text());
    }
  });
  try {
    const placeholderFor = (/** @type {number} */ i) =>
      `C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\${i.toString(16).padStart(16, "0")}\\proj-${i}`;
    /** @type {Record<string, string>} */
    const resolveMap = {};
    /** @type {Array<{ workspaceId: string, path: string, title: string, defaultEnvironmentId: string, sessionIds: string[] }>} */
    const items = [];
    /** @type {Array<{ environmentId: string, resources: Array<{ kind: string, path: string }> }>} */
    const environmentsSnapshot = [];
    /** @type {Record<string, { sessionId: string, cwd: string }>} */
    const sessions = {};
    for (let i = 0; i < 60; i += 1) {
      const rootIdx = i % 15;
      const p = placeholderFor(rootIdx);
      resolveMap[p] = `/home/you/proj-${rootIdx}`;
      items.push({ workspaceId: `w-${i}`, path: p, title: `proj-${i}`, defaultEnvironmentId: `e-${i}`, sessionIds: [`s-${i}`] });
      environmentsSnapshot.push({ environmentId: `e-${i}`, resources: [{ kind: "dir", path: p }] });
    }
    for (let s = 0; s < 80; s += 1) {
      const rootIdx = s % 15;
      sessions[`s-${s}`] = { sessionId: `s-${s}`, cwd: placeholderFor(rootIdx) };
    }
    await render(page, {
      slots: [],
      workspaceServices: true,
      sidebarWorkspaces: true,
      resolveDelayMs: 5,
      resolveMap,
      workspaceSnapshot: { phase: "ready", items },
      environmentsSnapshot,
      unavailableSnapshot: ["/home/you/proj-0"],
      sessions,
      activeSessionId: "s-0",
    });
    await page.waitForFunction(() => {
      const doc = /** @type {any} */ (globalThis).document;
      const rows = [...doc.querySelectorAll('[data-row-key^="workspace:"]')];
      const probe = doc.querySelector("[data-project-row-probe]");
      return rows.length === 60
        && rows.every((el) => String(el.getAttribute("data-path") ?? "").startsWith("/home/you/proj-"))
        && probe?.getAttribute("data-cwd") === "/home/you/proj-0"
        && probe?.getAttribute("data-extra-count") === "0"
        && probe?.getAttribute("data-unavailable") === "false";
    }, undefined, { timeout: 10000 });
    await page.waitForTimeout(100);
    const result = await page.evaluate(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      const doc = /** @type {any} */ (globalThis).document;
      const probe = doc.querySelector("[data-project-row-probe]");
      return {
        wsRowCount: doc.querySelectorAll('[data-row-key^="workspace:"]').length,
        crashedCount: doc.querySelectorAll("[data-slot-crashed]").length,
        stats: e2e.sidebarStats,
        projectRow: {
          cwd: probe?.getAttribute("data-cwd"),
          extraCount: probe?.getAttribute("data-extra-count"),
          unavailable: probe?.getAttribute("data-unavailable"),
        },
        resolveCount: e2e.records.fetches.filter((/** @type {any} */ f) => f.url === "/api/wsl-env/remote-workspaces/resolve").length,
      };
    });
    assert.deepEqual(pageErrors, [], "no uncaught pageerror");
    assert.deepEqual(react185Errors, [], "no React #185 / maximum update depth error");
    assert.equal(result.crashedCount, 0, "sidebar ErrorBoundary stayed healthy");
    assert.equal(result.stats.crashed, null);
    assert.equal(result.wsRowCount, 60, "all 60 Layer B workspaces remain visible");
    assert.ok(result.stats.browserRenders <= 25, `expected bounded WorkspaceBrowser renders (<= 25), got ${result.stats.browserRenders}`);
    assert.deepEqual(result.projectRow, { cwd: "/home/you/proj-0", extraCount: "0", unavailable: "false" });
  } finally {
    await page.close();
  }
});

test("the browser maps closing-reply WSL links through a detected Windows drive and opens the mapped path", async () => {
  const page = await open();
  try {
    const mapping = { drive: "Z:", root: "Z:\\", distro: "Ubuntu-24.04", unc: "\\\\wsl.localhost\\Ubuntu-24.04" };
    await render(page, {
      slots: ["turnTail"],
      locale: "en",
      summary: { cwd: "\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\project\\demo" },
      turnText: "See [guide](/home/alice/project/demo/docs/guide.md) and [notes](docs/notes.md).",
      windowsPaths: { checkedAt: 42, mappings: [mapping] },
    });
    const strip = page.locator("section[data-wsl-windows-paths]");
    await strip.waitFor({ state: "visible" });
    assert.match(await strip.innerText(), /Preview through Windows drive/u);
    assert.match(await strip.innerText(), /WSL file links from this reply, addressed through the mapped Windows drive\./u);
    const buttons = strip.getByRole("button");
    assert.equal(await buttons.count(), 2);
    const guide = "Z:\\home\\alice\\project\\demo\\docs\\guide.md";
    const notes = "Z:\\home\\alice\\project\\demo\\docs\\notes.md";
    assert.deepEqual(
      await buttons.evaluateAll((rows) => rows.map((button) => button.getAttribute("data-wsl-windows-path"))),
      [guide, notes],
    );
    await buttons.first().click();
    const recorded = await page.evaluate(() => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      return {
        opened: e2e.records.openedFiles,
        fetches: e2e.records.fetches.filter((/** @type {any} */ entry) => entry.url === "/api/wsl-env/windows-paths"),
      };
    });
    assert.deepEqual(recorded.opened, [guide]);
    assert.equal(recorded.fetches.length, 1, "the mapped-drive view is fetched once for the strip");
  } finally {
    await page.close();
  }
});

test("the mapped-drive preview retries after a failed mapping read and then renders its links", async () => {
  const page = await open();
  try {
    const mapping = { drive: "Z:", root: "Z:\\", distro: "Ubuntu-24.04", unc: "\\\\wsl.localhost\\Ubuntu-24.04" };
    await render(page, {
      slots: ["turnTail"],
      locale: "en",
      summary: { cwd: "\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\project\\demo" },
      turnText: "See [guide](/home/alice/project/demo/docs/guide.md).",
      windowsPathsFailures: 1,
      windowsPaths: { checkedAt: 42, mappings: [mapping] },
    });
    await page.waitForFunction(() => {
      const fetches = /** @type {any} */ (globalThis).__E2E__.records.fetches;
      return fetches.filter((/** @type {any} */ entry) => String(entry.url).startsWith("/api/wsl-env/windows-paths")).length >= 2;
    }, undefined, { timeout: 5000 });
    const strip = page.locator("section[data-wsl-windows-paths]");
    await strip.waitFor({ state: "visible" });
    const buttons = strip.getByRole("button");
    assert.equal(await buttons.count(), 1);
    assert.equal(await buttons.first().getAttribute("data-wsl-windows-path"), "Z:\\home\\alice\\project\\demo\\docs\\guide.md");
  } finally {
    await page.close();
  }
});

test("the browser windows-path store retries a failed mapping read through its timer seams", async () => {
  const page = await open();
  try {
    const result = await page.evaluate(async () => {
      const e2e = /** @type {any} */ (globalThis).__E2E__;
      let now = 10_000;
      let calls = 0;
      /** @type {Array<{ callback: () => void, delay: number, cleared: boolean }>} */
      const timers = [];
      const fetcher = async () => {
        calls += 1;
        return calls === 1
          ? new Response(JSON.stringify({ error: "mapping route unavailable" }), { status: 503, headers: { "content-type": "application/json" } })
          : new Response(JSON.stringify({ checkedAt: 42, mappings: [] }), { status: 200, headers: { "content-type": "application/json" } });
      };
      const store = e2e.createWindowsPathStore(fetcher, {
        now: () => now,
        retryBaseMs: 100,
        retryMaxMs: 400,
        setTimer: (/** @type {() => void} */ callback, /** @type {number} */ delay) => {
          const timer = { callback, delay, cleared: false };
          timers.push(timer);
          return timer;
        },
        clearTimer: (/** @type {{ cleared: boolean }} */ timer) => { timer.cleared = true; },
      });
      let notifications = 0;
      const unsubscribe = store.subscribe(() => { notifications += 1; });
      await store.ensure();
      const failed = { calls, error: store.getSnapshot().error, delay: timers[0]?.delay, notifications };
      unsubscribe();
      const clearedOnUnsubscribe = timers[0]?.cleared === true;
      const again = store.subscribe(() => { notifications += 1; });
      await store.ensure();
      const rearmed = { calls, timers: timers.length };
      now += 2_500;
      await store.ensure();
      const stillBackedOff = calls;
      timers[1]?.callback();
      for (let i = 0; i < 100 && store.getSnapshot().checkedAt !== 42; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      const settled = store.getSnapshot();
      again();
      return { failed, clearedOnUnsubscribe, rearmed, stillBackedOff, settled, calls, notifications, timers: timers.map((timer) => timer.delay) };
    });
    assert.equal(result.failed.error, "HTTP 503");
    assert.equal(result.failed.calls, 1);
    assert.equal(result.failed.delay, 100);
    assert.equal(result.clearedOnUnsubscribe, true);
    assert.equal(result.rearmed.calls, 1, "a fresh cached failure rearms a timer without fetching");
    assert.equal(result.rearmed.timers, 2);
    assert.equal(result.stillBackedOff, 1, "the scheduled timer gates another automatic read");
    assert.deepEqual(result.settled, { checkedAt: 42, mappings: [] });
    assert.equal(result.calls, 2);
    assert.equal(result.notifications, 2);
  } finally {
    await page.close();
  }
});

test("the policy dropdowns stay readable when the system color scheme disagrees with the app theme", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["panel"],
      workspaceServices: true,
      locale: "en",
      paths: [],
      status: { distros: ["Ubuntu", "Debian"], cached: [], running: [] },
    });
    await page.getByText("Sandbox & toolchain cache policy", { exact: true }).waitFor({ state: "visible" });

    /**
     * The computed colors of every option of every dropdown, once the page is put in one
     * palette. The Desktop host keeps `body { color-scheme: light dark }` under its light
     * theme, so a control there resolves the *system* preference, and sets `color-scheme:
     * dark` under its dark theme.
     * @param {"light" | "dark"} palette - the app theme to reproduce.
     * @param {boolean} tokens - whether the host provides its palette tokens.
     * @returns {Promise<Array<{ background: string, color: string }>>} the CSS colors.
     */
    const optionColors = (palette, tokens) => page.evaluate(({ next, hasTokens }) => {
       const { document, getComputedStyle } = /** @type {any} */ (globalThis);
       document.body.style.cssText = next === "dark"
        ? "margin:0;background:#1c1c21;color:#e6e6e6;color-scheme:dark;font-family:sans-serif"
        : "margin:0;background:#ffffff;color:#1f2328;color-scheme:light dark;font-family:sans-serif";
      if (hasTokens) {
        document.body.style.setProperty("--dsw-alias-label-primary", next === "dark" ? "#e6e6e6" : "#1f2328");
        document.body.style.setProperty("--dsw-alias-bg-base", next === "dark" ? "#1c1c21" : "#ffffff");
      }
      return [...document.querySelectorAll("select")].flatMap((select) => (
        [...select.options].map((option) => {
          const style = getComputedStyle(option);
          return { background: style.backgroundColor, color: style.color };
        })
      ));
    }, { next: palette, hasTokens: tokens });

    /**
     * @param {string} css - a computed `rgb()`/`rgba()` color.
     * @returns {[number, number, number, number]} red, green, blue and alpha channels.
     */
    const channels = (css) => {
      const parts = /^rgba?\(([^)]+)\)$/.exec(css)?.[1]?.split(",").map((part) => Number(part.trim()));
      assert.ok(parts !== undefined && (parts.length === 3 || parts.length === 4), `a computed rgb() color, got ${css}`);
      const [red, green, blue, alpha = 1] = parts;
      assert.ok(red !== undefined && green !== undefined && blue !== undefined);
      return [red, green, blue, alpha];
    };
    /** @param {[number, number, number, number]} rgb - red, green, blue and alpha channels. @returns {number} WCAG relative luminance. */
    const luminance = (rgb) => {
      const linear = (/** @type {number} */ value) => {
        const channel = value / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
    };

    for (const [palette, system] of /** @type {const} */ ([["light", "dark"], ["dark", "light"]])) {
      await page.emulateMedia({ colorScheme: system });
      for (const tokens of [false, true]) {
        const rows = await optionColors(palette, tokens);
        assert.ok(rows.length > 0, `${palette} palette: the policy dropdowns contribute their options`);
        for (const [index, row] of rows.entries()) {
          const background = channels(row.background);
          assert.equal(background[3], 1, `${palette} palette, option ${index}: paints its own opaque background (got ${row.background})`);
          const foregroundLuminance = luminance(channels(row.color));
          const backgroundLuminance = luminance(background);
          const lighter = Math.max(foregroundLuminance, backgroundLuminance);
          const darker = Math.min(foregroundLuminance, backgroundLuminance);
          const contrast = (lighter + 0.05) / (darker + 0.05);
          assert.ok(contrast >= 4.5, `${palette} palette, option ${index}: ${row.color} on ${row.background} reads at ${contrast.toFixed(1)}:1`);
        }
      }
    }
  } finally {
    await page.close();
  }
});

test("the browser Windows-access choice falls back to ptc when the default preset is chat", async () => {
  const page = await open();
  try {
    await render(page, {
      slots: ["overlay"],
      workspaceServices: true,
      presets: [{ id: "chat", isDefault: true }, { id: "ptc", isDefault: false }],
      sessions: { s1: { sessionId: "s1", cwd: WSL, blank: true } },
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: "C:\\Users\\you", sessionIds: [] }] },
    });
    await page.evaluate((item) => /** @type {any} */ (globalThis).__E2E__.addWorkspace(item), {
      workspaceId: "w2",
      path: WSL,
      sessionIds: ["s1"],
    });
    const dialog = page.getByRole("dialog", { name: "选择 WSL 工作区的打开方式" });
    await dialog.waitFor({ state: "visible" });
    await dialog.getByRole("button", { name: "Windows 访问（经 9p 共享）" }).click();
    await dialog.waitFor({ state: "detached" });
    const recorded = await page.evaluate(() => /** @type {any} */ (globalThis).__E2E__.records.selects);
    assert.deepEqual(recorded, [["s1", "ptc"]]);
  } finally {
    await page.close();
  }
});

test("the browser renders permission.confirmation.content WSL notices for Layer A, Layer B, default, and unrelated sessions", async () => {
  const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
  const page = await open();
  try {
    // Session Layer B via mode snapshot.
    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      sessions: { s1: { sessionId: "s1", cwd: placeholder, retainedBy: { mainView: 1 } } },
      modeSnapshot: {
        ok: true, autoRepair: true, policyAvailable: true, repairSeam: { state: "active", reason: "test" },
        workspaces: [],
        sessions: [{ sessionId: "s1", type: "wsl-b", workspaceMode: "wsl-b", mismatch: false, repair: { needed: false, targetAvailable: false, state: "none" } }],
      },
      permissionProps: { preset: "danger-full-access", target: "session" },
    });
    const note = page.locator("[data-wsl-permission-notice]");
    await note.waitFor({ state: "visible" });
    assert.match(await note.innerText(), /remote WSL execution host/u);

    // Session Layer A via mode snapshot.
    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      sessions: { s1: { sessionId: "s1", cwd: WSL, retainedBy: { mainView: 1 } } },
      modeSnapshot: {
        ok: true, autoRepair: true, policyAvailable: true, repairSeam: { state: "active", reason: "test" },
        workspaces: [],
        sessions: [{ sessionId: "s1", type: "wsl-a", workspaceMode: "wsl-a", mismatch: false, repair: { needed: false, targetAvailable: false, state: "none" } }],
      },
      permissionProps: { preset: "danger-full-access", target: "session" },
    });
    await note.waitFor({ state: "visible" });
    assert.match(await note.innerText(), /WSL bwrap confinement and denyReads/u);

    // Session Layer B fallback (no mode entry) and Layer A fallback.
    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      sessions: { s1: { sessionId: "s1", cwd: placeholder } },
      permissionProps: { preset: "danger-full-access", target: "session" },
    });
    await note.waitFor({ state: "visible" });
    assert.match(await note.innerText(), /remote WSL execution host/u);

    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      sessions: { s1: { sessionId: "s1", cwd: WSL } },
      permissionProps: { preset: "danger-full-access", target: "session" },
    });
    await note.waitFor({ state: "visible" });
    assert.match(await note.innerText(), /WSL bwrap confinement and denyReads/u);

    // Unrelated Windows session renders nothing.
    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      sessions: { s1: { sessionId: "s1", cwd: "C:\\Users\\you\\proj", retainedBy: { mainView: 1 } } },
      permissionProps: { preset: "danger-full-access", target: "session" },
    });
    assert.equal(await note.count(), 0);

    // Default target with WSL workspace via mode snapshot and via workspaces.list fallback.
    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      modeSnapshot: {
        ok: true, autoRepair: true, policyAvailable: true, repairSeam: { state: "active", reason: "test" },
        workspaces: [{ workspaceId: "w1", title: "wsl", mode: "wsl-a", tags: [], migration: { state: "no-record" }, sessionCount: 0 }],
        sessions: [],
      },
      permissionProps: { preset: "danger-full-access", target: "default" },
    });
    await note.waitFor({ state: "visible" });
    assert.match(await note.innerText(), /includes WSL workspaces/u);

    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: WSL, sessionIds: [] }] },
      permissionProps: { preset: "danger-full-access", target: "default" },
    });
    await note.waitFor({ state: "visible" });
    assert.match(await note.innerText(), /includes WSL workspaces/u);

    // Default target with only Windows workspaces renders nothing.
    await render(page, {
      locale: "en",
      slots: ["permissionNotice"],
      workspaceServices: true,
      workspaceSnapshot: { phase: "ready", items: [{ workspaceId: "w1", path: "C:\\Users\\you\\proj", sessionIds: [] }] },
      permissionProps: { preset: "danger-full-access", target: "default" },
    });
    assert.equal(await note.count(), 0);
  } finally {
    await page.close();
  }
});
