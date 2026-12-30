/**
 * Prominent, explicit consent before a native Windows folder is opened in
 * WSL mode.
 *
 * Two client seams can put a session in WSL mode: creating a session (the
 * same call the composer and "new session" use) and selecting the WSL preset
 * on a blank session. Both are wrapped here. When the workspace is on the
 * native Windows filesystem and the resolved preset is the plugin's WSL
 * preset, the original action waits for a blocking confirmation. The WSL
 * button stays disabled until the operator ticks the acknowledgement box;
 * Escape, the backdrop, or the primary button chooses the recommended native
 * preset. Only an explicit tick + click writes the folder into
 * `auto-preset.wslWindowsWorkspaces`, which is the host-side allowlist the
 * auto-preset guard honors. A denied path can never reach the Host as WSL.
 */

import {
  PRESET_FALLBACK,
  WSL_EXEC_HOST_PRESET,
  isNonWorkspacePreset,
  isWindowsAccessPath,
  isWslUnc,
  platform,
  samePath,
  service,
} from "./shared.js";
import { makeT } from "./i18n.js";
import { readAccess, writeWslConsent } from "./access-store.js";

/**
 * Unwrap Cordis's traceable service proxy to the object that owns the real
 * methods. Assigning a method on the proxy writes to its per-call shadow
 * receiver, leaving the service the UI calls unchanged; guards must replace
 * the method on the raw implementation object.
 * @param {unknown} value - a raw value or a Cordis proxy.
 * @returns {unknown} the raw implementation object.
 */
export function rawService(value) {
  let current = value;
  for (let depth = 0; depth < 8; depth += 1) {
    const inner = current === null || (typeof current !== "object" && typeof current !== "function")
      ? undefined
      : Reflect.get(current, Symbol.for("cordis.original"));
    if (inner === undefined || inner === current) return current;
    current = inner;
  }
  return current;
}

/**
 * Replace one method on a raw service, preserving whether it was an ordinary
 * method or an own accessor. Remote namespace methods are getter-only own
 * properties: a plain assignment throws, while defineProperty can replace the
 * configurable descriptor and later restore it exactly.
 * @param {object} target - raw service object.
 * @param {string} name - method name.
 * @param {Function} wrapped - replacement function.
 * @returns {(() => void) | undefined} disposer, or undefined when not replaceable.
 */
export function replaceMethod(target, name, wrapped) {
  const descriptor = Object.getOwnPropertyDescriptor(target, name);
  if (descriptor === undefined || ("value" in descriptor && descriptor.writable === true)) {
    const original = Reflect.get(target, name);
    if (typeof original !== "function") return undefined;
    Reflect.set(target, name, wrapped);
    return () => {
      if (Reflect.get(target, name) === wrapped) Reflect.set(target, name, original);
    };
  }
  if (descriptor.configurable !== true) return undefined;
  Object.defineProperty(target, name, {
    configurable: true,
    enumerable: descriptor.enumerable ?? true,
    writable: true,
    value: wrapped,
  });
  return () => { Object.defineProperty(target, name, descriptor); };
}

/** Experimental preset bound automatically for placeholder workspaces under the internal remote store. */
export { WSL_EXEC_HOST_PRESET };

/**
 * Whether cwd is a DSH-managed remote workspace placeholder under the
 * official client-ui-exec-host store. The Host route still validates the
 * marker; this is only the client-side shape check.
 * @param {unknown} value - candidate workspace path.
 * @returns {boolean} true for a remote placeholder path.
 */
export function isRemoteWorkspacePlaceholderPath(value) {
  if (typeof value !== "string") return false;
  const normalized = value.trim().replace(/\//gu, "\\").replace(/\\+$/u, "").toLowerCase();
  return /(?:^|\\)data\\client-ui-exec-host\\workspaces\\[0-9a-f]{16}\\[^\\]+/u.test(normalized);
}

/**
 * Whether value is the native POSIX cwd the display adapter shows for a
 * remote execution-host workspace. The sidebar receives this in place of the
 * stored Windows placeholder after the mapping resolves.
 * @param {unknown} value - candidate workspace cwd.
 * @returns {boolean} true for a POSIX-absolute (not UNC) path.
 */
export function isRemoteWorkspaceDisplayPath(value) {
  return typeof value === "string" && /^\/(?!\/)/u.test(value.trim());
}

/**
 * Whether value names a remote execution-host workspace in either its stored
 * placeholder form or the displayed native WSL form. The preset guard must
 * treat both the same or the display adapter would hide the placeholder it
 * relies on.
 * @param {unknown} value - candidate workspace or Session cwd.
 * @returns {boolean} true for a remote execution-host cwd in either form.
 */
export function isExecHostWorkspacePath(value) {
  return isRemoteWorkspacePlaceholderPath(value) || isRemoteWorkspaceDisplayPath(value);
}

/**
 * Native Windows drive or non-WSL UNC path (never a WSL distro share).
 * @param {unknown} value - candidate workspace path.
 * @returns {boolean} true for a native Windows path.
 */
export function isWindowsNativePath(value) {
  if (typeof value !== "string" || value.length === 0 || isWslUnc(value)) return false;
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value);
}

/**
 * A tiny queue-backed confirmation store. The wrapper awaits `ask`; the
 * overlay settles it with "wsl" or "native" from the operator's click.
 * @param {{ timeoutMs?: number, timeout?: number }} [options]
 * @returns {{ ask: (request: Record<string, unknown>) => Promise<"wsl" | "native">, answer: (id: number, choice: "wsl" | "native") => void, dispose: () => void, get: () => (Record<string, unknown> & { id: number }) | null, subscribe: (listener: () => void) => () => void }}
 */
export function createConsentStore(options = {}) {
  const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
    ? options.timeoutMs
    : (typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout >= 0 ? options.timeout : 30000);
  /** @type {Array<Record<string, unknown> & { id: number, resolve: (choice: "wsl" | "native") => void, timer: ReturnType<typeof setTimeout> | undefined }>} */
  const queue = [];
  let sequence = 0;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** @type {(Record<string, unknown> & { id: number }) | null} */
  let current = null;
  const emit = () => {
    current = queue[0] ?? null;
    for (const listener of listeners) listener();
  };
  const settle = (/** @type {Record<string, unknown> & { id: number, resolve: (choice: "wsl" | "native") => void, timer: ReturnType<typeof setTimeout> | undefined }} */ item, /** @type {"wsl" | "native"} */ choice) => {
    if (item.timer !== undefined) clearTimeout(item.timer);
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
    item.resolve(choice === "wsl" ? "wsl" : "native");
    emit();
  };
  return {
    ask(request) {
      return new Promise((resolve) => {
        sequence += 1;
        /** @type {Record<string, unknown> & { id: number, resolve: (choice: "wsl" | "native") => void, timer: ReturnType<typeof setTimeout> | undefined }} */
        const item = { ...request, id: sequence, resolve, timer: undefined };
        queue.push(item);
        if (timeoutMs > 0) {
          item.timer = setTimeout(() => settle(item, "native"), timeoutMs);
        }
        emit();
      });
    },
    answer(id, choice) {
      const head = queue[0];
      if (head === undefined || head.id !== id) return;
      settle(head, choice);
    },
    dispose() {
      for (const item of queue.splice(0)) settle(item, "native");
    },
    get() {
      return current;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

/**
 * Read the roster's selected default preset id on the client.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {Promise<string | undefined>} selected default id, or undefined when unreadable.
 */
async function defaultPresetId(ctx) {
  const presets = service(ctx, "remote:agentPresets");
  if (presets === undefined) return undefined;
  try {
    const roster = await presets.list();
    if (roster.ok !== true) return undefined;
    const entries = Array.isArray(roster.value?.presets) ? roster.value.presets : [];
    return entries.find((entry) => entry && entry.isDefault === true)?.id;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the workspace path for a create request from its cwd or workspaceId.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {{ cwd?: string, workspaceId?: string }} opts - sessions.create options.
 * @returns {string | undefined} the workspace path.
 */
function workspacePath(ctx, opts) {
  if (typeof opts.cwd === "string") return opts.cwd;
  if (typeof opts.workspaceId !== "string") return undefined;
  const workspaces = service(ctx, "workspaces");
  const snapshot = workspaces?.list.getSnapshot();
  return snapshot?.items?.find((item) => item.workspaceId === opts.workspaceId)?.path;
}

/**
 * Record one folder's explicit approval; failure aborts the action instead of
 * creating WSL mode without a durable allowlist entry.
 * @param {ClientServiceHost} ctx - client root context.
 * @param {string} cwd - the approved Windows folder or a directory under it.
 * @returns {Promise<void>} resolves after persistence.
 */
async function rememberConsent(ctx, cwd) {
  const access = await readAccess(ctx);
  if (access.ok !== true) throw new Error(access.message);
  const paths = Array.isArray(access.wslWindows) ? access.wslWindows : [];
  if (paths.some((entry) => samePath(entry, cwd))) return;
  const failure = await writeWslConsent(ctx, [...paths, cwd], { revision: access.revision, ns: access.ns });
  if (failure !== undefined) throw new Error(failure);
}

/**
 * Install both client guards. Returns an idempotent disposer restoring the
 * original methods when this plugin fiber unloads.
 * @param {ClientContext} ctx - client root context.
 * @param {{ prompt: ReturnType<typeof createConsentStore>, hostPreset?: string }} options - consent store and native fallback preset.
 * @returns {() => void} disposer.
 */
export function installPresetConsentGuards(ctx, { prompt, hostPreset }) {
  /**
   * Resolve the host preset fallback when the caller omitted an explicit override.
   * @param {string} target - configured Layer A WSL preset id.
   * @param {string | undefined} [knownDefault] - already-fetched registry default id.
   * @returns {Promise<string>} non-WSL host preset id, defaulting to `"ptc"`.
   */
  const resolveHostPreset = async (target, knownDefault) => {
    if (typeof hostPreset === "string" && hostPreset.length > 0) return hostPreset;
    const candidate = knownDefault !== undefined ? knownDefault : await defaultPresetId(ctx);
    if (typeof candidate === "string" && candidate.length > 0 && candidate !== target && candidate !== PRESET_FALLBACK && candidate !== WSL_EXEC_HOST_PRESET && !isNonWorkspacePreset(candidate)) {
      return candidate;
    }
    return "ptc";
  };
  /** @type {Array<() => void>} */
  const restore = [];
  const t = makeT(ctx);
  const sessions = /** @type {ClientSessionsService | undefined} */ (rawService(service(ctx, "sessions")));
  const originalCreate = sessions?.create;
  if (sessions !== undefined && typeof originalCreate === "function") {
    /** @type {NonNullable<ClientSessionsService["create"]>} */
    const wrappedCreate = async (opts = {}) => {
      const cwd = workspacePath(ctx, opts);
      if (isExecHostWorkspacePath(cwd)) {
        if (isNonWorkspacePreset(opts.agentPreset)) return originalCreate.call(sessions, opts);
        if (opts.agentPreset === undefined && isNonWorkspacePreset(await defaultPresetId(ctx))) {
          return originalCreate.call(sessions, opts);
        }
        return originalCreate.call(sessions, { ...opts, agentPreset: WSL_EXEC_HOST_PRESET });
      }
      // The experimental preset is only valid for a remote-workspace
      // placeholder. On a real WSL UNC workspace it cannot bind an execution
      // host. Refuse the explicit choice instead of quietly substituting a
      // different preset the operator did not select.
      if (isWslUnc(cwd) && opts.agentPreset === WSL_EXEC_HOST_PRESET) {
        throw new Error(t("preset.execHostUncDenied"));
      }
      if (cwd === undefined || !isWindowsNativePath(cwd)) return originalCreate.call(sessions, opts);
      const access = await readAccess(ctx);
      const target = access.ok === true && access.preset.length > 0 ? access.preset : PRESET_FALLBACK;
      const defaultId = await defaultPresetId(ctx);
      const resolved = typeof opts.agentPreset === "string" ? opts.agentPreset : defaultId;
      if (resolved !== target) return originalCreate.call(sessions, opts);
      if (access.ok === true && Array.isArray(access.wslWindows) && isWindowsAccessPath(cwd, access.wslWindows)) {
        return originalCreate.call(sessions, opts);
      }
      const fallbackHost = await resolveHostPreset(target, defaultId);
      const choice = await prompt.ask({ kind: "create", path: cwd, target, hostPreset: fallbackHost });
      if (choice === "wsl") {
        await rememberConsent(ctx, cwd);
        return originalCreate.call(sessions, { ...opts, agentPreset: target });
      }
      return originalCreate.call(sessions, { ...opts, agentPreset: fallbackHost });
    };
    const undo = replaceMethod(sessions, "create", wrappedCreate);
    if (undo !== undefined) restore.push(undo);
  }
  const presets = /** @type {ClientPresetService | undefined} */ (rawService(service(ctx, "remote:agentPresets")));
  const originalSelect = presets?.select;
  if (presets !== undefined && typeof originalSelect === "function") {
    /** @type {ClientPresetService["select"]} */
    const wrappedSelect = async (sessionId, presetId) => {
      const summaries = /** @type {ClientSessionsService | undefined} */ (rawService(service(ctx, "sessions")))?.list.getSnapshot()?.byId;
      const cwd = summaries?.[sessionId]?.cwd;
      if (isExecHostWorkspacePath(cwd)) {
        if (isNonWorkspacePreset(presetId)) return originalSelect.call(presets, sessionId, presetId);
        if (presetId !== WSL_EXEC_HOST_PRESET) return originalSelect.call(presets, sessionId, WSL_EXEC_HOST_PRESET);
      }
      // A real WSL UNC workspace runs through the configured Layer A preset;
      // the experimental exec-host preset is only usable on placeholders.
      // Keep the operator's choice visible: report the refusal rather than
      // selecting a different preset on their behalf.
      if (isWslUnc(cwd) && presetId === WSL_EXEC_HOST_PRESET) {
        return {
          ok: false,
          error: { code: "gateway/bad-request", message: t("preset.execHostUncDenied"), details: {} },
        };
      }
      if (cwd === undefined || !isWindowsNativePath(cwd)) return originalSelect.call(presets, sessionId, presetId);
      // Read the configured target before comparing ids: a custom access.preset
      // must be guarded exactly like the built-in "wsl" fallback.
      const access = await readAccess(ctx);
      const target = access.ok === true && access.preset.length > 0 ? access.preset : PRESET_FALLBACK;
      if (presetId !== target) return originalSelect.call(presets, sessionId, presetId);
      if (access.ok === true && Array.isArray(access.wslWindows) && isWindowsAccessPath(cwd, access.wslWindows)) {
        return originalSelect.call(presets, sessionId, presetId);
      }
      const fallbackHost = await resolveHostPreset(target);
      const choice = await prompt.ask({ kind: "select", path: cwd, target, hostPreset: fallbackHost, sessionId });
      if (choice === "wsl") {
        await rememberConsent(ctx, cwd);
        return originalSelect.call(presets, sessionId, presetId);
      }
      return originalSelect.call(presets, sessionId, fallbackHost);
    };
    const undo = replaceMethod(presets, "select", wrappedSelect);
    if (undo !== undefined) restore.push(undo);
  }
  return () => {
    for (const undo of restore.splice(0)) undo();
    if (typeof prompt.dispose === "function") prompt.dispose();
  };
}

/**
 * Bind the consent store and prominent modal to the factory's React runtime.
 * @param {ReactApi} react - harness React API.
 * @param {{ useTranslate: (ctx: ClientServiceHost) => ClientTranslate, Btn: (props: ClientBtnProps) => unknown }} deps - translation hook and button primitive.
 */
export function createPresetConsent(react, { useTranslate, Btn }) {
  const h = react.createElement;
  const { useState, useEffect, useRef } = react;
  const prompt = createConsentStore();

  /**
   * The blocking, high-contrast approval modal.
   * @param {{ ctx: ClientContext }} props - overlay slot props plus client root.
   * @returns {unknown} the modal, or null while no request is queued.
   */
  function PresetConsentPrompt({ ctx }) {
    const t = useTranslate(ctx);
    const [request, setRequest] = useState(prompt.get());
    const [agreed, setAgreed] = useState(false);
    const dialogRef = useRef(/** @type {ClientElement | null} */ (null));

    useEffect(() => prompt.subscribe(() => {
      setRequest(prompt.get());
      setAgreed(false);
    }), []);

    useEffect(() => {
      if (request === null) return undefined;
      const previous = platform.document.activeElement ?? null;
      dialogRef.current?.querySelector?.("button:not([disabled])")?.focus?.();
      /** @param {ClientKeyEvent} event - document keydown. */
      const onKey = (event) => {
        if (event.key === "Escape") {
          event.preventDefault?.();
          prompt.answer(/** @type {number} */ (request.id), "native");
        }
      };
      platform.document.addEventListener("keydown", onKey);
      return () => {
        platform.document.removeEventListener("keydown", onKey);
        previous?.focus?.();
      };
    }, [request]);

    if (request === null) return null;
    const id = /** @type {number} */ (request.id);
    const chooseNative = () => { prompt.answer(id, "native"); };
    return h(
      "div",
      {
        "data-wsl-consent-backdrop": "",
        /** @param {ClientMouseEvent} event - backdrop click. */
        onClick: (event) => { if (event.target === event.currentTarget) chooseNative(); },
        style: {
          position: "fixed", inset: 0, zIndex: 1100, pointerEvents: "auto",
          background: "rgba(0, 0, 0, 0.68)", backdropFilter: "blur(3px)",
          display: "flex", alignItems: "center", justifyContent: "center", padding: 24,
        },
      },
      h(
        "div",
        {
          ref: dialogRef,
          role: "alertdialog",
          "aria-modal": "true",
          "aria-label": t("consent.aria"),
          "data-wsl-consent-dialog": "",
          style: {
            width: 580, maxWidth: "100%", boxSizing: "border-box",
            display: "flex", flexDirection: "column", gap: 12,
            padding: "20px 22px 18px", borderRadius: 16,
            background: "var(--dsh-bg, #1f1f1f)", color: "inherit",
            border: "2px solid #f59e0b",
            boxShadow: "0 0 0 4px rgba(245, 158, 11, 0.2), 0 24px 72px rgba(0, 0, 0, 0.7)",
            fontSize: 13,
          },
        },
        h(
          "div",
          { style: { display: "flex", alignItems: "center", gap: 10 } },
          h("span", {
            "aria-hidden": true,
            style: {
              display: "inline-flex", alignItems: "center", justifyContent: "center",
              width: 34, height: 34, borderRadius: "50%", flex: "0 0 auto",
              background: "#f59e0b", color: "#1a1300", fontSize: 22, fontWeight: 800,
            },
          }, "!"),
          h("div", { style: { fontSize: 18, fontWeight: 700, lineHeight: 1.3 } }, t("consent.title")),
        ),
        h("div", { style: { color: "#fbbf24", fontSize: 13, fontWeight: 600 } }, t("consent.lead")),
        h("div", {
          style: {
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
            fontSize: 12, wordBreak: "break-all", padding: "8px 10px", borderRadius: 8,
            borderLeft: "4px solid #f59e0b", background: "rgba(245, 158, 11, 0.12)",
          },
        }, String(request.path)),
        h("div", { style: { fontSize: 13, fontWeight: 600 } }, t("consent.body")),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 6, fontSize: 12.5, opacity: 0.92 } },
          h("div", null, "• " + t("consent.point1")),
          h("div", null, "• " + t("consent.point2")),
          h("div", null, "• " + t("consent.point3")),
        ),
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: 8, marginTop: 4 } },
          h(Btn, { label: t("consent.recommended"), primary: true, onClick: chooseNative }),
          h("div", { style: { fontSize: 12.5, fontWeight: 600, marginTop: 4 } }, t("consent.or")),
          h(
            "label",
            {
              style: {
                display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer",
                padding: "9px 10px", borderRadius: 8, border: "1px solid rgba(245, 158, 11, 0.55)",
                background: agreed ? "rgba(245, 158, 11, 0.14)" : "transparent", fontSize: 12.5,
              },
            },
            h("input", {
              type: "checkbox",
              checked: agreed,
              "data-wsl-consent-check": "",
              style: { marginTop: 2 },
              /** @param {{ target?: { checked?: boolean } }} event - checkbox change. */
              onChange: (event) => setAgreed(Boolean(event?.target?.checked)),
            }),
            t("consent.check"),
          ),
          h(Btn, {
            label: t("consent.wsl"),
            disabled: !agreed,
            onClick: () => { if (agreed) prompt.answer(id, "wsl"); },
          }),
        ),
        h("div", { style: { fontSize: 11.5, opacity: 0.6, lineHeight: 1.5 } }, t("consent.foot")),
      ),
    );
  }

  return { consentPrompt: prompt, PresetConsentPrompt, installPresetConsentGuards };
}
