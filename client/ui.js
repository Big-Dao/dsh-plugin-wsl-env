/**
 * Presentation primitives and inline styling tokens shared by the WSL panel,
 * host-mode reminder banner/badge, and workspace access-mode modal.
 */

import { checkedLabel, copyText, extractCopyableCommand } from "./shared.js";
import { checkDesc, checkTitle, sectionName } from "./i18n.js";

export const styles = {
  panel: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
    padding: "8px 0 16px",
    fontSize: 13,
    lineHeight: 1.55,
  },
  inner: {
    width: "100%",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 18,
  },
  title: { fontSize: 18, lineHeight: "28px", fontWeight: 500 },
  titleRow: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" },
  subtitle: { fontSize: 12, opacity: 0.6, marginTop: 2 },
  updateBanner: {
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "10px 14px",
    borderRadius: 10,
    border: "1px solid rgba(224, 176, 74, 0.55)",
    background: "rgba(224, 176, 74, 0.12)",
    fontSize: 12,
    lineHeight: 1.45,
  },
  updateBannerBody: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 2 },
  updateBannerTitle: { fontWeight: 600, fontSize: 12.5 },
  updateBannerText: { opacity: 0.82, wordBreak: "break-word" },
  versionValue: { fontFamily: "var(--dsh-font-family-code, ui-monospace, monospace)", fontWeight: 600 },
  card: {
    border: "1px solid rgba(128, 128, 128, 0.28)",
    borderRadius: 10,
    padding: "14px 16px",
    display: "flex",
    flexDirection: "column",
    gap: 10,
  },
  cardHead: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    justifyContent: "space-between",
    flexWrap: "wrap",
  },
  cardTitle: { fontSize: 13, fontWeight: 600 },
  hint: { fontSize: 12, opacity: 0.7 },
  row: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
    padding: "8px 10px",
    borderRadius: 6,
    border: "1px solid rgba(128, 128, 128, 0.16)",
  },
  // Three actions can share the row with the distro name and its pill; let
  // them wrap instead of overflowing a narrow sidebar.
  rowHead: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" },
  rowName: { flex: "1 1 120px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  empty: { fontSize: 12, opacity: 0.55, padding: "4px 2px" },
  notice: { fontSize: 12, color: "#ff8f6b" },
  noticeOk: { fontSize: 12, color: "#5ecf86" },
  noticeInfo: { fontSize: 12, opacity: 0.7 },
  detail: { fontSize: 12, opacity: 0.8, display: "flex", flexDirection: "column", gap: 3 },
  repair: { fontSize: 12, wordBreak: "break-word" },
  failure: { fontSize: 12, opacity: 0.85, wordBreak: "break-word" },
  warning: { fontSize: 12, opacity: 0.75, wordBreak: "break-word" },
  accessBanner: {
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    gap: 10,
    width: "calc(100% - 2 * var(--dsh-composer-side-clearance, 12px) - 4 * var(--dsh-composer-dock-inset, 0px))",
    maxWidth: "calc(var(--dsh-composer-card-max-width, 712px) - 4 * var(--dsh-composer-dock-inset, 0px))",
    margin: "0 auto",
    padding: "8px 12px",
    borderRadius: "var(--dsw-radius-lg, 8px)",
    border: "1px solid rgba(224, 176, 74, 0.55)",
    background: "rgba(224, 176, 74, 0.12)",
    fontSize: 12,
    lineHeight: 1.45,
    pointerEvents: "auto",
  },
  accessBannerBody: { flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 3 },
  accessBannerTitle: { fontWeight: 600 },
  accessBannerText: { opacity: 0.85, wordBreak: "break-word" },
  accessBannerActions: { flex: "none", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" },
  modeBadge: { display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" },
  modeChip: {
    display: "inline-flex",
    alignItems: "center",
    padding: "0 6px",
    borderRadius: 999,
    border: "1px solid rgba(128,128,128,.35)",
    fontSize: 11,
    lineHeight: "18px",
    fontWeight: 600,
  },
  modeChipMuted: {
    display: "inline-flex",
    alignItems: "center",
    padding: "0 6px",
    borderRadius: 999,
    border: "1px solid rgba(128,128,128,.25)",
    fontSize: 10.5,
    lineHeight: "17px",
    opacity: 0.8,
  },
  modeChipWarning: {
    display: "inline-flex",
    alignItems: "center",
    padding: "0 6px",
    borderRadius: 999,
    border: "1px solid rgba(224,176,74,.55)",
    background: "rgba(224,176,74,.12)",
    fontSize: 10.5,
    lineHeight: "17px",
  },
  modeToneA: { borderColor: "rgba(224,176,74,.6)", background: "rgba(224,176,74,.14)" },
  modeToneB: { borderColor: "rgba(93,160,255,.6)", background: "rgba(93,160,255,.14)" },
  modeToneLegacy: { borderColor: "rgba(255,120,90,.65)", background: "rgba(255,120,90,.12)" },
  modeToneWindows: { borderColor: "rgba(150,150,150,.45)", background: "rgba(150,150,150,.10)" },
  modeToneAccess: { borderColor: "rgba(180,130,255,.6)", background: "rgba(180,130,255,.12)" },
  modeRowMark: {
    display: "inline-flex",
    alignItems: "center",
    padding: "0 4px",
    borderRadius: 4,
    border: "1px solid rgba(128,128,128,.35)",
    fontSize: 10,
    lineHeight: "15px",
    flexShrink: 0,
  },
  modeWorkspaceMark: {
    display: "inline-flex",
    alignItems: "center",
    marginRight: 6,
    padding: "0 5px",
    borderRadius: 4,
    border: "1px solid rgba(128,128,128,.3)",
    fontSize: 11,
    lineHeight: "18px",
    flex: "0 1000 auto",
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  code: { fontFamily: "var(--dsh-font-family-code, ui-monospace, monospace)", opacity: 0.9 },
  fixableTag: { fontSize: 11, color: "#5ecf86", marginLeft: 4, marginRight: 4 },
  summary: { display: "flex", flexDirection: "column", gap: 3, fontSize: 12 },
  summaryLine: { display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" },
  summaryMuted: { opacity: 0.7 },
  refreshTag: { fontSize: 12, color: "#e0b04a" },
  countOk: { color: "#5ecf86" },
  countWarn: { color: "#e0b04a" },
  countFail: { color: "#ff8f6b" },
  sectionChip: { border: "1px solid rgba(128, 128, 128, 0.2)", borderRadius: 4, padding: "0 5px", fontSize: 11.5 },
  checkDetails: { display: "flex", flexDirection: "column", gap: 4, marginTop: 2 },
  detailToggle: {
    alignSelf: "flex-start",
    padding: 0,
    border: "none",
    background: "transparent",
    color: "inherit",
    opacity: 0.65,
    fontSize: 12,
    cursor: "pointer",
    textDecoration: "underline",
    textUnderlineOffset: 2,
  },
  checkBody: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
    borderLeft: "2px solid rgba(128, 128, 128, 0.22)",
    paddingLeft: 8,
  },
  checkMark: { display: "inline-block", width: 14 },
  checkRemedy: { opacity: 0.6 },
  // The compact aligned table: one row per check, evidence in its own
  // column, the one-line description on hover. Fixed layout keeps the
  // columns aligned across sections and wraps long remedies in place.
  checkTable: { width: "100%", borderCollapse: "collapse", tableLayout: "fixed", fontSize: 12 },
  checkTh: { textAlign: "left", fontWeight: 600, opacity: 0.6, fontSize: 11, padding: "2px 6px", borderBottom: "1px solid rgba(128, 128, 128, 0.25)" },
  checkTd: { padding: "3px 6px", verticalAlign: "top", borderBottom: "1px solid rgba(128, 128, 128, 0.10)", wordBreak: "break-word", opacity: 0.9 },
  checkSectionCell: { padding: "7px 6px 2px", fontWeight: 600, opacity: 0.7, fontSize: 11, letterSpacing: 0.3 },
  checkRowFail: { background: "rgba(255, 143, 107, 0.08)" },
  checkRowWarn: { background: "rgba(224, 176, 74, 0.08)" },
  copyBtn: {
    marginLeft: 6,
    padding: "1px 6px",
    borderRadius: 4,
    fontSize: 11,
    border: "1px solid rgba(128, 128, 128, 0.35)",
    background: "transparent",
    color: "inherit",
    cursor: "pointer",
    opacity: 0.85,
    whiteSpace: "nowrap",
  },
  confirmBar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    padding: "6px 10px",
    borderRadius: 6,
    border: "1px solid rgba(224, 176, 74, 0.45)",
    background: "rgba(224, 176, 74, 0.09)",
    fontSize: 12,
  },
  onboardingBox: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
    padding: "10px 12px",
    borderRadius: 8,
    border: "1px solid rgba(86, 132, 255, 0.3)",
    background: "rgba(86, 132, 255, 0.07)",
    fontSize: 12.5,
  },
  policySection: {
    display: "flex",
    flexDirection: "column",
    gap: 8,
    padding: "8px 10px",
    borderRadius: 6,
    border: "1px solid rgba(128, 128, 128, 0.16)",
  },
  policyLabel: { fontSize: 12, fontWeight: 600 },
  policyChips: { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" },
  policyChip: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    padding: "3px 8px",
    borderRadius: 6,
    border: "1px solid rgba(128, 128, 128, 0.32)",
    background: "transparent",
    color: "inherit",
    fontSize: 12,
    cursor: "pointer",
  },
  policyChipActive: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    padding: "3px 8px",
    borderRadius: 6,
    border: "1px solid rgba(86, 132, 255, 0.65)",
    background: "rgba(86, 132, 255, 0.18)",
    color: "inherit",
    fontSize: 12,
    cursor: "pointer",
  },
  policyInputRow: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" },
  policyInput: {
    flex: "1 1 180px",
    minWidth: 0,
    padding: "4px 8px",
    borderRadius: 6,
    border: "1px solid rgba(128, 128, 128, 0.35)",
    background: "transparent",
    color: "inherit",
    fontSize: 12,
    fontFamily: "var(--dsh-font-family-code, ui-monospace, monospace)",
  },
  policySelect: {
    padding: "3px 8px",
    borderRadius: 6,
    border: "1px solid rgba(128, 128, 128, 0.35)",
    background: "transparent",
    color: "inherit",
    fontSize: 12,
  },
  // A native dropdown paints each row of its popup with the option's own colors. An option
  // without them is transparent text over the popup's base, and that base follows the
  // control's used color scheme — which the host's light theme resolves to the *system*
  // preference (`body { color-scheme: light dark }`), not the app palette. The host's own
  // palette tokens keep the rows in the app theme; the system colors are the fallback where
  // those tokens are absent.
  policyOption: {
    color: "var(--dsw-alias-label-primary, CanvasText)",
    backgroundColor: "var(--dsw-alias-bg-base, Canvas)",
  },
  policyWarnBox: {
    padding: "6px 10px",
    borderRadius: 6,
    border: "1px solid rgba(224, 176, 74, 0.45)",
    background: "rgba(224, 176, 74, 0.10)",
    fontSize: 12,
  },
  migrationSummary: {
    display: "flex",
    alignItems: "center",
    gap: "4px 12px",
    flexWrap: "wrap",
    fontSize: 12,
    fontVariantNumeric: "tabular-nums",
  },
  migrationAlert: {
    padding: "8px 10px",
    borderRadius: 6,
    border: "1px solid rgba(255, 143, 107, 0.45)",
    background: "rgba(255, 143, 107, 0.10)",
    fontSize: 12,
    lineHeight: 1.45,
    wordBreak: "break-word",
  },
  migrationList: {
    display: "flex",
    flexDirection: "column",
    borderRadius: 8,
    border: "1px solid rgba(128, 128, 128, 0.18)",
    overflow: "hidden",
  },
  migrationRow: {
    display: "flex",
    flexDirection: "column",
    gap: 6,
    padding: "9px 12px",
  },
  migrationRowDivider: {
    borderTop: "1px solid rgba(128, 128, 128, 0.12)",
  },
  migrationRowFail: {
    background: "rgba(255, 143, 107, 0.06)",
  },
  migrationRowWarn: {
    background: "rgba(224, 176, 74, 0.06)",
  },
  migrationRowMain: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "6px 12px",
    flexWrap: "wrap",
  },
  migrationMeta: {
    flex: "1 1 200px",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 2,
  },
  migrationTitle: {
    fontSize: 13,
    fontWeight: 500,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  migrationPath: {
    fontSize: 11.5,
    fontFamily: "var(--dsh-font-family-code, ui-monospace, monospace)",
    opacity: 0.6,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  migrationActions: {
    flex: "0 0 auto",
    display: "flex",
    alignItems: "center",
    gap: 8,
    flexWrap: "wrap",
  },
  migrationReason: {
    fontSize: 12,
    lineHeight: 1.45,
    opacity: 0.85,
    paddingLeft: 8,
    borderLeft: "2px solid rgba(128, 128, 128, 0.35)",
    wordBreak: "break-word",
  },
  migrationReasonFail: {
    borderLeftColor: "rgba(255, 143, 107, 0.6)",
  },
  migrationReasonWarn: {
    borderLeftColor: "rgba(224, 176, 74, 0.6)",
  },
  migrationToggle: {
    width: "100%",
    padding: "7px 12px",
    border: "none",
    borderTop: "1px solid rgba(128, 128, 128, 0.12)",
    background: "rgba(128, 128, 128, 0.04)",
    color: "inherit",
    opacity: 0.78,
    fontSize: 12,
    cursor: "pointer",
    textAlign: "center",
  },
};

/** Verdict colors: ready / blocked / error / idle. @type {Record<"ready" | "blocked" | "error" | "idle", { fg: string, bg: string }>} */
export const verdictColors = {
  ready: { fg: "#5ecf86", bg: "rgba(94, 207, 134, 0.14)" },
  blocked: { fg: "#ff8f6b", bg: "rgba(255, 143, 107, 0.14)" },
  error: { fg: "#e0b04a", bg: "rgba(224, 176, 74, 0.14)" },
  idle: { fg: "inherit", bg: "rgba(128, 128, 128, 0.14)" },
};

/**
 * Instantiate presentation components bound to the factory's React runtime.
 * @param {ReactApi} react - the harness React API from `require("react")`.
 */
export function createUi(react) {
  const h = react.createElement;
  const { useState, useEffect } = react;

  /**
   * Inline copy button for self-contained remedy commands.
   * @param {{ text: string, t: ClientTranslate }} props - command string and translate function.
   * @returns {unknown} the button element, or null when nothing is copyable.
   */
  function CopyBtn({ text, t }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
      if (!copied) return undefined;
      const timer = setTimeout(() => setCopied(false), 1500);
      return () => clearTimeout(timer);
    }, [copied]);
    if (typeof text !== "string" || text === "") return null;
    return h(
      "button",
      {
        type: "button",
        title: text,
        "aria-label": `${t("btn.copy")}: ${text}`,
        style: styles.copyBtn,
        onClick: () => {
          void copyText(text).then((ok) => {
            if (ok) setCopied(true);
          });
        },
      },
      copied ? t("btn.copied") : t("btn.copy"),
    );
  }

  /**
   * One status pill.
   * @param {ClientPillProps} props - label, tone, and optional tooltip.
   * @returns {unknown} the pill element.
   */
  function Pill({ label, tone, title }) {
    const color = verdictColors[tone] ?? verdictColors.idle;
    return h(
      "span",
      {
        title,
        style: {
          padding: "1px 8px",
          borderRadius: 999,
          fontSize: 11.5,
          lineHeight: "18px",
          whiteSpace: "nowrap",
          color: color.fg,
          background: color.bg,
        },
      },
      label,
    );
  }

  /**
   * One neutral button; the caller supplies emphasis.
   * @param {ClientBtnProps} props - label, click handler, and optional emphasis/disabled.
   * @returns {unknown} the button element.
   */
  function Btn({ label, onClick, primary, disabled, small }) {
    return h(
      "button",
      {
        type: "button",
        onClick,
        disabled: disabled === true,
        style: {
          padding: small === true ? "3px 9px" : "6px 12px",
          borderRadius: 6,
          fontSize: small === true ? 12 : 12.5,
          border: "1px solid rgba(128, 128, 128, 0.35)",
          background: primary === true ? "rgba(86, 132, 255, 0.18)" : "transparent",
          color: "inherit",
          opacity: disabled === true ? 0.5 : 1,
          cursor: disabled === true ? "default" : "pointer",
          whiteSpace: "nowrap",
        },
      },
      label,
    );
  }

  /**
   * The Settings navigation glyph: a terminal window.
   * @param {{ size?: number, active?: boolean }} props - requested size and selection state.
   * @returns {unknown} the icon element.
   */
  function WslIcon({ size, active }) {
    const edge = typeof size === "number" ? size : 16;
    return h(
      "svg",
      {
        width: edge,
        height: edge,
        viewBox: "0 0 16 16",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.4,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        opacity: active === true ? 1 : 0.85,
        "aria-hidden": "true",
      },
      h("rect", { x: 1.6, y: 2.4, width: 12.8, height: 11.2, rx: 2 }),
      h("path", { d: "M4.4 6.2l2.1 1.8-2.1 1.8" }),
      h("path", { d: "M8.6 9.8h3.1" }),
    );
  }

  /**
   * A titled card.
   * @param {ClientCardProps} props - title, optional head actions, and children.
   * @returns {unknown} the card element.
   */
  function Card({ title, actions, children }) {
    return h(
      "section",
      { style: styles.card },
      h("div", { style: styles.cardHead }, h("h2", { style: { ...styles.cardTitle, margin: 0 } }, title), actions ?? null),
      children,
    );
  }

  /**
   * The pill for one distro's check state.
   * @param {{ state?: ClientCheckRow, t: ClientTranslate }} props - the cached check state, if any, and the translate function.
   * @returns {unknown} the pill element.
   */
  function CheckPill({ state, t }) {
    if (state === undefined || state.phase === undefined) return h(Pill, { label: t("pill.unchecked"), tone: "idle" });
    if (state.phase === "checking") return h(Pill, { label: t("pill.quickRunning"), tone: "idle" });
    if (state.phase === "fullChecking") {
      return h(Pill, {
        label: t("pill.fullRunning"),
        tone: "idle",
        title: t("pill.fullRunningTitle"),
      });
    }
    if (state.phase === "repairing") return h(Pill, { label: t("pill.repairing"), tone: "idle", title: t("pill.repairingTitle") });
    if (state.phase === "installing") return h(Pill, { label: t("pill.installing"), tone: "idle", title: t("pill.installingTitle") });
    if (state.phase === "systemFixing") return h(Pill, { label: t("pill.systemFixing"), tone: "idle", title: t("pill.systemFixingTitle") });
    if (state.phase === "refreshing") return h(Pill, { label: t("pill.refreshing"), tone: "idle", title: t("pill.refreshingTitle") });
    if (state.phase === "error") return h(Pill, { label: t("pill.error"), tone: "error" });
    if (state.verdict === "ready") return h(Pill, { label: t("pill.ready"), tone: "ready" });
    if (state.verdict === "blocked") {
      const count = Array.isArray(state.failures) ? state.failures.length : 0;
      const label = count > 0 ? t("pill.blockedCount", { n: count }) : state.cached === true ? t("pill.blocked") : t("pill.warn");
      return h(Pill, { label, tone: "blocked" });
    }
    return h(Pill, { label: t("pill.checkFailed"), tone: "error" });
  }

  /**
   * A numbered list of doctor findings.
   * @param {{ heading: string, items?: ClientFinding[], severity?: string, repairable?: string[], t: ClientTranslate }} props - heading, findings, whether they block, the ids the explicit repair can repair, and the translate function.
   * @returns {unknown} the list, or null when there is nothing to show.
   */
  function IssueList({ heading, items, severity, repairable, t }) {
    if (!Array.isArray(items) || items.length === 0) return null;
    return h(
      "div",
      null,
      h("div", { style: { opacity: 0.7, marginBottom: 2 } }, heading),
      items.map((item, index) => {
        const title = checkTitle(t, String(item.id));
        return h(
          "div",
          {
            key: `${String(item.id ?? "item")}-${String(index)}`,
            style: severity === "warn" ? styles.warning : styles.failure,
          },
          h("span", { style: { opacity: 0.6, marginRight: 4 } }, `${String(index + 1)}.`),
          title !== item.id ? h("span", { style: { fontWeight: 600, marginRight: 4 } }, title) : null,
          h("span", { style: styles.code }, item.id),
          Array.isArray(repairable) && repairable.includes(item.id)
            ? h("span", { style: styles.fixableTag }, t("issues.fixable"))
            : null,
          " — ",
          item.detail ? `${item.detail}${item.remedy ? t("issues.remedySep") : ""}` : "",
          item.remedy ?? "",
          h(CopyBtn, { text: extractCopyableCommand(item.remedy), t }),
        );
      }),
    );
  }

  /**
   * The repair action's rows: what the doctor did, with its status mark.
   * @param {{ items?: StatusRepair[], t: ClientTranslate }} props - the `fix.*` rows the repair answered with, and the translate function.
   * @returns {unknown} the list, or null when the run has no repair rows.
   */
  function RepairList({ items, t }) {
    if (!Array.isArray(items) || items.length === 0) return null;
    return h(
      "div",
      null,
      h("div", { style: { opacity: 0.7, marginBottom: 2 } }, t("repair.heading", { n: items.length })),
      items.map((item, index) => h(
        "div",
        {
          key: `${String(item.id ?? "fix")}-${String(index)}`,
          style: styles.detail,
        },
        h(
          "div",
          { style: styles.repair },
          h("span", { style: { opacity: 0.6, marginRight: 4 } }, item.status === "ok" ? "✓" : "!"),
          h("span", { style: { fontWeight: 600, marginRight: 4 } }, item.title || checkTitle(t, String(item.id))),
          h("span", { style: styles.code }, String(item.id ?? "")),
          " — ",
          String(item.detail ?? ""),
        ),
        item.remedy === undefined ? null : h("div", { style: styles.warning }, String(item.remedy)),
      )),
    );
  }

  /**
   * The expandable per-check detail: every check the run executed, grouped
   * by the doctor's section order, with its status and evidence. A green row
   * is an assertion ("normal"), and this list is what backs it; a blocked row
   * shows the same rows the failures came from, so nothing is hidden. The
   * catalog rows a quick run never executed are counted in one line instead
   * of listed as fake "not run" checks.
   * @param {{ state: ClientCheckRow, t: ClientTranslate }} props - the cached check state and the translate function.
   * @returns {unknown} the toggle and, open, the grouped list.
   */
  function CheckDetails({ state, t }) {
    const [open, setOpen] = useState(false);
    const checks = Array.isArray(state?.checks) ? state.checks : [];
    if (checks.length === 0) return null;
    const order = ["host", "sandbox", "session", "conf", "net", "agent"];
    const groups = order
      .map((section) => ({ section, rows: checks.filter((row) => row.section === section) }))
      .filter((group) => group.rows.length > 0);
    const other = checks.filter((row) => !order.includes(row.section));
    if (other.length > 0) groups.push({ section: "other", rows: other });
    /**
     * @param {string} status - the doctor's check status.
     * @returns {string} the status mark.
     */
    const mark = (status) => status === "ok" ? "✓" : status === "fail" ? "✗" : status === "warn" ? "!" : status === "unknown" ? "?" : status === "skipped" ? "-" : "i";
    /**
     * @param {string} status - the doctor's check status.
     * @returns {Record<string, unknown>} the mark's color for that status.
     */
    const tone = (status) => status === "ok" ? styles.countOk : status === "fail" ? styles.countFail : status === "warn" || status === "unknown" ? styles.countWarn : styles.summaryMuted;
    /**
     * The localized status word for a mark's tooltip.
     * @param {string} status - the doctor's check status.
     * @returns {string} the localized label.
     */
    const markLabel = (status) => t(`mark.${status}`) === `mark.${status}` ? status : t(`mark.${status}`);
    return h(
      "div",
      { style: styles.checkDetails },
      h("button", {
        type: "button",
        "aria-expanded": open,
        onClick: () => setOpen((previous) => !previous),
        style: styles.detailToggle,
      }, open ? t("details.collapse") : t("details.expand", { n: checks.length })),
      open
        ? h(
          "div",
          { style: styles.checkBody },
          h(
            "table",
            { style: styles.checkTable },
            h("colgroup", null,
              h("col", { style: { width: 30 } }),
              h("col", { style: { width: 220 } }),
              h("col", null),
            ),
            h("thead", null,
              h("tr", null,
                h("th", { style: styles.checkTh, scope: "col" }, t("details.colStatus")),
                h("th", { style: styles.checkTh, scope: "col" }, t("details.colCheck")),
                h("th", { style: styles.checkTh, scope: "col" }, t("details.colResult")),
              ),
            ),
            h("tbody", null,
              groups.flatMap((group) => [
                h("tr", { key: `${group.section}-head` },
                  h("td", { style: styles.checkSectionCell, colSpan: 3, title: t(`section.${group.section}.desc`) }, t("details.groupCount", { name: sectionName(t, group.section), n: group.rows.length })),
                ),
                ...group.rows.map((row) => {
                  const desc = checkDesc(t, String(row.id));
                  const rowTone = row.status === "fail" ? styles.checkRowFail
                    : row.status === "warn" || row.status === "unknown" ? styles.checkRowWarn
                      : undefined;
                  return h(
                    "tr",
                    { key: row.id, style: rowTone },
                    h("td", { style: styles.checkTd },
                      h("span", { style: { ...styles.checkMark, ...tone(row.status) }, title: markLabel(row.status) }, mark(row.status)),
                    ),
                    h("td", { style: styles.checkTd },
                      h("span", { style: { fontWeight: 600 }, title: desc === "" ? undefined : desc }, row.title || checkTitle(t, String(row.id))),
                      h("span", { style: { ...styles.code, opacity: 0.5, marginLeft: 4, fontSize: 11 } }, String(row.id)),
                    ),
                    h("td", { style: styles.checkTd },
                      row.detail ? String(row.detail) : "",
                      row.remedy ? h("span", { style: styles.checkRemedy }, t("details.remedyPrefix", { remedy: String(row.remedy) })) : null,
                      row.remedy ? h(CopyBtn, { text: extractCopyableCommand(row.remedy), t }) : null,
                    ),
                  );
                }),
              ]),
            ),
          ),
          typeof state.notRun === "number" && state.notRun > 0
            ? h("div", { style: styles.hint }, t("hint.notRun", { n: state.notRun }))
            : null,
        )
        : null,
    );
  }

  /**
   * The result's structure: when the check ran and how its rows landed.
   * @param {{ state: ClientCheckRow, t: ClientTranslate }} props - the cached check state and the translate function.
   * @returns {unknown} the summary block.
   */
  function ResultSummary({ state, t }) {
    const counts = state.counts ?? {};
    const statuses = [
      [t("status.ok"), counts.ok, styles.countOk],
      [t("status.warn"), counts.warn, styles.countWarn],
      [t("status.fail"), counts.fail, styles.countFail],
      [t("status.unknown"), counts.unknown, styles.countWarn],
      [t("status.info"), counts.info, styles.summaryMuted],
      [t("status.skipped"), counts.skipped, styles.summaryMuted],
    ].filter(([, n]) => typeof n === "number" && n > 0);
    const sections = Array.isArray(state.sections) ? state.sections : [];
    const separator = t("summary.sep");
    return h(
      "div",
      { style: styles.summary },
      h(
        "div",
        { style: styles.summaryLine },
        h("span", { style: styles.summaryMuted }, state.verdict === "error" ? t("summary.attempt") : t("summary.last")),
        h("span", null, typeof state.checkedAt === "number" ? checkedLabel(state.checkedAt, t) : t("summary.unknownTime")),
        h("span", { style: styles.summaryMuted }, state.full === true
          ? (state.repaired === true ? t("summary.fullRepaired") : t("summary.full"))
          : t("summary.quick")),
        h("span", { style: styles.summaryMuted }, t("summary.source", { source: state.source === "background" ? t("summary.sourceBackground") : t("summary.sourceUser") })),
        state.cached === true ? h("span", { style: styles.summaryMuted }, t("summary.cached")) : null,
        state.phase === "refreshing" ? h("span", { style: styles.refreshTag }, t("summary.refreshing")) : null,
      ),
      state.verdict === "error" ? null : h(
        "div",
        { style: styles.summaryLine },
        statuses.map(([label, n, color]) => h("span", { key: String(label), style: color }, `${String(label)} ${String(n)}`)),
        statuses.length === 0 ? h("span", { style: styles.summaryMuted }, t("summary.noChecks")) : null,
      ),
      state.verdict === "error" || sections.length === 0 ? null : h(
        "div",
        { style: styles.summaryLine },
        h("span", { style: styles.summaryMuted }, t("summary.sections")),
        sections.map((section) => {
          const parts = [];
          if (section.ok > 0) parts.push(`${t("status.ok")} ${String(section.ok)}`);
          if (section.warn > 0) parts.push(`${t("status.warn")} ${String(section.warn)}`);
          if (section.fail > 0) parts.push(`${t("status.fail")} ${String(section.fail)}`);
          if (section.unknown > 0) parts.push(`${t("status.unknown")} ${String(section.unknown)}`);
          return h(
            "span",
            { key: section.section, style: styles.sectionChip, title: t(`section.${section.section}.desc`) },
            h("span", { style: { opacity: 0.7, marginRight: 4 } }, sectionName(t, section.section)),
            parts.length > 0 ? parts.join(separator) : t("summary.noVerdict"),
          );
        }),
      ),
    );
  }

  return {
    Pill,
    Btn,
    CopyBtn,
    WslIcon,
    Card,
    CheckPill,
    IssueList,
    RepairList,
    CheckDetails,
    ResultSummary,
  };
}
