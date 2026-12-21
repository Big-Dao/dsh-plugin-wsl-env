#!/usr/bin/env node
/**
 * Real-host Web GUI Playwright smoke probe for `dsh-plugin-wsl-env`.
 *
 * Drives the actual DeepSeek Harness web UI over HTTP (not stubbed harnesses)
 * and verifies end-to-end frontend integration:
 *   1. Sidebar `WSL 环境` / `WSL Environment` panel entry opens and shows no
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

const PICKER_DIALOG_NAME = /选择工作区目录|Select Workspace Directory/u;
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
      const label = el.getAttribute("aria-label")
        || el.querySelector("h1, h2, [role='heading']")?.textContent?.trim()
        || "";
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

  for (let attempt = 0; attempt < 6 && Date.now() < deadline; attempt += 1) {
    const state = await readModalState(page);
    const nonPickerDialogs = state.dialogs.filter((dialog) => !PICKER_DIALOG_NAME.test(dialog.label));
    if (!state.rootInert && nonPickerDialogs.length === 0) break;

    let clicked = false;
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
        await button.click();
        dismissed.push(`${dialog.label || "dialog"} -> ${pattern.source}`);
        clicked = true;
        const stepDeadline = Math.min(deadline, Date.now() + 2_000);
        while (Date.now() < stepDeadline) {
          const nextState = await readModalState(page);
          const nextNonPicker = nextState.dialogs.filter((d) => !PICKER_DIALOG_NAME.test(d.label));
          if ((!nextState.rootInert && nextNonPicker.length === 0) || JSON.stringify(nextState) !== beforeSnapshot) {
            break;
          }
          await page.waitForTimeout(100);
        }
        break;
      }
      if (clicked) break;
    }

    if (!clicked) break;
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
async function clickThroughOnboarding(page, locator, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const remaining = Math.max(500, deadline - Date.now());
    await dismissOnboardingModals(page, remaining);
    const clickBudget = Math.min(3_000, Math.max(500, deadline - Date.now()));
    try {
      await locator.click({ timeout: clickBudget });
      return;
    } catch (error) {
      if (attempt === 5 || Date.now() >= deadline) throw error;
    }
  }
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
    const dialogs = dialogEls.map((el) => (
      el.getAttribute("aria-label") || el.querySelector("h1, h2")?.textContent?.trim() || "(unlabeled dialog)"
    ));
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
      page.getByRole("button", { name: /^(添加工作区|Add workspace|WSL 环境|WSL Environment)$/u }).first().waitFor({ state: "visible", timeout: timeoutMs }),
      page.locator('[role="dialog"]').first().waitFor({ state: "visible", timeout: timeoutMs }),
    ]).catch(() => {});
    // Give body-portaled onboarding modals a brief beat to mount if the sidebar painted first.
    await page.locator('[role="dialog"]').first().waitFor({ state: "visible", timeout: 1_500 }).catch(() => {});
    await dismissOnboardingModals(page, timeoutMs);

    try {
      const panelBtn = page.getByRole("button", { name: /^(WSL 环境|WSL Environment)$/u }).first();
      await panelBtn.waitFor({ state: "visible", timeout: timeoutMs });
      await clickThroughOnboarding(page, panelBtn, timeoutMs);
      await page.getByText(/^(WSL 环境|WSL Environment)$/u).first().waitFor({ state: "visible", timeout: timeoutMs });
      const brokenAlert = page.locator('[role="alert"]').filter({
        hasText: /sidebar\.workspaces\.directoryFlow|factory:directory\.browser\.web/u,
      });
      if ((await brokenAlert.count()) > 0) {
        throw new Error(`panel rendered pickerBroken alert: ${await brokenAlert.first().innerText()}`);
      }
      results.push({ name: "panel-entry", ok: true, detail: "WSL panel opens with healthy picker wiring" });
    } catch (error) {
      results.push({ name: "panel-entry", ok: false, detail: messageOf(error) });
    }

    try {
      const quickBtn = page.getByRole("button", { name: /^(Quick check|快速检查)$/u }).first();
      await quickBtn.waitFor({ state: "visible", timeout: timeoutMs });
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
      await policyTitle.waitFor({ state: "visible", timeout: timeoutMs });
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
        const dialog = page.getByRole("dialog", { name: /选择工作区目录|Select Workspace Directory/u }).first();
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
        const entry = page.getByRole("button", {
          name: /^(Remote WSL \(experimental\)|远程 WSL（实验）)$/u,
        }).first();
        await entry.waitFor({ state: "visible", timeout: timeoutMs });
        await clickThroughOnboarding(page, entry, timeoutMs);
        await page.getByText(/^(Remote WSL workspace \(experimental\)|远程 WSL 工作区（实验）)$/u).first().waitFor({ state: "visible", timeout: timeoutMs });
        const distroSelect = page.getByRole("combobox", { name: /^(WSL distro|WSL 发行版)$/u }).first();
        await distroSelect.waitFor({ state: "visible", timeout: timeoutMs });
        if (distro.length > 0) await distroSelect.selectOption({ label: distro });
        const cwdInput = page.getByPlaceholder("/home/you/project", { exact: true });
        await cwdInput.waitFor({ state: "visible", timeout: timeoutMs });
        await cwdInput.fill(workspacePath);
        const create = page.getByRole("button", {
          name: /^(Create and add workspace|创建并添加工作区)$/u,
        }).first();
        await create.waitFor({ state: "visible", timeout: timeoutMs });
        if (await create.isDisabled()) throw new Error("Create and add workspace is disabled");
        await clickThroughOnboarding(page, create, timeoutMs);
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
        if (!completed) throw new Error("the remote workspace wizard neither reported completion nor showed the workspace");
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
        const alerts = await page.locator('[role="alert"]').allTextContents().catch(() => []);
        results.push({ name: "remote-workspace-flow", ok: false, detail: `${messageOf(error)}${alerts.length > 0 ? ` — alerts: ${alerts.join(" | ")}` : ""}` });
      }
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
