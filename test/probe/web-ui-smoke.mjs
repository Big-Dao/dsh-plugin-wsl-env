#!/usr/bin/env node
/**
 * Real-host Web GUI Playwright smoke probe for `dsh-plugin-wsl-env`.
 *
 * Drives the actual DeepSeek Harness web UI over HTTP (not stubbed harnesses)
 * and verifies end-to-end frontend integration:
 *   1. `Settings → WSL Environment` / `设置 → WSL 环境` page opens and shows no
 *      `pickerBroken` wiring alert.
 *   2. Sidebar `添加工作区` / `Add workspace` button is visible and enabled
 *      (would fail silently if `directoryFlow` slots were unpopulated).
 *   3. Clicking `添加工作区` opens the Miller-column `选择工作区目录` /
 *      `Select Workspace Directory` dialog and clicking the `WSL` branch lists
 *      the configured/installed distro(s).
 *   4. Zero uncaught `pageerror` exceptions occurred during the flow.
 *
 *   node test/probe/web-ui-smoke.mjs --url <http://127.0.0.1:port/...> [--distro <name>] [--timeout-ms 30000]
 *
 * @module dsh-plugin-wsl/test/probe/web-ui-smoke
 */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

/**
 * @typedef {{ name: string, ok: boolean, detail: string }} SmokeRow
 */

/**
 * Extract the last advertised `dsh web:` URL from a harness startup log.
 * @param {string} logText - captured stdout/stderr from `dsh --no-open`.
 * @returns {string | null} the Web UI URL, or null when not ready yet.
 */
export function parseWebUrl(logText) {
  let found = null;
  for (const match of logText.matchAll(/dsh web:\s+(https?:\/\/[^\s]+)/gu)) {
    if (match[1] !== undefined) found = match[1];
  }
  return found;
}

/**
 * Parse CLI arguments for the real-host Web UI smoke runner.
 * @param {string[]} argv - CLI arguments after the script path.
 * @param {Record<string, string | undefined>} [env] - fallback environment variables.
 * @returns {{ url: string, distro: string, timeoutMs: number, remoteWorkspace: boolean }} validated options.
 * @throws {Error} when `--url` / `DSH_WEB_URL` is missing or an option is invalid.
 */
export function parseSmokeArgs(argv, env = process.env) {
  let url = env.DSH_WEB_URL ?? "";
  let distro = env.DSH_WSL_ENV_DISTRO ?? "";
  let timeoutMs = 30_000;
  let remoteWorkspace = env.DSH_WEB_REMOTE_WORKSPACE === "1";

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--url") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("--url requires a URL");
      url = next;
      index += 1;
    } else if (arg === "--distro") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error("--distro requires a distro name");
      distro = next;
      index += 1;
    } else if (arg === "--timeout-ms") {
      const next = Number(argv[index + 1]);
      if (!Number.isFinite(next) || next <= 0) throw new Error("--timeout-ms requires a positive number");
      timeoutMs = next;
      index += 1;
    } else if (arg === "--remote-workspace") {
      remoteWorkspace = true;
    } else {
      throw new Error(`unknown argument "${arg ?? ""}"`);
    }
  }
  if (url.trim() === "") throw new Error("--url (or DSH_WEB_URL) is required");
  return { url: url.trim(), distro: distro.trim(), timeoutMs, remoteWorkspace };
}

/**
 * Format smoke check rows into a line-oriented report with a final `RESULT:` line.
 * @param {readonly SmokeRow[]} results - completed smoke rows.
 * @returns {string} formatted multi-line report.
 */
export function formatSmokeReport(results) {
  const lines = results.map((row) => `${row.ok ? "PASS" : "FAIL"}  ${row.name} — ${row.detail}`);
  const failed = results.filter((row) => !row.ok).length;
  lines.push("");
  lines.push(
    failed === 0 && results.length > 0
      ? `RESULT: all ${results.length} steps passed`
      : `RESULT: ${failed} step(s) failed`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Format an unknown thrown value cleanly.
 * @param {unknown} error - thrown value.
 * @returns {string} error message text.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Escape a literal so it can be embedded in a RegExp source.
 * @param {string} text - literal text.
 * @returns {string} escaped regex source.
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// Dialog titles a workspace directory picker wears. DSH <= 0.3.x named the
// sidebar picker "Select Workspace Directory"; 0.4.0-alpha.1 renamed the
// `directory.browser.web` copy to "Select folder", and the official
// exec-host flow titles its own `directory.browser.dialog` after the chosen
// host ("Select a folder on Ubuntu-24.04"). Every one of these must be left
// open: the onboarding dismisser treats anything not matched here as a
// first-run modal and closes it.
const PICKER_DIALOG_NAME = /选择工作区目录|Select Workspace Directory|选择文件夹|Select folder|选择 .* 上的文件夹|Select a folder on /u;
// The official exec-host "Add a folder on another machine" action: the
// sidebar header button, the host list it opens, and the connection dialog
// that precedes the host's folder browser. This plugin's own "Remote WSL"
// page is deliberately not registered once that bundle offers
// `createWorkspace` (see client/index.js), so the probe drives the host flow.
const ADD_REMOTE_FOLDER_BUTTON = /^(Add a folder on another machine|添加其他机器上的文件夹)$/u;
const ADD_REMOTE_FOLDER_DIALOG = /^(Add a folder on another machine|添加其他机器上的文件夹)$/u;
const HOST_CONNECT_DIALOG = /Connecting to |正在连接 /u;
const SETTINGS_DIALOG_NAME = /^(Settings|设置)$/u;
const SETTINGS_TRIGGER_BUTTON = /^(Settings|设置)$/u;
const ACCOUNT_MENU_BUTTON = /^(Account menu|账号菜单)$/u;
const WSL_PANEL_LABEL = /^(WSL 环境|WSL Environment)$/u;
const ONBOARDING_BUTTON_PATTERNS = [
  /^(Continue|继续)$/u,
  /^(Configure later|稍后配置|Skip|跳过)$/u,
  /^(Close|关闭)$/u,
];

/**
 * Inspect currently open dialogs and `#root.inert` state inside the page.
 * @param {import("playwright").Page} page - Playwright page instance.
 * @returns {Promise<{ rootInert: boolean, dialogs: Array<{ index: number, label: string, buttons: string[] }> }>}
 */
async function readModalState(page) {
  return page.evaluate(() => {
    const doc = /** @type {{ document: any }} */ (/** @type {unknown} */ (globalThis)).document;
    const rootEl = doc.getElementById("root");
    const rootInert = rootEl !== null && Boolean(rootEl.inert);
    /** @type {any[]} */
    const dialogEls = [...doc.querySelectorAll('[role="dialog"]')];
    const dialogs = dialogEls.map((el, index) => {
      const labelledBy = el.getAttribute("aria-labelledby");
      const labelledText = labelledBy
        ? labelledBy.split(/\s+/u).map((/** @type {string} */ id) => doc.getElementById(id)?.textContent?.trim() ?? "").filter(Boolean).join(" ")
        : "";
      const label = el.getAttribute("aria-label")
        || labelledText
        || el.querySelector("h1, h2, [role='heading']")?.textContent?.trim()
        || (el.getAttribute("data-shortcut-modal") === "settings" ? "Settings" : "");
      /** @type {any[]} */
      const buttonEls = [...el.querySelectorAll("button")];
      const buttons = buttonEls.map((btn) => (
        btn.getAttribute("aria-label") || btn.textContent?.trim() || ""
      ));
      return { index, label, buttons };
    });
    return { rootInert, dialogs };
  });
}

/**
 * Dismiss first-run DSH onboarding modals (`WelcomeNotice`, `SignInDialog`,
 * `DeepSeekOnboardingDialog`) that set `#root.inert = true`, without touching the
 * workspace directory picker dialog.
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {number} [timeoutMs] - overall timeout budget in milliseconds.
 * @returns {Promise<string[]>} labels of dismissed onboarding actions.
 */
export async function dismissOnboardingModals(page, timeoutMs = 15_000) {
  const deadline = Date.now() + Math.min(timeoutMs, 15_000);
  /** @type {string[]} */
  const dismissed = [];
  // A dialog the probe itself opened, or one the official add-folder flow
  // keeps open while it connects: none of these is a first-run modal, however
  // alike their Close button looks.
  /** @param {string} label - dialog label. */
  const isFlowDialog = (label) => (
    PICKER_DIALOG_NAME.test(label)
    || ADD_REMOTE_FOLDER_DIALOG.test(label)
    || HOST_CONNECT_DIALOG.test(label)
    || SETTINGS_DIALOG_NAME.test(label)
  );

  for (let attempt = 0; attempt < 6 && Date.now() < deadline; attempt += 1) {
    const state = await readModalState(page);
    const nonPickerDialogs = state.dialogs.filter((dialog) => !isFlowDialog(dialog.label));
    if (!state.rootInert && nonPickerDialogs.length === 0) break;

    let clicked = false;
    let dismissedPopup = false;
    const dialogLocator = page.locator('[role="dialog"]');
    for (const dialog of nonPickerDialogs) {
      const container = dialogLocator.nth(dialog.index);
      for (const pattern of ONBOARDING_BUTTON_PATTERNS) {
        const button = container.getByRole("button", { name: pattern }).first();
        if ((await button.count()) === 0) continue;
        const visible = await button.isVisible().catch(() => false);
        const disabled = await button.isDisabled().catch(() => true);
        if (!visible || disabled) continue;
        const beforeSnapshot = JSON.stringify(state);
        try {
          await button.click({ timeout: 3_000 });
          dismissed.push(`${dialog.label || "dialog"} -> ${pattern.source}`);
        } catch (error) {
          // A hover/popup portal (e.g. theme submenu) blocked this button; close
          // the top layer via Escape and re-read modal state on the next pass.
      await dismissBlockingPopoverOnIntercept(page, error);
          break;
        }
        clicked = true;
        const stepDeadline = Math.min(deadline, Date.now() + 2_000);
        while (Date.now() < stepDeadline) {
          const nextState = await readModalState(page);
          const nextNonPicker = nextState.dialogs.filter((d) => !isFlowDialog(d.label));
          if ((!nextState.rootInert && nextNonPicker.length === 0) || JSON.stringify(nextState) !== beforeSnapshot) {
            break;
          }
          await page.waitForTimeout(100);
        }
        break;
      }
      if (clicked) break;
    }

    if (!clicked && !dismissedPopup) break;
  }

  return dismissed;
}

/**
 * Click a target button cleanly, dismissing any asynchronous follow-up onboarding
 * modal (`SignInDialog` / `DeepSeekOnboardingDialog`) that mounts during click retry.
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {import("playwright").Locator} locator - target control locator.
 * @param {number} timeoutMs - overall timeout budget in milliseconds.
 */
export async function clickThroughOnboarding(page, locator, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const remaining = Math.max(500, deadline - Date.now());
    try {
      await dismissOnboardingModals(page, remaining);
    } catch (error) {
      await dismissBlockingPopoverOnIntercept(page, error);
    }
    const clickBudget = Math.min(3_000, Math.max(500, deadline - Date.now()));
    try {
      await locator.click({ timeout: clickBudget });
      return;
    } catch (error) {
      await dismissBlockingPopoverOnIntercept(page, error);
      if (attempt === 5 || Date.now() >= deadline) throw error;
    }
  }
}

/**
 * Close a leftover overlay menu popover when it intercepts pointer events.
 *
 * An account/theme menu portal (data-document-portal, not role=dialog) can
 * stay mounted over Settings after navigation and block every click retry.
 * Escape closes the topmost popup layer; only interception errors trigger
 * it so plain timeouts never dismiss a dialog the probe wants open.
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {unknown} error - error thrown by locator.click().
 * @returns {Promise<boolean>} true when Escape was pressed.
 */
export async function dismissBlockingPopoverOnIntercept(page, error) {
  const msg = error instanceof Error ? error.message : String(error);
  if (!msg.includes("intercepts pointer events")) return false;
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(150).catch(() => {});
  return true;
}
/**
 * Capture why an official add-folder connection failed: the alerts, the open
 * dialogs' titles, and the connection dialog's log region, whose last lines
 * carry the Host's own error text.
 * @param {import("playwright").Page} page - Playwright page instance.
 * @returns {Promise<string>} a compact evidence suffix, empty when nothing is shown.
 */
async function collectConnectFailureEvidence(page) {
  /** @type {string[]} */
  const parts = [];
  const alerts = await page.locator('[role="alert"]').allTextContents().catch(() => []);
  if (alerts.length > 0) parts.push(`alerts: ${alerts.map((text) => text.trim()).join(" | ")}`);
  const dialogs = await page.locator('[role="dialog"]').evaluateAll((dialogEls) => dialogEls.map((el) => (
    el.getAttribute("aria-label") || el.querySelector("h1, h2")?.textContent?.trim() || "(unlabeled dialog)"
  ))).catch(() => []);
  if (dialogs.length > 0) parts.push(`dialogs: ${JSON.stringify(dialogs)}`);
  // The connect dialog renders its log in a labelled region; the browse
  // dialog has none, so an empty read is not an error.
  const logs = await page.locator('[role="region"]').evaluateAll((regionEls) => regionEls.map((el) => (
    (el.textContent ?? "").trim()
  )).filter((text) => text.length > 0)).catch(() => []);
  if (logs.length > 0) {
    const joined = logs.join(" || ").slice(-1_200);
    parts.push(`connect log (tail): ${joined}`);
  }
  return parts.length > 0 ? ` — ${parts.join(" — ")}` : "";
}

/**
 * Collect compact DOM + network diagnostics when a smoke check fails.
 * @param {import("playwright").Page} page - Playwright page instance.
 * @param {readonly string[]} consoleErrors - captured browser console errors.
 * @param {readonly string[]} httpErrors - captured HTTP >= 400 responses.
 * @returns {Promise<string[]>} diagnostic lines.
 */
async function collectFailureDiagnostics(page, consoleErrors, httpErrors) {
  /** @type {string[]} */
  const lines = [];
  const dom = await page.evaluate(() => {
    const doc = /** @type {{ document: any }} */ (/** @type {unknown} */ (globalThis)).document;
    const rootEl = doc.getElementById("root");
    const rootInert = rootEl !== null && Boolean(rootEl.inert);
    /** @type {any[]} */
    const dialogEls = [...doc.querySelectorAll('[role="dialog"]')];
    const dialogs = dialogEls.map((el) => {
      const labelledBy = el.getAttribute("aria-labelledby");
      const labelledText = labelledBy
        ? labelledBy.split(/\s+/u).map((/** @type {string} */ id) => doc.getElementById(id)?.textContent?.trim() ?? "").filter(Boolean).join(" ")
        : "";
      return el.getAttribute("aria-label")
        || labelledText
        || el.querySelector("h1, h2, [role='heading']")?.textContent?.trim()
        || (el.getAttribute("data-shortcut-modal") === "settings" ? "Settings" : "(unlabeled dialog)");
    });
    /** @type {any[]} */
    const navButtonEls = [...doc.querySelectorAll("nav button")];
    const navButtons = navButtonEls.map((btn) => (
      btn.getAttribute("aria-label") || btn.textContent?.trim() || "(unlabeled)"
    ));
    return { rootInert, dialogs, navButtons };
  }).catch(() => null);
  if (dom !== null) {
    lines.push(`DIAG  dom: root.inert=${dom.rootInert} dialogs=${JSON.stringify(dom.dialogs)} navButtons=${JSON.stringify(dom.navButtons)}`);
  }
  if (consoleErrors.length > 0) {
    lines.push(`DIAG  console.error (${consoleErrors.length}): ${consoleErrors.join(" | ")}`);
  }
  if (httpErrors.length > 0) {
    lines.push(`DIAG  http>=400 (${httpErrors.length}): ${httpErrors.join(" | ")}`);
  }
  return lines;
}

/**
 * Run the Playwright verification against a running DeepSeek Harness Web GUI.
 * @param {{ url: string, distro?: string, timeoutMs?: number, remoteWorkspace?: boolean }} options - target URL, optional expected distro, and timeout.
 * @returns {Promise<{ ok: boolean, results: SmokeRow[], diagnostics: string[] }>} structured smoke verdict.
 */
export async function runWebUiSmoke({ url, distro = "", timeoutMs = 30_000, remoteWorkspace = false }) {
  /** @type {SmokeRow[]} */
  const results = [];
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {string[]} */
  const consoleErrors = [];
  /** @type {string[]} */
  const httpErrors = [];
  /** @type {string[]} */
  let diagnostics = [];
  /** @type {import("playwright").Browser | undefined} */
  let browser;

  try {
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.on("pageerror", (error) => { pageErrors.push(messageOf(error)); });
    page.on("console", (msg) => {
      if (msg.type() === "error" && consoleErrors.length < 10) {
        consoleErrors.push(msg.text().slice(0, 240));
      }
    });
    page.on("response", (response) => {
      if (response.status() >= 400 && httpErrors.length < 10) {
        httpErrors.push(`${response.status()} ${response.url().slice(0, 160)}`);
      }
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });

    await Promise.race([
      page.getByRole("button", { name: /^(添加工作区|Add workspace|账号菜单|Account menu|设置|Settings)$/u }).first().waitFor({ state: "visible", timeout: timeoutMs }),
      page.locator('[role="dialog"]').first().waitFor({ state: "visible", timeout: timeoutMs }),
    ]).catch(() => {});
    // Give body-portaled onboarding modals a brief beat to mount if the sidebar painted first.
    await page.locator('[role="dialog"]').first().waitFor({ state: "visible", timeout: 1_500 }).catch(() => {});
    await dismissOnboardingModals(page, timeoutMs);

    const settingsDialog = page.locator('[data-shortcut-modal="settings"]').first();
    /**
     * Open Settings when not already open; re-openable after Escape cleanup.
     */
    const ensureSettingsOpen = async () => {
      if (await settingsDialog.isVisible().catch(() => false)) return;
      const openBudget = Math.min(timeoutMs, 25_000);
      const accountMenuBtn = page.getByRole("button", { name: ACCOUNT_MENU_BUTTON }).first();
      const directSettingsBtn = page.getByRole("button", { name: SETTINGS_TRIGGER_BUTTON }).first();
      await Promise.race([
        accountMenuBtn.waitFor({ state: "visible", timeout: openBudget }),
        directSettingsBtn.waitFor({ state: "visible", timeout: openBudget }),
      ]).catch(() => {});
      if (await accountMenuBtn.isVisible().catch(() => false)) {
        await clickThroughOnboarding(page, accountMenuBtn, openBudget);
        const settingsMenuItem = page.getByRole("menuitem", { name: SETTINGS_TRIGGER_BUTTON }).first();
        await settingsMenuItem.waitFor({ state: "visible", timeout: openBudget });
        await clickThroughOnboarding(page, settingsMenuItem, openBudget);
      } else {
        await directSettingsBtn.waitFor({ state: "visible", timeout: openBudget });
        await clickThroughOnboarding(page, directSettingsBtn, openBudget);
      }
      await settingsDialog.waitFor({ state: "visible", timeout: openBudget });
    };

    let panelEntryError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await ensureSettingsOpen();
        const attemptBudget = Math.min(timeoutMs, 25_000);
        const panelBtn = settingsDialog.getByRole("button", { name: WSL_PANEL_LABEL }).first();
        await panelBtn.waitFor({ state: "visible", timeout: attemptBudget });
        await clickThroughOnboarding(page, panelBtn, attemptBudget);
        await settingsDialog.getByRole("button", { name: /^(Quick check|快速检查)$/u })
          .or(settingsDialog.getByText(/^(Plugin version|插件版本)$/u))
          .first()
          .waitFor({ state: "visible", timeout: attemptBudget });
        const brokenAlert = settingsDialog.locator('[role="alert"]').filter({
          hasText: /sidebar\.workspaces\.directoryFlow|factory:directory\.browser\.web/u,
        });
        if ((await brokenAlert.count()) > 0) {
          throw new Error("panel rendered pickerBroken alert: " + (await brokenAlert.first().innerText()));
        }
        results.push({ name: "panel-entry", ok: true, detail: "Settings → WSL Environment page opens with healthy picker wiring" });
        panelEntryError = undefined;
        break;
      } catch (error) {
        panelEntryError = error;
      }
    }
    if (panelEntryError !== undefined) {
      results.push({ name: "panel-entry", ok: false, detail: messageOf(panelEntryError) });
    }

    try {
      const quickBtn = page.getByRole("button", { name: /^(Quick check|快速检查)$/u }).first();
      await quickBtn.waitFor({ state: "visible", timeout: Math.min(timeoutMs, 20_000) });
      await clickThroughOnboarding(page, quickBtn, timeoutMs);
      const verdictOrSummary = page.getByText(/^(Ready|就绪|Blocked|受阻|Warnings|有警告|Cannot check|无法检查|Check failed|检查失败)|Last check:|上次检查/u).first();
      await verdictOrSummary.waitFor({ state: "visible", timeout: timeoutMs });
      const panelText = await page.locator("body").innerText();
      if (/ERR_MODULE_NOT_FOUND|doctor CLI 未能给出报告|doctor CLI failed/u.test(panelText)) {
        throw new Error(`panel diagnosis hit CLI crash: ${panelText.slice(0, 300)}`);
      }
      // The verdict is the route's, not a text match on the page: every distro
      // wears its own pill, and a second distro's "Cannot check" is not this
      // distro's failure — the first hosted run of this check failed on exactly
      // that while the route said `ready`. Read the clicked distro's result from
      // the page (it carries the host's auth cookie).
      const reply = await page.evaluate(async (name) => {
        const response = await fetch(`/api/wsl-env/status?distro=${encodeURIComponent(name)}`, { headers: { accept: "application/json" } });
        return { status: response.status, body: await response.text() };
      }, distro);
      /** @type {{ verdict?: string, checks?: Array<{ id: string, status?: string }> }} */
      let report;
      try {
        report = JSON.parse(reply.body);
      } catch {
        report = {};
      }
      const errored = (report.checks ?? []).filter((check) => check.status === "error").map((check) => check.id);
      if (reply.status !== 200 || report.verdict === "error" || errored.length > 0) {
        throw new Error(`panel diagnosis failed — status route ${reply.status}, verdict ${String(report.verdict)}, errored checks ${JSON.stringify(errored)}: ${reply.body.slice(0, 1500)}`);
      }
      results.push({ name: "panel-diagnosis", ok: true, detail: "Quick check completed with a valid doctor report" });
    } catch (error) {
      results.push({ name: "panel-diagnosis", ok: false, detail: messageOf(error) });
    }

    try {
      const policyTitle = page.getByText(/^(Sandbox & toolchain cache policy|沙箱与工具链缓存策略)$/u).first();
      await policyTitle.waitFor({ state: "visible", timeout: Math.min(timeoutMs, 20_000) });
      const postureBtn = page.getByRole("button", {
        name: /^(Standard \(default\)|标准（默认）)$/u,
      }).first();
      await postureBtn.waitFor({ state: "visible", timeout: timeoutMs });
      const policyAlert = page.locator('[role="alert"]').filter({
        hasText: /policy route is unavailable|策略配置路由不可用|cannot be edited automatically|暂不支持可视化编辑/u,
      });
      if ((await policyAlert.count()) > 0) {
        throw new Error(`policy card rendered fatal alert: ${await policyAlert.first().innerText()}`);
      }
      results.push({ name: "policy-card", ok: true, detail: "Policy card loaded and rendered security postures" });

      try {
        const balancedBtn = page.getByRole("button", {
          name: /^(Balanced \(bus isolated\)|平衡（隔离总线）)$/u,
        }).first();
        await balancedBtn.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, balancedBtn, timeoutMs);
        const saveBtn = page.getByRole("button", {
          name: /^(Save & sync policy|保存并同步配置)$/u,
        }).first();
        await saveBtn.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, saveBtn, timeoutMs);
        await page.getByText(/Saved to |已写入 /u).first().waitFor({ state: "visible", timeout: timeoutMs });

        const resetBtn = page.getByRole("button", {
          name: /^(Reset defaults|恢复默认)$/u,
        }).first();
        await resetBtn.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, resetBtn, timeoutMs);
        const confirmResetBtn = page.getByRole("button", {
          name: /^(Confirm reset|确认恢复)$/u,
        }).first();
        await confirmResetBtn.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, confirmResetBtn, timeoutMs);
        await page.getByText(/Reset policy overrides|已恢复默认策略|已在 .* 中恢复默认策略/u).first().waitFor({ state: "visible", timeout: timeoutMs });
        results.push({ name: "policy-save", ok: true, detail: "Policy posture save and reset round-trip persisted" });
      } catch (error) {
        results.push({ name: "policy-save", ok: false, detail: messageOf(error) });
      }
    } catch (error) {
      results.push({ name: "policy-card", ok: false, detail: messageOf(error) });
    }

    const openSettings = page.locator('[data-shortcut-modal="settings"]').first();
    if (await openSettings.isVisible().catch(() => false)) {
      const closeBtn = openSettings.getByRole("button", { name: /^(Close|关闭)$/u }).first();
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click().catch(() => {});
      } else {
        await page.keyboard.press("Escape").catch(() => {});
      }
      await openSettings.waitFor({ state: "hidden", timeout: 5_000 }).catch(async () => {
        await page.keyboard.press("Escape").catch(() => {});
        await openSettings.waitFor({ state: "hidden", timeout: 5_000 }).catch(() => {});
      });
    }

    let addButton;
    try {
      addButton = page.getByRole("button", { name: /^(添加工作区|Add workspace)$/u }).first();
      await addButton.waitFor({ state: "visible", timeout: timeoutMs });
      if (await addButton.isDisabled()) throw new Error("Add workspace button is disabled");
      results.push({ name: "add-workspace-button", ok: true, detail: "Add workspace button visible and enabled" });
    } catch (error) {
      addButton = undefined;
      results.push({ name: "add-workspace-button", ok: false, detail: messageOf(error) });
    }

    if (addButton !== undefined) {
      try {
        await clickThroughOnboarding(page, addButton, timeoutMs);
        // The sidebar picker is the plugin's own Miller-column browser behind
        // `directory.browser.web`; only its title changed in 0.4.0-alpha.1.
        const dialog = page.getByRole("dialog", { name: PICKER_DIALOG_NAME }).first();
        await dialog.waitFor({ state: "visible", timeout: timeoutMs });
        const wslBranch = dialog.getByRole("button", { name: /WSL/i }).first();
        await wslBranch.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, wslBranch, timeoutMs);
        if (distro.length > 0) {
          await dialog.getByRole("button", { name: distro, exact: true }).first().waitFor({ state: "visible", timeout: timeoutMs });
          results.push({ name: "picker-dialog", ok: true, detail: `dialog opened and listed distro "${distro}"` });
        } else {
          await dialog.locator('[role="listitem"] button').first().waitFor({ state: "visible", timeout: timeoutMs });
          results.push({ name: "picker-dialog", ok: true, detail: "dialog opened and listed WSL distro(s)" });
        }
      } catch (error) {
        results.push({ name: "picker-dialog", ok: false, detail: messageOf(error) });
      }
    } else {
      results.push({ name: "picker-dialog", ok: false, detail: "skipped because add-workspace button was unavailable" });
    }

    const assertSidebarWorkspacesHealthy = async (/** @type {boolean} */ requireRows) => {
      const header = page.locator("[data-sidebar-workspace-header]").first();
      await header.waitFor({ state: "visible", timeout: timeoutMs });
      const listArea = page.locator("[data-sidebar-list-area]").first();
      await listArea.waitFor({ state: "visible", timeout: timeoutMs });
      const crashed = await page.locator("[data-slot-crashed]").count();
      if (crashed > 0) throw new Error(`found ${crashed} crashed slot boundary element(s)`);
      const reactCrash = consoleErrors.find((text) => /Minified React error #185|slot entry crashed in 'sidebar\.workspaces'/u.test(text));
      if (reactCrash !== undefined) throw new Error(`sidebar workspace crash detected: ${reactCrash}`);
      const wsRows = await page.locator('[data-row-key^="workspace:"]').count();
      if (requireRows && wsRows === 0) throw new Error("expected at least 1 rendered workspace row after remote-workspace-flow");
      return wsRows;
    };

    if (remoteWorkspace) {
      try {
        // The picker check above leaves its dialog open; the remote flow needs a clean page.
        for (let attempt = 0; attempt < 4 && (await page.locator('[role="dialog"]').count()) > 0; attempt += 1) {
          await page.keyboard.press("Escape");
          await page.waitForTimeout(150);
        }
        await dismissOnboardingModals(page, timeoutMs);
        const workspacePath = process.env.DSH_WEB_REMOTE_WORKSPACE_PATH?.trim() || "/home/wsluser/dsh-remote-smoke";
        const leaf = workspacePath.split("/").filter(Boolean).at(-1) ?? "dsh-remote-smoke";
        // Since 0.4.0-alpha.1 the official exec-host bundle owns the remote
        // workspace flow: its sidebar header action lists the execution hosts
        // (the WSL distro among them), connects the chosen one, and opens the
        // shared folder browser on it. This plugin's own "Remote WSL" page is
        // only a fallback for bundles without `createWorkspace`.
        const entry = page.getByRole("button", { name: ADD_REMOTE_FOLDER_BUTTON }).first();
        await entry.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, entry, timeoutMs);
        // With one host the flow skips the list and connects at once; with
        // several it shows the list first. A host list that offers the distro
        // by name is chosen; any WSL-named host serves otherwise.
        const hostList = page.getByRole("dialog", { name: ADD_REMOTE_FOLDER_DIALOG }).first();
        const connectDialog = page.getByRole("dialog", { name: HOST_CONNECT_DIALOG }).first();
        await Promise.race([
          hostList.waitFor({ state: "visible", timeout: timeoutMs }),
          connectDialog.waitFor({ state: "visible", timeout: timeoutMs }),
        ]).catch(() => {});
        if ((await hostList.isVisible().catch(() => false))) {
          const hostButton = distro.length > 0
            ? hostList.getByRole("button", { name: new RegExp(`^(?:WSL[^a-zA-Z0-9]*)?${escapeRegExp(distro)}`, "u") }).first()
            : hostList.getByRole("button", { name: /WSL/i }).first();
          await hostButton.waitFor({ state: "visible", timeout: timeoutMs });
          await clickThroughOnboarding(page, hostButton, timeoutMs);
        }
        // The first connection prepares the runtime on the host, which can
        // outlast the connect dialog's own delay; the folder browser replaces
        // it once the host answers.
        const dialog = page.getByRole("dialog", { name: PICKER_DIALOG_NAME }).first();
        await dialog.waitFor({ state: "visible", timeout: timeoutMs });
        // Navigate by typing the absolute path instead of walking the Miller
        // columns: the dialog's path editor lists the typed directory on Enter.
        const editPath = dialog.getByRole("button", { name: /^(Edit path|编辑路径)$/u }).first();
        await editPath.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, editPath, timeoutMs);
        const pathInput = dialog.getByRole("textbox", { name: /^(Edit path|编辑路径)$/u }).first();
        await pathInput.waitFor({ state: "visible", timeout: timeoutMs });
        await pathInput.fill(workspacePath);
        await pathInput.press("Enter");
        const open = dialog.getByRole("button", { name: /^(Open|打开)$/u }).first();
        await open.waitFor({ state: "visible", timeout: timeoutMs });
        // The Open button enables once the listing lands on the typed path;
        // a nonexistent or unreadable directory leaves it disabled.
        const openDeadline = Date.now() + timeoutMs;
        while (Date.now() < openDeadline && (await open.isDisabled().catch(() => true))) {
          await page.waitForTimeout(200);
        }
        if (await open.isDisabled()) throw new Error("folder browser Open button is disabled after navigating to the workspace path");
        await clickThroughOnboarding(page, open, timeoutMs);
        const deadline = Date.now() + timeoutMs;
        let completed = false;
        while (Date.now() < deadline) {
          const text = await page.locator("body").innerText();
          if (text.includes(`Workspace and remote session created. ${workspacePath}`)
            || text.includes(`工作区和远程会话已创建。 ${workspacePath}`)) {
            completed = true;
            break;
          }
          if (await page.getByText(new RegExp(leaf, "u")).first().isVisible().catch(() => false)) {
            completed = true;
            break;
          }
          await page.waitForTimeout(200);
        }
        if (!completed) throw new Error("the add-folder flow neither reported completion nor showed the workspace");
        await page.getByText(new RegExp(leaf, "u")).first().waitFor({ state: "visible", timeout: timeoutMs });
        const health = /** @type {any} */ (await page.evaluate(async () => {
          const response = await fetch("/api/wsl-env/status", { headers: { accept: "application/json" } });
          return response.json();
        }));
        const hosts = health?.remoteWorkspaces?.hosts;
        if (!Array.isArray(hosts) || !hosts.some((host) => typeof host === "string" && host.startsWith("wsl-"))) {
          throw new Error(`remote workspace health has no registered WSL host: ${JSON.stringify(hosts)}`);
        }
        results.push({ name: "remote-workspace-flow", ok: true, detail: `created ${workspacePath} and opened a Session; WSL hosts: ${hosts.join(", ")}` });
      } catch (error) {
        // The official flow reports a failed host connection only as a
        // generic alert ("Couldn't reach <host>"); the reason the Host gave
        // (an unreachable daemon, a failed runtime download, a missing shared
        // library) is in the connection dialog's log region. Capture it here
        // or the next run can only guess at the cause.
        const evidence = await collectConnectFailureEvidence(page);
        results.push({ name: "remote-workspace-flow", ok: false, detail: `${messageOf(error)}${evidence}` });
      }
    }

    try {
      const wsRows = await assertSidebarWorkspacesHealthy(remoteWorkspace);
      results.push({ name: "sidebar-workspaces", ok: true, detail: `sidebar header/list healthy, 0 crashed slots, ${wsRows} workspace row(s)` });
    } catch (error) {
      results.push({ name: "sidebar-workspaces", ok: false, detail: messageOf(error) });
    }

    results.push({
      name: "no-page-errors",
      ok: pageErrors.length === 0,
      detail: pageErrors.length === 0 ? "zero uncaught pageerror events" : pageErrors.join("; "),
    });

    if (!results.every((row) => row.ok)) {
      diagnostics = await collectFailureDiagnostics(page, consoleErrors, httpErrors);
    }
  } finally {
    await browser?.close();
  }

  return { ok: results.every((row) => row.ok), results, diagnostics };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseSmokeArgs(process.argv.slice(2));
    const verdict = await runWebUiSmoke(options);
    process.stdout.write(formatSmokeReport(verdict.results));
    if (verdict.diagnostics.length > 0) {
      process.stderr.write(`${verdict.diagnostics.join("\n")}\n`);
    }
    process.exitCode = verdict.ok ? 0 : 1;
  } catch (error) {
    console.error(`web-ui-smoke: ${messageOf(error)}`);
    process.exitCode = 1;
  }
}
