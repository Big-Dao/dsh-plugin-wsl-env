/**
 * Presentation renderer for the legacy WSL workspace upgrade card in the WSL
 * Environment panel. Exposed as a plain render function (not a nested React
 * component) so the panel's shallow element-tree unit tests inspect every row,
 * status pill, and button directly.
 */

import { migrationStateText } from "./mode-ui.js";
import { styles } from "./ui.js";

/**
 * The migration entry record stored inside the journal.
 * @typedef {import("../lib/workspace-migration-state.js").WorkspaceMigrationEntry} MigrationEntry
 */

/**
 * The migration route answer: the migration status plus the route's `ok` flag.
 * @typedef {import("../lib/workspace-migration.js").WorkspaceMigrationStatus & { ok?: boolean, error?: string }} MigrationReply
 */

/**
 * The migration status card's state: the route answer plus loading/busy flags.
 * @typedef {{ phase: "loading" | "ready" | "error", data: MigrationReply | null, busy: boolean, error?: string }} MigrationState
 */

/** Entries stay expanded in full until the list exceeds this size. */
const COLLAPSE_THRESHOLD = 5;
/** Number of already-upgraded entries kept visible while collapsed. */
const COLLAPSED_MIGRATED_LIMIT = 3;

/**
 * Format a compact display path and tooltip for one migration journal entry.
 * Prefers `host` + `remoteCwd` when available; otherwise summarizes `before`.
 * @param {MigrationEntry} entry - journal entry to format.
 * @returns {{ display: string, tooltip: string } | null} formatted path metadata, or null when unavailable.
 */
export function formatMigrationPath(entry) {
  if (typeof entry.remoteCwd === "string" && entry.remoteCwd.length > 0) {
    const distro = typeof entry.host === "string" && entry.host.length > 0
      ? entry.host.replace(/^wsl-/u, "")
      : "";
    const display = distro.length > 0 ? `${distro}: ${entry.remoteCwd}` : entry.remoteCwd;
    const firstBefore = Array.isArray(entry.before) ? entry.before[0] : undefined;
    const beforePath = firstBefore !== undefined && typeof firstBefore.path === "string" ? firstBefore.path : "";
    const tooltip = beforePath.length > 0 && beforePath !== display ? `${display} (${beforePath})` : display;
    return { display, tooltip };
  }
  if (Array.isArray(entry.before)) {
    const paths = entry.before
      .filter((resource) => typeof resource?.path === "string" && resource.path.length > 0)
      .map((resource) => resource.path);
    const first = paths[0];
    if (first === undefined) return null;
    if (paths.length === 1) return { display: first, tooltip: first };
    return { display: `${first} (+${paths.length - 1})`, tooltip: paths.join("\n") };
  }
  return null;
}

/**
 * Select the migration entries to display, keeping every actionable or unusual
 * row visible and collapsing extra `migrated` rows once the list grows long.
 * Preserves the original journal order.
 * @param {readonly MigrationEntry[]} entries - journal entries in order.
 * @param {boolean} expanded - whether extra migrated entries are expanded.
 * @returns {{ visible: MigrationEntry[], hiddenCount: number, canCollapse: boolean }} visible subset and toggle state.
 */
export function selectVisibleMigrationEntries(entries, expanded) {
  const migratedTotal = entries.filter((entry) => entry.state === "migrated").length;
  const canCollapse = entries.length > COLLAPSE_THRESHOLD && migratedTotal > COLLAPSED_MIGRATED_LIMIT;
  if (!canCollapse || expanded) {
    return { visible: [...entries], hiddenCount: 0, canCollapse };
  }
  let shownMigrated = 0;
  /** @type {MigrationEntry[]} */
  const visible = [];
  for (const entry of entries) {
    if (entry.state !== "migrated") {
      visible.push(entry);
    } else if (shownMigrated < COLLAPSED_MIGRATED_LIMIT) {
      visible.push(entry);
      shownMigrated += 1;
    }
  }
  return { visible, hiddenCount: entries.length - visible.length, canCollapse: true };
}

/**
 * Map a migration journal state onto the panel `Pill` tone.
 * @param {string} state - entry state from the migration journal.
 * @returns {ClientPillProps["tone"]} visual tone for the status pill.
 */
function migrationPillTone(state) {
  if (state === "migrated") return "ready";
  if (state === "failed") return "blocked";
  if (state === "skipped" || state === "pending") return "error";
  return "idle";
}

/**
 * Render the legacy WSL workspace upgrade card using shared UI primitives.
 * @param {{
 *   h: ReactApi["createElement"],
 *   ui: { Card: (props: ClientCardProps) => unknown, Pill: (props: ClientPillProps) => unknown, Btn: (props: ClientBtnProps) => unknown },
 *   migration: MigrationState,
 *   expanded: boolean,
 *   onToggleExpanded: () => void,
 *   onAction: (action: "retry" | "rollback", workspaceId: string) => Promise<void>,
 *   t: ClientTranslate,
 * }} params - render dependencies and current migration card state.
 * @returns {unknown} the rendered card element.
 */
export function renderMigrationCard({ h, ui: { Card, Pill, Btn }, migration, expanded, onToggleExpanded, onAction, t }) {
  const rawEntries = migration.data?.journal?.entries;
  const entries = rawEntries === undefined || rawEntries === null
    ? []
    : Object.values(rawEntries).filter((entry) => entry !== undefined);
  const counts = { migrated: 0, skipped: 0, failed: 0, rolledBack: 0, pending: 0 };
  for (const entry of entries) {
    if (entry.state === "migrated") counts.migrated += 1;
    else if (entry.state === "skipped") counts.skipped += 1;
    else if (entry.state === "failed") counts.failed += 1;
    else if (entry.state === "rolledBack") counts.rolledBack += 1;
    else if (entry.state === "pending") counts.pending += 1;
  }

  const readyOk = migration.phase === "ready" && migration.data?.ok === true;
  const bundleUnavailable = migration.data?.officialBundleAvailable === false;
  const headerActions = readyOk
    ? h(
      "div",
      { style: styles.migrationSummary },
      h("span", { style: counts.migrated > 0 ? styles.countOk : styles.summaryMuted }, t("migration.count.migrated", { n: counts.migrated })),
      h("span", { style: counts.skipped > 0 ? styles.countWarn : styles.summaryMuted }, t("migration.count.skipped", { n: counts.skipped })),
      h("span", { style: counts.failed > 0 ? styles.countFail : styles.summaryMuted }, t("migration.count.failed", { n: counts.failed })),
      counts.rolledBack > 0
        ? h("span", { style: styles.summaryMuted }, t("migration.count.rolledBack", { n: counts.rolledBack }))
        : null,
      counts.pending > 0
        ? h("span", { style: styles.countWarn }, t("migration.count.pending", { n: counts.pending }))
        : null,
    )
    : null;

  /** @type {unknown[]} */
  const body = [];
  if (migration.phase === "loading") {
    body.push(h("div", { style: styles.empty }, t("hint.loading")));
  } else if (migration.phase === "error") {
    body.push(h(
      "div",
      { role: "alert", style: styles.migrationAlert },
      typeof migration.error === "string" && migration.error.length > 0 ? migration.error : t("migration.unavailable"),
    ));
  } else if (migration.data?.ok !== true) {
    if (bundleUnavailable) {
      body.push(h("div", { role: "note", style: styles.policyWarnBox }, t("migration.bundleRequired")));
    } else {
      body.push(h(
        "div",
        { role: "alert", style: styles.migrationAlert },
        typeof migration.data?.error === "string" && migration.data.error.length > 0
          ? migration.data.error
          : t("migration.unavailable"),
      ));
    }
  } else {
    if (bundleUnavailable) {
      body.push(h("div", { role: "note", style: styles.policyWarnBox }, t("migration.bundleRequired")));
    }
    if (counts.pending > 0) {
      body.push(h("div", { role: "note", style: styles.policyWarnBox }, t("migration.pending", { pending: counts.pending })));
    }
    if (entries.length === 0) {
      body.push(h("div", { style: styles.empty }, t("migration.empty")));
    } else {
      const { visible, hiddenCount, canCollapse } = selectVisibleMigrationEntries(entries, expanded);
      const rows = visible.map((entry, index) => {
        const pathInfo = formatMigrationPath(entry);
        const showPath = pathInfo !== null && pathInfo.display !== entry.title;
        const rowTone = entry.state === "failed"
          ? styles.migrationRowFail
          : entry.state === "skipped" || entry.state === "pending"
            ? styles.migrationRowWarn
            : undefined;
        const reasonTone = entry.state === "failed"
          ? styles.migrationReasonFail
          : entry.state === "skipped" || entry.state === "pending"
            ? styles.migrationReasonWarn
            : undefined;
        const actionBtn = entry.state === "migrated"
          ? h(Btn, {
            label: t("migration.rollback"),
            small: true,
            disabled: migration.busy,
            onClick: () => { void onAction("rollback", entry.workspaceId); },
          })
          : entry.state === "skipped" || entry.state === "failed"
            ? h(Btn, {
              label: t("migration.retry"),
              small: true,
              primary: true,
              disabled: migration.busy || bundleUnavailable,
              onClick: () => { void onAction("retry", entry.workspaceId); },
            })
            : entry.state === "rolledBack"
              ? h(Btn, {
                label: t("migration.retryAgain"),
                small: true,
                disabled: migration.busy || bundleUnavailable,
                onClick: () => { void onAction("retry", entry.workspaceId); },
              })
              : null;

        return h(
          "div",
          {
            key: entry.workspaceId,
            style: {
              ...styles.migrationRow,
              ...(index > 0 ? styles.migrationRowDivider : {}),
              ...(rowTone ?? {}),
            },
          },
          h(
            "div",
            { style: styles.migrationRowMain },
            h(
              "div",
              { style: styles.migrationMeta },
              h("span", { style: styles.migrationTitle, title: entry.title }, entry.title),
              showPath
                ? h("span", { style: styles.migrationPath, title: pathInfo.tooltip }, pathInfo.display)
                : null,
            ),
            h(
              "div",
              { style: styles.migrationActions },
              h(Pill, { label: migrationStateText(t, entry.state), tone: migrationPillTone(entry.state) }),
              actionBtn,
            ),
          ),
          typeof entry.reason === "string" && entry.reason.length > 0
            ? h("div", { style: { ...styles.migrationReason, ...(reasonTone ?? {}) } }, entry.reason)
            : null,
        );
      });
      const toggle = canCollapse
        ? h(
          "button",
          {
            type: "button",
            "aria-expanded": expanded,
            style: styles.migrationToggle,
            onClick: onToggleExpanded,
          },
          expanded
            ? t("migration.showLess")
            : t("migration.showMore", { hidden: hiddenCount, total: entries.length }),
        )
        : null;
      body.push(h("div", { style: styles.migrationList }, ...rows, toggle));
    }
  }

  return h(Card, { title: t("card.migration"), actions: headerActions }, ...body);
}
