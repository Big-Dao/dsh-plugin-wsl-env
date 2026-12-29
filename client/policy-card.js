/**
 * Sidebar card for visual WSL sandbox posture, toolchain cache writableRoots,
 * and hidden denyReads policy management (`/api/wsl-env/policy`).
 */

import {
  ALLOWED_DEVICE_NAMES,
  DEFAULT_POLICY,
  DENY_READS_PRESETS,
  SECURITY_POSTURES,
  TOOLCHAIN_CACHE_PRESETS,
  clonePolicy,
  derivePosture,
  sameAllowDevices,
  sameWritableRootsByDistro,
} from "../lib/policy-core.js";
import { messageOf, policyRequest } from "./shared.js";
import { styles } from "./ui.js";

/**
 * Compare two policy states field-by-field.
 * @param {WslPolicyState} a - first policy.
 * @param {WslPolicyState} b - second policy.
 * @returns {boolean} true when equal.
 */
function samePolicy(a, b) {
  return a.distro === b.distro
    && a.sessionSandbox === b.sessionSandbox
    && a.agentBackend === b.agentBackend
    && a.execHostSandboxMode === b.execHostSandboxMode
    && a.socketIsolation === b.socketIsolation
    && a.interopVisibility === b.interopVisibility
    && a.networkIsolation === b.networkIsolation
    && a.writableRoots.length === b.writableRoots.length
    && a.writableRoots.every((v, i) => v === b.writableRoots[i])
    && sameWritableRootsByDistro(a.writableRootsByDistro ?? {}, b.writableRootsByDistro ?? {})
    && a.denyReads.length === b.denyReads.length
    && a.denyReads.every((v, i) => v === b.denyReads[i])
    && sameAllowDevices(a.allowDevices ?? [], b.allowDevices ?? []);
}

/**
 * Toggle all paths belonging to one curated preset in a list.
 * @param {readonly string[]} list - existing path list.
 * @param {readonly string[]} paths - preset paths.
 * @returns {string[]} updated path list.
 */
function togglePresetPaths(list, paths) {
  const present = paths.every((p) => list.includes(p));
  if (present) {
    const drop = new Set(paths);
    return list.filter((p) => !drop.has(p));
  }
  const next = [...list];
  for (const p of paths) {
    if (!next.includes(p)) next.push(p);
  }
  return next;
}

/**
 * Add one trimmed custom path when non-empty and not already present.
 * @param {readonly string[]} list - existing path list.
 * @param {string} raw - raw text input.
 * @returns {string[]} updated path list.
 */
function appendCustomPath(list, raw) {
  const trimmed = raw.trim();
  if (trimmed === "" || list.includes(trimmed)) return [...list];
  return [...list, trimmed];
}

/**
 * List entries outside the preset table, plus the preset paths whose preset
 * is NOT fully configured: a lone `~/.cargo/registry` lights no chip, so it
 * must show as a removable entry instead of disappearing from the editor.
 * @param {readonly string[]} list - configured paths.
 * @param {ReadonlyArray<{ paths: readonly string[] }>} presets - known presets.
 * @returns {string[]} custom paths.
 */
function customEntries(list, presets) {
  const ownedByActivePreset = new Set(
    presets.filter((preset) => preset.paths.every((p) => list.includes(p))).flatMap((preset) => [...preset.paths]),
  );
  return list.filter((entry) => !ownedByActivePreset.has(entry));
}

/**
 * Bind `PolicyCard` to the harness React runtime and shared UI primitives.
 * @param {ReactApi} react - harness React API.
 * @param {ReturnType<typeof import("./ui.js").createUi>} ui - presentation components.
 */
export function createPolicyCard(react, ui) {
  const h = react.createElement;
  const { useState, useEffect, useRef } = react;
  const { Pill, Btn, Card } = ui;

  /**
   * One dropdown row. Every option carries its own colors (`policyOption`): without them the
   * row is transparent text over whatever the popup paints behind it.
   * @param {string} value - the option value.
   * @param {string} label - the visible label.
   * @param {string} [key] - the React key, when it is not the value.
   * @returns {unknown} the option element.
   */
  const option = (value, label, key = value) => h("option", { key, value, style: styles.policyOption }, label);

  /**
   * Render one preset-backed path collection (writableRoots or denyReads).
   * @param {{
   *   heading: string,
   *   hint: string,
   *   values: string[],
   *   presets: ReadonlyArray<{ id: string, paths: readonly string[] }>,
   *   inputValue: string,
   *   onInputChange: (next: string) => void,
   *   onValuesChange: (next: string[]) => void,
   *   disabled: boolean,
   *   headerActions?: unknown,
   *   warning?: string,
   *   missingPaths?: readonly string[],
   *   scopeControl?: unknown,
   *   t: ClientTranslate,
   * }} props - section properties.
   * @returns {unknown} section element.
   */
  function PathPresetSection({
    heading,
    hint,
    values,
    presets,
    inputValue,
    onInputChange,
    onValuesChange,
    disabled,
    headerActions,
    warning,
    missingPaths = [],
    scopeControl,
    t,
  }) {
    const customs = customEntries(values, presets);
    const submitCustom = () => {
      const next = appendCustomPath(values, inputValue);
      if (next.length !== values.length) onValuesChange(next);
      onInputChange("");
    };
    return h(
      "div",
      { style: styles.policySection },
      h(
        "div",
        { style: styles.cardHead },
        h("span", { style: styles.policyLabel }, heading),
        headerActions ?? null,
      ),
      h("div", { style: styles.hint }, hint),
      scopeControl ?? null,
      h(
        "div",
        { style: styles.policyChips },
        presets.map((preset) => {
          const active = preset.paths.every((p) => values.includes(p));
          // Granted is not the same as present: a granted path the last probe
          // did not see warns instead of reading as a green check.
          const absent = active ? preset.paths.filter((p) => missingPaths.includes(p)) : [];
          return h(
            "button",
            {
              key: preset.id,
              type: "button",
              "aria-pressed": active,
              disabled,
              style: active ? styles.policyChipActive : styles.policyChip,
              onClick: () => { onValuesChange(togglePresetPaths(values, preset.paths)); },
            },
            active ? (absent.length > 0 ? "⚠ " : "✓ ") : "+ ",
            t(`policy.preset.${preset.id}`),
          );
        }),
        customs.map((entry) => h(
          "button",
          {
            key: `custom:${entry}`,
            type: "button",
            title: t("policy.removeChip", { path: entry }),
            "aria-label": t("policy.removeChip", { path: entry }),
            disabled,
            style: styles.policyChipActive,
            onClick: () => { onValuesChange(values.filter((v) => v !== entry)); },
          },
          entry,
          " ×",
        )),
      ),
      h(
        "div",
        { style: styles.policyInputRow },
        h("input", {
          type: "text",
          value: inputValue,
          placeholder: t("policy.addPlaceholder"),
          disabled,
          style: styles.policyInput,
          onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
            onInputChange(event.target?.value ?? "");
          },
          onKeyDown: (/** @type {{ key?: string, preventDefault?: () => void }} */ event) => {
            if (event.key === "Enter") {
              event.preventDefault?.();
              submitCustom();
            }
          },
        }),
        h(Btn, {
          label: t("policy.addBtn"),
          small: true,
          disabled: disabled || inputValue.trim() === "",
          onClick: submitCustom,
        }),
      ),
      warning ? h("div", { role: "note", style: styles.policyWarnBox }, warning) : null,
    );
  }

  /**
   * The sidebar policy card.
   * @param {{ distros: string[], onDirsCreated?: (distro: string) => void, t: ClientTranslate }} props - installed distro names, refresh hook, and translator.
   * @returns {unknown} card element.
   */
  function PolicyCard({ distros, onDirsCreated, t }) {
    const [phase, setPhase] = useState("loading");
    const [saved, setSaved] = useState(/** @type {WslPolicyState} */ (DEFAULT_POLICY));
    const [draft, setDraft] = useState(/** @type {WslPolicyState} */ (DEFAULT_POLICY));
    const [presets, setPresets] = useState({
      caches: TOOLCHAIN_CACHE_PRESETS,
      denyReads: DENY_READS_PRESETS,
      devices: /** @type {readonly AllowedDeviceName[]} */ (ALLOWED_DEVICE_NAMES),
      postures: SECURITY_POSTURES,
    });
    const [patchPath, setPatchPath] = useState("");
    const [writable, setWritable] = useState(true);
    const [readonlyReason, setReadonlyReason] = useState("");
    const [hasOverrides, setHasOverrides] = useState(false);
    const [drifts, setDrifts] = useState(/** @type {string[]} */ ([]));
    const [nestedRowIds, setNestedRowIds] = useState(/** @type {string[]} */ ([]));
    const [revision, setRevision] = useState("");
    const [customCache, setCustomCache] = useState("");
    const [customDeny, setCustomDeny] = useState("");
    const [detectDistro, setDetectDistro] = useState("");
    const [scope, setScope] = useState("all");
    const [detecting, setDetecting] = useState(false);
    const [creatingDirs, setCreatingDirs] = useState(false);
    const [detectedPaths, setDetectedPaths] = useState(/** @type {string[] | null} */ (null));
    // Every probe answer is stamped with a sequence number and dropped when a
    // newer probe (or an unmount) superseded it: a slow answer for a distro
    // the user has since switched away from used to overwrite the current one.
    const probeSeq = useRef(0);
    const alive = useRef(true);
    useEffect(() => {
      alive.current = true;
      return () => {
        alive.current = false;
      };
    }, []);
    const [saving, setSaving] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const [confirmSave, setConfirmSave] = useState(false);
    const [notice, setNotice] = useState(/** @type {ClientNotice | null} */ (null));

    const loadPolicy = async () => {
      setPhase("loading");
      try {
        const reply = await policyRequest("", "GET", t);
        if (!alive.current) return;
        const loaded = clonePolicy(reply.policy);
        setSaved(loaded);
        setDraft(clonePolicy(loaded));
        if (reply.presets) {
          setPresets({
            caches: Array.isArray(reply.presets.caches) ? reply.presets.caches : TOOLCHAIN_CACHE_PRESETS,
            denyReads: Array.isArray(reply.presets.denyReads) ? reply.presets.denyReads : DENY_READS_PRESETS,
            devices: Array.isArray(reply.presets.devices) ? reply.presets.devices : ALLOWED_DEVICE_NAMES,
            postures: reply.presets.postures ?? SECURITY_POSTURES,
          });
        }
        setPatchPath(typeof reply.patchPath === "string" ? reply.patchPath : "");
        setWritable(reply.writable !== false);
        setReadonlyReason(typeof reply.readonlyReason === "string" ? reply.readonlyReason : "");
        setHasOverrides(reply.hasOverrides === true);
        setDrifts(Array.isArray(reply.drifts) ? reply.drifts : []);
        setNestedRowIds(Array.isArray(reply.nestedRowIds) ? reply.nestedRowIds : []);
        setRevision(typeof reply.revision === "string" ? reply.revision : "");
        setPhase("ready");
      } catch (error) {
        if (!alive.current) return;
        setPhase("error");
        setNotice({ kind: "error", text: messageOf(error) });
      }
    };

    useEffect(() => {
      void loadPolicy();
    }, []);

    useEffect(() => {
      if (distros.length === 0) {
        // No distro left to probe: retire the stale target too.
        if (detectDistro !== "") setDetectDistro("");
        return;
      }
      if (detectDistro === "" || !distros.includes(detectDistro)) {
        setDetectDistro(distros[0] ?? "");
      }
    }, [distros]);

    // A distro that disappears from the list must not leave the editor pinned
    // to a scope that no longer exists.
    useEffect(() => {
      if (scope !== "all" && !distros.includes(scope)) setScope("all");
    }, [distros, scope]);

    /**
     * Re-probe one distro so the card can tell a granted path from a present
     * one. Only explicit actions call it (the detect and create buttons): the
     * probe boots a stopped distro, which merely opening the sidebar must
     * never do.
     * @param {string} target - distro name.
     * @returns {Promise<void>} completion.
     */
    const refreshDetected = async (target) => {
      if (target === "") return;
      const seq = ++probeSeq.current;
      try {
        const answer = await policyRequest(`?distro=${encodeURIComponent(target)}&detect=1`, "GET", t);
        if (!alive.current || seq !== probeSeq.current) return;
        setDetectedPaths(Array.isArray(answer.detectedPaths) ? answer.detectedPaths : []);
      } catch {
        if (!alive.current || seq !== probeSeq.current) return;
        // An unreachable probe leaves the card at "unknown", never at "present".
        setDetectedPaths(null);
      }
    };

    // A probe's answer describes one distro; switching the scope or the
    // detect target retires it rather than showing another distro's facts.
    useEffect(() => {
      probeSeq.current += 1;
      setDetectedPaths(null);
      setDetecting(false);
    }, [scope, detectDistro]);

    const currentPosture = derivePosture(draft);
    const needsSync = drifts.length > 0 || nestedRowIds.length > 0;
    const dirty = !samePolicy(draft, saved) || needsSync;
    const destructiveRows = nestedRowIds.filter((id) => id === "wsl-shell" || id === "wsl-fs");
    const openingOuterSandbox = draft.execHostSandboxMode === "danger-full-access"
      && saved.execHostSandboxMode !== "danger-full-access";
    const enablingAllowDevices = draft.allowDevices.some((device) => !saved.allowDevices.includes(device));
    /** @param {AllowedDeviceName} device - allowlisted device name. */
    const toggleAllowDevice = (device) => {
      setDraft((prev) => {
        const active = prev.allowDevices.includes(device);
        const nextDevices = active
          ? prev.allowDevices.filter((entry) => entry !== device)
          : [...prev.allowDevices, device];
        const nextEnabling = nextDevices.some((entry) => !saved.allowDevices.includes(entry));
        if (!nextEnabling && !openingOuterSandbox && destructiveRows.length === 0) setConfirmSave(false);
        return { ...prev, allowDevices: nextDevices };
      });
    };
    const disabled = phase !== "ready" || !writable || saving || creatingDirs || detecting;
    const denyWeak = draft.denyReads.length > 0
      && (draft.socketIsolation !== "strict" || draft.interopVisibility !== "masked");
    // The scope decides which list the cache section edits: the shared list,
    // or one distro's own override (which starts as a copy of the shared list
    // and becomes an override on the first edit).
    const scopePaths = scope === "all" ? draft.writableRoots : (draft.writableRootsByDistro[scope] ?? draft.writableRoots);
    const scopeIsOverride = scope !== "all" && Array.isArray(draft.writableRootsByDistro[scope]);
    const scopeDistro = scope === "all" ? "" : scope;
    /**
     * Replace the list the current scope edits: the shared list, or the scoped
     * distro's own override.
     * @param {string[]} next - the new path list.
     * @returns {void}
     */
    const setScopePaths = (next) => {
      setDraft((prev) => (scope === "all"
        ? { ...prev, writableRoots: next }
        : { ...prev, writableRootsByDistro: { ...prev.writableRootsByDistro, [scope]: next } }));
    };
    const useSharedList = () => {
      if (scope === "all") return;
      setDraft((prev) => {
        const next = { ...prev.writableRootsByDistro };
        delete next[scope];
        return { ...prev, writableRootsByDistro: next };
      });
    };
    // A granted path the probe did not see refuses every confined command and
    // write, so the card names it instead of showing a green check.
    // Only the BUILT-IN preset paths are probed: a custom path the user
    // typed (or just created) was never looked for, so it must not wear the
    // missing mark forever.
    const probedPaths = new Set(presets.caches.flatMap((preset) => preset.paths));
    const grantedMissing = detectedPaths === null
      ? []
      : scopePaths.filter((path) => probedPaths.has(path) && !detectedPaths.includes(path));

    /** @param {"standard" | "balanced" | "strict"} name - selected security posture. */
    const applyPosture = (name) => {
      const target = presets.postures[name] ?? SECURITY_POSTURES[name];
      setDraft((prev) => ({
        ...prev,
        socketIsolation: target.socketIsolation,
        interopVisibility: target.interopVisibility,
        networkIsolation: target.networkIsolation,
      }));
    };

    const detectCaches = async () => {
      const target = scopeDistro || detectDistro || distros[0];
      if (!target) return;
      const seq = ++probeSeq.current;
      // Captured once: the answer merges into the draft AS IT IS THEN, so a
      // switch mid-probe writes into the list the user is looking at now.
      const scopeNow = scope;
      setDetecting(true);
      setNotice(null);
      try {
        const answer = await policyRequest(`?distro=${encodeURIComponent(target)}&detect=1`, "GET", t);
        if (!alive.current || seq !== probeSeq.current) return;
        const found = Array.isArray(answer.detectedPaths) ? answer.detectedPaths : [];
        setDetectedPaths(found);
        if (found.length === 0) {
          setNotice({ kind: "info", text: t("policy.detectNone", { distro: target }) });
        } else {
          setDraft((prev) => {
            const current = scopeNow === "all" ? prev.writableRoots : (prev.writableRootsByDistro[scopeNow] ?? prev.writableRoots);
            const next = [...current];
            for (const p of found) {
              if (!next.includes(p)) next.push(p);
            }
            return scopeNow === "all"
              ? { ...prev, writableRoots: next }
              : { ...prev, writableRootsByDistro: { ...prev.writableRootsByDistro, [scopeNow]: next } };
          });
          setNotice({ kind: "ok", text: t("policy.detectDone", { distro: target, paths: found.join(", ") }) });
        }
      } catch (error) {
        if (alive.current && seq === probeSeq.current) setNotice({ kind: "error", text: messageOf(error) });
      } finally {
        // Never gate clearing the busy flag on the probe sequence: a scope or
        // distro switch bumps the sequence, and the stale probe must still
        // release the controls it locked.
        if (alive.current) setDetecting(false);
      }
    };

    const savePolicy = async () => {
      if ((destructiveRows.length > 0 || openingOuterSandbox || enablingAllowDevices) && !confirmSave) {
        setConfirmSave(true);
        setConfirmReset(false);
        setNotice(null);
        return;
      }
      setSaving(true);
      setConfirmReset(false);
      setConfirmSave(false);
      setNotice(null);
      try {
        const answer = await policyRequest("", "POST", t, {
          ...draft,
          expectedRevision: revision,
        });
        if (!alive.current) return;
        const updated = clonePolicy(answer.policy);
        setSaved(updated);
        setDraft(clonePolicy(updated));
        setHasOverrides(answer.hasOverrides === true);
        setDrifts(Array.isArray(answer.drifts) ? answer.drifts : []);
        setNestedRowIds(Array.isArray(answer.nestedRowIds) ? answer.nestedRowIds : []);
        setRevision(typeof answer.revision === "string" ? answer.revision : "");
        setNotice({ kind: "ok", text: t("policy.savedNotice", { file: answer.patchPath || patchPath }) });
      } catch (error) {
        if (!alive.current) return;
        setNotice({ kind: "error", text: messageOf(error) });
      } finally {
        if (alive.current) setSaving(false);
      }
    };

    const mkdirDirs = async () => {
      const target = scopeDistro || detectDistro || distros[0];
      if (!target || scopePaths.length === 0) return;
      setCreatingDirs(true);
      setNotice(null);
      try {
        const answer = await policyRequest("", "POST", t, {
          action: "mkdir",
          distro: target,
          paths: scopePaths,
        });
        if (!alive.current) return;
        const created = Array.isArray(answer.created) ? answer.created : [];
        const existing = Array.isArray(answer.existing) ? answer.existing : [];
        const rejected = Array.isArray(answer.rejected) ? answer.rejected : [];
        if (rejected.length > 0) {
          setNotice({
            // A refused entry leaves a granted path unusable, so it reads as a
            // failure, not as advice the user can skip past.
            kind: "error",
            text: t("policy.mkdirRejected", {
              distro: target,
              created: String(created.length),
              existing: String(existing.length),
              rejected: rejected.map((entry) => `${entry.path} (${entry.reason})`).join(", "),
            }),
          });
        } else if (created.length > 0) {
          setNotice({
            kind: "ok",
            text: t("policy.mkdirCreated", {
              distro: target,
              paths: created.join(", "),
              existing: String(existing.length),
            }),
          });
        } else {
          setNotice({
            kind: "info",
            text: t("policy.mkdirAllExist", { distro: target, count: String(existing.length) }),
          });
        }
        if (created.length > 0) onDirsCreated?.(target);
        await refreshDetected(target);
      } catch (error) {
        if (!alive.current) return;
        setNotice({ kind: "error", text: messageOf(error) });
      } finally {
        if (alive.current) setCreatingDirs(false);
      }
    };

    const resetPolicy = async () => {
      setSaving(true);
      setConfirmReset(false);
      setNotice(null);
      try {
        const answer = await policyRequest("", "POST", t, { action: "reset", expectedRevision: revision });
        if (!alive.current) return;
        const updated = clonePolicy(answer.policy);
        setSaved(updated);
        setDraft(clonePolicy(updated));
        setHasOverrides(answer.hasOverrides === true);
        setDrifts(Array.isArray(answer.drifts) ? answer.drifts : []);
        setNestedRowIds(Array.isArray(answer.nestedRowIds) ? answer.nestedRowIds : []);
        setRevision(typeof answer.revision === "string" ? answer.revision : "");
        setNotice({ kind: "info", text: t("policy.resetNotice", { file: answer.patchPath || patchPath }) });
      } catch (error) {
        if (!alive.current) return;
        setNotice({ kind: "error", text: messageOf(error) });
      } finally {
        if (alive.current) setSaving(false);
      }
    };

    const activeDistro = detectDistro || distros[0] || "";
    const distroOptions = ["", "default", ...distros];
    if (draft.distro && !distroOptions.includes(draft.distro)) {
      distroOptions.push(draft.distro);
    }
    const detectControl = distros.length === 0
      ? null
      : h(
        "div",
        { style: styles.titleRow },
        // Scoped to one distro, the probe targets THAT distro: the picker
        // would offer a choice the request ignores.
        distros.length > 1 && scope === "all"
          ? h(
            "select",
            {
              "aria-label": t("policy.detectTarget"),
              value: activeDistro,
              disabled: disabled || detecting,
              style: styles.policySelect,
              onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                setDetectDistro(event.target?.value ?? "");
              },
            },
            distros.map((name) => option(name, name)),
          )
          : null,
        h(Btn, {
          label: detecting ? t("policy.detecting") : t("policy.detect"),
          small: true,
          disabled: disabled || detecting,
          onClick: () => { void detectCaches(); },
        }),
        scopePaths.length > 0
          ? h(Btn, {
            label: creatingDirs ? t("policy.mkdirRunning") : t("policy.mkdirBtn"),
            small: true,
            disabled: disabled || detecting,
            // One step on purpose: `mkdir -p` only adds missing directories
            // under already-granted paths, and the hidden second confirmation
            // was why the button looked like it did nothing.
            onClick: () => {
              setConfirmReset(false);
              void mkdirDirs();
            },
          })
          : null,
      );

    const scopeControl = distros.length === 0
      ? null
      : h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: 6 } },
        h(
          "div",
          { style: styles.titleRow },
          h("span", { style: styles.hint }, t("policy.scopeLabel")),
          h(
            "select",
            {
              "aria-label": t("policy.scopeLabel"),
              value: scope,
              disabled,
              style: styles.policySelect,
              onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                setScope(event.target?.value ?? "all");
              },
            },
            option("all", t("policy.scopeAll")),
            distros.map((name) => option(name, t("policy.scopeDistro", { distro: name }))),
          ),
          scopeIsOverride
            ? h(Btn, {
              label: t("policy.scopeInherit"),
              small: true,
              disabled,
              onClick: () => { useSharedList(); },
            })
            : null,
        ),
        h("div", { style: styles.hint }, t("policy.scopeHint")),
      );

    return h(
      Card,
      {
        title: t("card.policy"),
        actions: phase === "ready"
          ? h(Pill, {
            label: t(`policy.posture.${currentPosture}`),
            tone: currentPosture === "strict" ? "ready" : currentPosture === "balanced" ? "idle" : "idle",
          })
          : null,
      },
      phase === "loading"
        ? h("div", { style: styles.empty }, t("policy.loading"))
        : phase === "error"
          ? h(
            "div",
            { style: styles.empty },
            notice ? notice.text : t("policy.unavailable"),
          )
          : h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 10 } },
            !writable
              ? h("div", { role: "alert", style: styles.policyWarnBox }, t("policy.readonly", { reason: readonlyReason }))
              : null,
            needsSync
              ? h(
                "div",
                { role: "note", style: styles.policyWarnBox },
                t("policy.driftWarn", { items: [...drifts, ...nestedRowIds.map((id) => `top-level ${id}`)].join(", ") }),
              )
              : null,
            h(
              "div",
              { style: styles.policySection },
              h("span", { style: styles.policyLabel }, t("policy.postureLabel")),
              h(
                "div",
                { style: styles.policyChips },
                (/** @type {const} */ (["standard", "balanced", "strict"])).map((key) => h(
                  "button",
                  {
                    key,
                    type: "button",
                    "aria-pressed": currentPosture === key,
                    disabled,
                    style: currentPosture === key ? styles.policyChipActive : styles.policyChip,
                    onClick: () => { applyPosture(key); },
                  },
                  t(`policy.posture.${key}`),
                )),
              ),
              h(
                "div",
                { style: { ...styles.policyChips, marginTop: 2 } },
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.socketLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.socketLabel"),
                      value: draft.socketIsolation,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = /** @type {WslPolicyState["socketIsolation"]} */ (event.target?.value ?? "off");
                        setDraft((prev) => ({ ...prev, socketIsolation: next }));
                      },
                    },
                    (["off", "session-bus", "strict"]).map((v) => option(v, t(`policy.socket.${v}`))),
                  ),
                ),
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.interopLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.interopLabel"),
                      value: draft.interopVisibility,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = /** @type {WslPolicyState["interopVisibility"]} */ (event.target?.value ?? "visible");
                        setDraft((prev) => ({ ...prev, interopVisibility: next }));
                      },
                    },
                    (["visible", "masked", "disabled"]).map((v) => option(v, t(`policy.interop.${v}`))),
                  ),
                ),
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.networkLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.networkLabel"),
                      value: draft.networkIsolation,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = /** @type {WslPolicyState["networkIsolation"]} */ (event.target?.value ?? "inherit");
                        setDraft((prev) => ({ ...prev, networkIsolation: next }));
                      },
                    },
                    (["inherit", "none"]).map((v) => option(v, t(`policy.network.${v}`))),
                  ),
                ),
              ),
            ),
            h(
              "div",
              { style: styles.policySection },
              h("span", { style: styles.policyLabel }, t("policy.runtimeLabel")),
              h(
                "div",
                { style: styles.policyChips },
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.distroLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.distroLabel"),
                      value: draft.distro,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = event.target?.value ?? "";
                        setDraft((prev) => ({ ...prev, distro: next }));
                      },
                    },
                    distroOptions.map((opt) => option(
                      opt,
                      opt === "" ? t("policy.distro.auto") : opt === "default" ? t("policy.distro.default") : opt,
                      opt === "" ? "__auto__" : opt,
                    )),
                  ),
                ),
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.sessionSandboxLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.sessionSandboxLabel"),
                      value: draft.sessionSandbox,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = /** @type {SessionSandboxMode} */ (event.target?.value ?? "auto");
                        setDraft((prev) => ({ ...prev, sessionSandbox: next }));
                      },
                    },
                    (["auto", "true", "false"]).map((v) => option(v, t(`policy.sessionSandbox.${v}`))),
                  ),
                ),
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.agentBackendLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.agentBackendLabel"),
                      value: draft.agentBackend,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = /** @type {AgentBackendMode} */ (event.target?.value ?? "auto");
                        setDraft((prev) => ({ ...prev, agentBackend: next }));
                      },
                    },
                    (["auto", "native", "shell"]).map((v) => option(v, t(`policy.agentBackend.${v}`))),
                  ),
                ),
                h(
                  "label",
                  { style: styles.policyChips },
                  h("span", { style: styles.hint }, t("policy.execHostSandboxLabel")),
                  h(
                    "select",
                    {
                      "aria-label": t("policy.execHostSandboxLabel"),
                      value: draft.execHostSandboxMode,
                      disabled,
                      style: styles.policySelect,
                      onChange: (/** @type {{ target?: { value?: string } }} */ event) => {
                        const next = /** @type {ExecHostSandboxMode} */ (event.target?.value ?? "workspace-write");
                        if (next !== "danger-full-access" && !enablingAllowDevices && destructiveRows.length === 0) setConfirmSave(false);
                        setDraft((prev) => ({ ...prev, execHostSandboxMode: next }));
                      },
                    },
                    (["workspace-write", "read-only", "danger-full-access"]).map((v) => option(v, t(`policy.execHostSandbox.${v}`))),
                  ),
                ),
              ),
              draft.execHostSandboxMode === "danger-full-access"
                ? h("div", { role: "note", style: styles.policyWarnBox }, t("policy.execHostSandboxDangerWarn"))
                : null,
            ),
            h(
              "div",
              { style: styles.policySection },
              h("div", { style: styles.policyLabel }, t("policy.allowDevicesLabel")),
              h("div", { style: styles.hint }, t("policy.allowDevicesHint")),
              h(
                "div",
                { style: styles.policyChips },
                presets.devices.map((device) => {
                  const active = draft.allowDevices.includes(device);
                  return h(
                    "button",
                    {
                      key: device,
                      type: "button",
                      "aria-pressed": active,
                      disabled,
                      style: active ? styles.policyChipActive : styles.policyChip,
                      onClick: () => { toggleAllowDevice(device); },
                    },
                    active ? "✓ " : "+ ",
                    t(`policy.device.${device}`),
                  );
                }),
              ),
              draft.allowDevices.length > 0
                ? h("div", { role: "note", style: styles.policyWarnBox }, t("policy.allowDevicesWarn"))
                : null,
            ),
            h(PathPresetSection, {
              heading: t("policy.cachesLabel"),
              hint: t("policy.cachesHint"),
              values: scopePaths,
              presets: presets.caches,
              inputValue: customCache,
              onInputChange: setCustomCache,
              onValuesChange: (/** @type {string[]} */ next) => { setScopePaths(next); },
              disabled,
              scopeControl,
              headerActions: detectControl,
              missingPaths: grantedMissing,
              warning: grantedMissing.length > 0 ? `⚠ ${grantedMissing.join(" · ")}` : undefined,
              t,
            }),
            h(PathPresetSection, {
              heading: t("policy.denyLabel"),
              hint: t("policy.denyHint"),
              values: draft.denyReads,
              presets: presets.denyReads,
              inputValue: customDeny,
              onInputChange: setCustomDeny,
              onValuesChange: (/** @type {string[]} */ next) => { setDraft((prev) => ({ ...prev, denyReads: next })); },
              disabled,
              warning: denyWeak ? t("policy.denyStrictWarn") : undefined,
              t,
            }),
            confirmReset
              ? h(
                "div",
                { style: styles.confirmBar },
                h("span", null, t("policy.resetConfirm", { file: patchPath })),
                h(Btn, {
                  label: t("policy.confirmReset"),
                  small: true,
                  primary: true,
                  disabled: saving,
                  onClick: () => { void resetPolicy(); },
                }),
                h(Btn, {
                  label: t("btn.cancel"),
                  small: true,
                  disabled: saving,
                  onClick: () => { setConfirmReset(false); },
                }),
              )
              : confirmSave
              ? h(
                "div",
                { style: styles.confirmBar },
                h(
                  "span",
                  null,
                  [
                    destructiveRows.length > 0
                      ? t("policy.saveTopLevelConfirm", { file: patchPath, rows: destructiveRows.join(", ") })
                      : "",
                    openingOuterSandbox ? t("policy.saveDangerOuterConfirm", { file: patchPath }) : "",
                    enablingAllowDevices ? t("policy.saveAllowDevicesConfirm", { file: patchPath, devices: draft.allowDevices.join(", ") }) : "",
                  ].filter(Boolean).join(" "),
                ),
                h(Btn, {
                  label: t("policy.confirmSave"),
                  small: true,
                  primary: true,
                  disabled: saving,
                  onClick: () => { void savePolicy(); },
                }),
                h(Btn, {
                  label: t("btn.cancel"),
                  small: true,
                  disabled: saving,
                  onClick: () => { setConfirmSave(false); },
                }),
              )
              : null,
            notice === null
              ? null
              : h("div", {
                role: notice.kind === "error" ? "alert" : "status",
                style: notice.kind === "ok" ? styles.noticeOk : notice.kind === "info" ? styles.noticeInfo : styles.notice,
              }, notice.text),
            h(
              "div",
              { style: styles.cardHead },
              h(
                "div",
                { style: styles.titleRow },
                h(Btn, {
                  label: saving ? t("policy.saving") : t("policy.save"),
                  primary: true,
                  disabled: disabled || !dirty,
                  onClick: () => { void savePolicy(); },
                }),
                hasOverrides
                  ? h(Btn, {
                    label: t("policy.reset"),
                    small: true,
                    disabled: disabled || saving,
                    onClick: () => {
                      setConfirmReset(true);
                    },
                  })
                  : null,
              ),
              patchPath ? h("span", { style: styles.hint }, t("policy.pathCaption", { file: patchPath })) : null,
            ),
          ),
    );
  }

  return PolicyCard;
}
