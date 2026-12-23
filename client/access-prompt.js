/**
 * Overlay prompt triggered when a new WSL UNC workspace is added, asking whether
 * to run it inside the distro or access its UNC share from the Windows host.
 */

import { messageOf, platform, samePath } from "./shared.js";
import { readAccess, switchWorkspaceSessions, writeAccess } from "./access-store.js";
import { styles } from "./ui.js";

/**
 * Bind a fresh per-factory `accessPrompt` pub/sub store and `AccessPrompt`
 * overlay modal to the harness React runtime.
 * @param {ReactApi} react - the harness React API from `require("react")`.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate, Btn: (props: ClientBtnProps) => unknown }} deps - translation hook and button primitive.
 */
export function createAccessPrompt(react, { useTranslate, Btn }) {
  const h = react.createElement;
  const { useState, useEffect, useRef } = react;

  /** One pending prompt, shared by the watcher and the overlay occupant. @type {ClientAccessPrompt} */
  const accessPrompt = {
    value: null,
    listeners: new Set(),
    get() { return accessPrompt.value; },
    set(next) {
      accessPrompt.value = next;
      for (const listener of accessPrompt.listeners) listener();
    },
    subscribe(listener) {
      accessPrompt.listeners.add(listener);
      return () => { accessPrompt.listeners.delete(listener); };
    },
  };

  /**
   * The modal that asks how a newly added distro workspace is opened.
   * @param {ClientPanelProps} props - the client root context.
   * @returns {unknown} the modal, or null while nothing is pending.
   */
  function AccessPrompt({ ctx }) {
    const t = useTranslate(ctx);
    const [request, setRequest] = useState(accessPrompt.get());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(/** @type {string | null} */ (null));
    const dialogRef = useRef(/** @type {ClientElement | null} */ (null));
    const alive = useRef(true);
    const busyRef = useRef(false);
    const epochRef = useRef(0);
    const activeRequest = useRef(accessPrompt.get());

    useEffect(() => {
      alive.current = true;
      return () => { alive.current = false; };
    }, []);

    useEffect(() => accessPrompt.subscribe(() => {
      const next = accessPrompt.get();
      if (next !== activeRequest.current) {
        activeRequest.current = next;
        epochRef.current += 1;
      }
      setRequest(next);
      setError(null);
      busyRef.current = false;
      setBusy(false);
    }), []);

    // A modal that owns the keyboard: focus moves to the recommended choice
    // when it opens, Tab/Shift+Tab cycle its buttons instead of walking into
    // the page behind it, and closing returns focus where it was. Escape and
    // the backdrop keep taking the default: Remote WSL. Nothing is written,
    // which is exactly what "keep the default" means for this record.
    useEffect(() => {
      if (request === null) return undefined;
      const previous = platform.document.activeElement ?? null;
      const dialog = dialogRef.current;
      /** @returns {ClientElement[]} the dialog's enabled buttons, in DOM order. */
      const focusables = () => Array.from(dialog?.querySelectorAll?.("button:not([disabled])") ?? []);
      const first = focusables()[0];
      first?.focus?.();
      /** @param {ClientKeyEvent} event - the key event on the document. */
      const onKey = (event) => {
        if (event.key === "Escape") {
          // A busy prompt owns the resolution: Escape must not dismiss it
          // while its settings write is in flight.
          if (busyRef.current) return;
          accessPrompt.set(null);
          return;
        }
        if (event.key !== "Tab") return;
        const items = focusables();
        if (items.length === 0) return;
        const active = platform.document.activeElement ?? null;
        const index = active === null ? -1 : items.indexOf(active);
        const backwards = event.shiftKey === true;
        const next = index < 0
          ? items[backwards ? items.length - 1 : 0]
          : items[(index + (backwards ? -1 : 1) + items.length) % items.length];
        if (next !== undefined) {
          event.preventDefault?.();
          next.focus?.();
        }
      };
      platform.document.addEventListener("keydown", onKey);
      return () => {
        platform.document.removeEventListener("keydown", onKey);
        previous?.focus?.();
      };
    }, [request]);

    if (request === null) return null;

    const close = () => {
      if (busyRef.current) return;
      accessPrompt.set(null);
    };

    const chooseWindows = async () => {
      if (busyRef.current) return;
      const epoch = epochRef.current;
      const currentRequest = request;
      const isCurrent = () => alive.current && epochRef.current === epoch && activeRequest.current === currentRequest;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      try {
        const current = await readAccess(ctx);
        if (!isCurrent()) return;
        const paths = current.ok === true ? current.paths : [];
        if (current.ok !== true) throw new Error(current.message);
        const next = paths.some((entry) => samePath(entry, currentRequest.path))
          ? paths
          : [...paths, currentRequest.path];
        const failure = await writeAccess(ctx, next, { revision: current.revision, ns: current.ns });
        if (!isCurrent()) return;
        if (failure !== undefined) throw new Error(failure);
        const switchFailure = await switchWorkspaceSessions(ctx, currentRequest.workspaceId);
        if (!isCurrent()) return;
        if (switchFailure !== undefined) throw new Error(switchFailure);
        accessPrompt.set(null);
      } catch (reason) {
        if (isCurrent()) setError(messageOf(reason));
      } finally {
        if (alive.current && epochRef.current === epoch) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    };

    return h(
      "div",
      {
        /** @param {ClientMouseEvent} event - the click on the backdrop. */
        onClick: (event) => { if (event.target === event.currentTarget) close(); },
        style: {
          position: "fixed",
          inset: 0,
          zIndex: 1000,
          pointerEvents: "auto",
          background: "rgba(0, 0, 0, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
        },
      },
      h(
        "div",
        {
          ref: dialogRef,
          role: "dialog",
          "aria-modal": "true",
          "aria-label": t("prompt.aria"),
          style: {
            width: 480,
            maxWidth: "100%",
            display: "flex",
            flexDirection: "column",
            gap: 12,
            padding: "18px 20px 16px",
            borderRadius: 12,
            background: "var(--dsh-bg, #1f1f1f)",
            color: "inherit",
            border: "1px solid rgba(128, 128, 128, 0.35)",
            boxShadow: "0 16px 48px rgba(0, 0, 0, 0.5)",
            fontSize: 13,
          },
        },
        h("div", { style: { fontSize: 15, fontWeight: 600 } }, t("prompt.title")),
        h("div", { style: { fontSize: 12, opacity: 0.6, wordBreak: "break-all" } }, request.path),
        h(
          "div",
          { style: { fontSize: 12.5, opacity: 0.85 } },
          t("prompt.body"),
        ),
        error === null ? null : h("div", { style: styles.notice }, error),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 8, marginTop: 4 } },
          h(Btn, {
            label: t("prompt.remote"),
            primary: true,
            disabled: busy,
            onClick: close,
          }),
          h(Btn, {
            label: t("prompt.windows"),
            disabled: busy,
            onClick: () => { void chooseWindows(); },
          }),
        ),
        h(
          "div",
          { style: { fontSize: 11.5, opacity: 0.5 } },
          t("prompt.foot"),
        ),
      ),
    );
  }

  return { accessPrompt, AccessPrompt };
}
