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
import { isRemoteWorkspacePlaceholderPath } from "./preset-consent.js";
import { mappedMarkdownLinks, parseWindowsPathView } from "./windows-link-model.js";

/**
 * @typedef {import("../lib/windows-path-core.js").WslDriveMapping} WslDriveMapping
 * @typedef {{ checkedAt: number | null, mappings: WslDriveMapping[], error?: string }} WindowsPathView
 * @typedef {{ getSnapshot: () => WindowsPathView, subscribe: (listener: () => void) => () => void, ensure: (force?: boolean) => Promise<void> }} WindowsPathStore
 * @typedef {{ cwd?: string, localPath?: string }} ClientSessionPathRow
 * @typedef {{ byId?: Record<string, ClientSessionPathRow> }} ClientSessionsView
 * @typedef {{ data?: { get?: (key: string) => unknown } }} TurnLike
 * @typedef {{ kind?: string, text?: string }} AssistantTextBlock
 * @typedef {{ ctx: ClientServiceHost, sessionId?: string, useSessions?: (select: (state: ClientSessionsView) => ClientSessionPathRow | undefined) => ClientSessionPathRow | undefined, useProjection?: (name: string) => unknown, turn?: TurnLike, openFile: (path: string) => void }} TurnTailPreviewProps
 */

/** The local TTL in the browser; the Host cache applies its own refreshMs. */
const CLIENT_REUSE_MS = 2000;

/**
 * One shared mapping store for every mounted preview strip.
 * @param {typeof fetch} [fetcher] - fetch seam for tests.
 * @param {{ now?: () => number, retryBaseMs?: number, retryMaxMs?: number, maxAttempts?: number, setTimer?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>, clearTimer?: (timer: ReturnType<typeof setTimeout>) => void }} [options] - clock, retry bounds, the attempt cap and timer seams for tests.
 * @returns {WindowsPathStore} the store.
 */
export function createWindowsPathStore(fetcher = fetch, options = {}) {
  /** @type {WindowsPathView} */
  let snapshot = { checkedAt: null, mappings: [] };
  /** @type {Promise<void> | undefined} */
  let pending;
  /** @type {number | null} */
  let fetchedAt = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const retryBaseMs = typeof options.retryBaseMs === "number" && options.retryBaseMs > 0 ? options.retryBaseMs : 2_000;
  const retryMaxMs = typeof options.retryMaxMs === "number" && options.retryMaxMs >= retryBaseMs ? options.retryMaxMs : 60_000;
  // A failing route is retried a bounded number of times, then left alone
  // until a strip remounts or something asks for a refresh: without the cap a
  // long outage turned every mounted strip into a request every retryMaxMs
  // forever (#173 item 5).
  const maxAttempts = typeof options.maxAttempts === "number" && options.maxAttempts >= 1 ? options.maxAttempts : 6;
  const setTimer = typeof options.setTimer === "function"
    ? options.setTimer
    : (/** @type {() => void} */ callback, /** @type {number} */ delay) => setTimeout(callback, delay);
  const clearTimer = typeof options.clearTimer === "function"
    ? options.clearTimer
    : (/** @type {ReturnType<typeof setTimeout>} */ timer) => clearTimeout(timer);
  let failures = 0;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let retryTimer;
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimer(retryTimer);
      retryTimer = undefined;
    }
  };
  // ONE shared retry timer per store (one resource key), with exponential
  // backoff capped at retryMaxMs and at maxAttempts requests in a row. It only
  // runs while at least one preview is subscribed, so unmounting the last
  // strip stops the timer.
  const scheduleRetry = () => {
    if (retryTimer !== undefined || listeners.size === 0) return;
    if (failures >= maxAttempts) return;
    const attempt = Math.max(1, failures);
    const delay = Math.min(retryBaseMs * (2 ** Math.min(attempt - 1, 30)), retryMaxMs);
    retryTimer = setTimer(() => {
      retryTimer = undefined;
      if (listeners.size === 0) return;
      void ensure(true);
    }, delay);
  };
  /**
   * Fetch the Host's mapping view, reusing one in-flight request and one
   * scheduled retry across every mounted preview.
   * @param {boolean} [force] - bypass the short browser-side reuse window and any scheduled backoff.
   * @returns {Promise<void>} settles after the snapshot is updated.
   */
  function ensure(force = false) {
    if (pending !== undefined) return pending;
    if (!force) {
      if (fetchedAt !== null && now() - fetchedAt < CLIENT_REUSE_MS) {
        // A fresh cached failure still needs its single shared retry armed.
        if (snapshot.error !== undefined) scheduleRetry();
        return Promise.resolve();
      }
      if (retryTimer !== undefined) return Promise.resolve();
    } else {
      clearRetry();
    }
    pending = Promise.resolve()
      .then(() => fetcher(WINDOWS_PATHS_PATH + (force ? "?refresh=1" : ""), { method: "GET" }))
      .then(async (answer) => {
        if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
        return parseWindowsPathView(await answer.json());
      })
      .then((next) => {
        snapshot = next;
        failures = 0;
        clearRetry();
      }, (error) => {
        // Keep good mappings from an earlier read while the route is unavailable.
        snapshot = { ...snapshot, error: error instanceof Error ? error.message : String(error) };
        failures += 1;
        scheduleRetry();
      })
      .then(() => {
        fetchedAt = now();
        pending = undefined;
        notify();
      });
    return pending;
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearRetry();
          failures = 0;
        }
      };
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
  const memoApi = /** @type {ReactApi & { useMemo?: <T>(factory: () => T, deps: readonly unknown[]) => T }} */ (react);
  /**
   * Use React's memoizer when the runtime provides it; the plain-function
   * test harness omits it and simply recomputes.
   * @template T
   * @param {() => T} factory - computed value.
   * @param {readonly unknown[]} deps - dependencies.
   * @returns {T} the memoized value.
   */
  function useMemo(factory, deps) {
    if (typeof memoApi.useMemo === "function") return memoApi.useMemo(factory, deps);
    return factory();
  }
  const store = createWindowsPathStore();
  return function WindowsPathsPreview(props) {
    const t = useTranslate(props.ctx);
    const [, setRevision] = useState(0);
    const sessionRow = typeof props.useSessions === "function"
      ? props.useSessions((state) => state.byId?.[props.sessionId ?? ""])
      : undefined;
    const cwd = sessionRow?.cwd;
    const localPath = sessionRow?.localPath;
    let hostProjection;
    if (typeof props.useProjection === "function") {
      try {
        hostProjection = props.useProjection("workingDirectoryHost");
      } catch {
        hostProjection = undefined;
      }
    }
    const hostId = hostProjection !== null && typeof hostProjection === "object"
      ? /** @type {{ id?: unknown }} */ (hostProjection).id
      : undefined;
    const isRemoteHost = (typeof hostId === "string" && hostId.length > 0)
      || isRemoteWorkspacePlaceholderPath(cwd)
      || isRemoteWorkspacePlaceholderPath(localPath);
    useEffect(() => {
      if (isRemoteHost) return undefined;
      let disposed = false;
      const unsubscribe = store.subscribe(() => {
        if (!disposed) setRevision((value) => value + 1);
      });
      void store.ensure();
      return () => {
        disposed = true;
        unsubscribe();
      };
    }, [isRemoteHost]);
    const markdown = useMemo(() => closingTextBlocks(props.turn).map((block) => block.text ?? "").join("\n\n"), [props.turn]);
    const mappings = store.getSnapshot().mappings;
    const links = useMemo(
      () => (isRemoteHost ? [] : mappedMarkdownLinks(markdown, mappings, cwd)),
      [isRemoteHost, markdown, mappings, cwd],
    );
    if (isRemoteHost || links.length === 0) return null;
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
