/**
 * Mapped Windows-drive previews for closing replies.
 *
 * The Host detects which Windows drive letters point at WSL distributions;
 * this surface fetches that view once, parses each completed turn's closing
 * Markdown, and renders the WSL file links as native Windows paths. Clicking a
 * chip uses the chat's ordinary openFile path, so the existing right-sidebar
 * document preview renders the file through the mapped drive.
 */

import { WINDOWS_PATHS_PATH } from "./shared.js";
import { mappedMarkdownLinks, parseWindowsPathView } from "./windows-link-model.js";

/**
 * @typedef {import("../lib/windows-path-core.js").WslDriveMapping} WslDriveMapping
 * @typedef {{ checkedAt: number | null, mappings: WslDriveMapping[], error?: string }} WindowsPathView
 * @typedef {{ getSnapshot: () => WindowsPathView, subscribe: (listener: () => void) => () => void, ensure: (force?: boolean) => Promise<void> }} WindowsPathStore
 * @typedef {{ byId?: Record<string, { cwd?: string }> }} ClientSessionsView
 * @typedef {{ data?: { get?: (key: string) => unknown } }} TurnLike
 * @typedef {{ kind?: string, text?: string }} AssistantTextBlock
 * @typedef {{ ctx: ClientServiceHost, sessionId?: string, useSessions?: (select: (state: ClientSessionsView) => string | undefined) => string | undefined, turn?: TurnLike, openFile: (path: string) => void }} TurnTailPreviewProps
 */

/** The local TTL in the browser; the Host cache applies its own refreshMs. */
const CLIENT_REUSE_MS = 2000;

/**
 * One shared mapping store for every mounted preview strip.
 * @param {typeof fetch} [fetcher] - fetch seam for tests.
 * @returns {WindowsPathStore} the store.
 */
export function createWindowsPathStore(fetcher = fetch) {
  /** @type {WindowsPathView} */
  let snapshot = { checkedAt: null, mappings: [] };
  /** @type {Promise<void> | undefined} */
  let pending;
  /** @type {number | null} */
  let fetchedAt = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  /**
   * Fetch the Host's mapping view, reusing one in-flight request.
   * @param {boolean} [force] - bypass the short browser-side reuse window.
   * @returns {Promise<void>} settles after the snapshot is updated.
   */
  const ensure = (force = false) => {
    if (pending !== undefined) return pending;
    if (!force && fetchedAt !== null && Date.now() - fetchedAt < CLIENT_REUSE_MS) return Promise.resolve();
    pending = Promise.resolve()
      .then(() => fetcher(WINDOWS_PATHS_PATH + (force ? "?refresh=1" : ""), { method: "GET" }))
      .then(async (answer) => {
        if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
        return parseWindowsPathView(await answer.json());
      })
      .then((next) => {
        snapshot = next;
      }, (error) => {
        // Keep good mappings from an earlier read while the route is unavailable.
        snapshot = { ...snapshot, error: error instanceof Error ? error.message : String(error) };
      })
      .then(() => {
        fetchedAt = Date.now();
        pending = undefined;
        notify();
      });
    return pending;
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ensure,
  };
}

const styles = {
  root: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    margin: "8px 0",
    padding: "10px 12px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.28))",
    borderRadius: "10px",
    backgroundColor: "var(--dsw-alias-bg-layer-1, transparent)",
    color: "var(--dsw-alias-label-primary, inherit)",
  },
  header: { display: "flex", alignItems: "baseline", flexWrap: "wrap", gap: "8px" },
  title: { fontSize: "12px", fontWeight: 600 },
  hint: { color: "var(--dsw-alias-label-secondary, inherit)", fontSize: "12px" },
  list: { display: "flex", flexWrap: "wrap", gap: "6px" },
  item: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "2px",
    maxWidth: "100%",
    padding: "6px 10px",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.28))",
    borderRadius: "8px",
    backgroundColor: "var(--dsw-alias-bg-base, transparent)",
    color: "inherit",
    cursor: "pointer",
    textAlign: "left",
  },
  label: { color: "var(--dsw-alias-brand-primary, #2563eb)", fontSize: "13px", fontWeight: 500 },
  path: {
    maxWidth: "100%",
    color: "var(--dsw-alias-label-secondary, inherit)",
    fontFamily: "var(--dsh-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace)",
    fontSize: "11px",
    overflowWrap: "anywhere",
  },
};

/**
 * Read the closing assistant's text blocks from a turn's projected data.
 * @param {TurnLike | undefined} turn - the slot owner's turn.
 * @returns {AssistantTextBlock[]} text blocks in reply order.
 */
function closingTextBlocks(turn) {
  let tail;
  try {
    tail = turn?.data?.get?.("turn-tail");
  } catch {
    return [];
  }
  if (typeof tail !== "object" || tail === null) return [];
  const closing = /** @type {{ closing?: { blocks?: unknown } }} */ (tail).closing;
  if (!Array.isArray(closing?.blocks)) return [];
  return closing.blocks.filter((/** @type {unknown} */ block) => {
    if (typeof block !== "object" || block === null) return false;
    const candidate = /** @type {AssistantTextBlock} */ (block);
    return candidate.kind === "text" && typeof candidate.text === "string";
  });
}

/**
 * Instantiate the closing-turn preview strip for one client module.
 * @param {ReactApi} react - harness React hooks.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate }} deps - locale hook factory.
 * @returns {(props: TurnTailPreviewProps) => unknown} a turn-tail list entry component.
 */
export function createWindowsPathsPreview(react, { useTranslate }) {
  const h = react.createElement;
  const { useState, useEffect } = react;
  const store = createWindowsPathStore();
  return function WindowsPathsPreview(props) {
    const t = useTranslate(props.ctx);
    const [, setRevision] = useState(0);
    useEffect(() => {
      let disposed = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let retry;
      const unsubscribe = store.subscribe(() => { setRevision((value) => value + 1); });
      const load = (/** @type {boolean} */ force) => {
        void store.ensure(force).then(() => {
          // The browser half can mount just before the Host route is ready;
          // keep one short retry alive while the view carries an error.
          if (!disposed && store.getSnapshot().error !== undefined) retry = setTimeout(() => { load(true); }, 2000);
        });
      };
      load(false);
      return () => {
        disposed = true;
        if (retry !== undefined) clearTimeout(retry);
        unsubscribe();
      };
    }, []);
    const cwd = typeof props.useSessions === "function"
      ? props.useSessions((state) => state.byId?.[props.sessionId ?? ""]?.cwd)
      : undefined;
    const markdown = closingTextBlocks(props.turn).map((block) => block.text ?? "").join("\n\n");
    const links = mappedMarkdownLinks(markdown, store.getSnapshot().mappings, cwd);
    if (links.length === 0) return null;
    return h(
      "section",
      { style: styles.root, "data-wsl-windows-paths": "", "aria-label": t("windowsPaths.title") },
      h("div", { style: styles.header },
        h("span", { style: styles.title }, t("windowsPaths.title")),
        h("span", { style: styles.hint }, t("windowsPaths.hint"))),
      h("div", { style: styles.list },
        ...links.map((link) => h("button", {
          key: link.windowsPath,
          type: "button",
          title: link.windowsPath,
          "aria-label": t("windowsPaths.preview", { name: link.label, path: link.windowsPath }),
          "data-wsl-windows-path": link.windowsPath,
          style: styles.item,
          onClick: () => { props.openFile(link.windowsPath); },
        },
        h("span", { style: styles.label }, link.label),
        h("span", { style: styles.path }, link.windowsPath)))),
    );
  };
}
