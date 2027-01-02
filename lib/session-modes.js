/**
 * Host row for the session/workspace mode snapshot and legacy-session repair.
 *
 * The snapshot classifies every visible workspace and session from the
 * existing Host services and the pure policy module. The repair seam wraps the
 * session controller's resolve path so an invalid legacy session composes its
 * target preset before the agent mounts, then records the change as a normal
 * `agent-preset/selected` event plus one audit entry. It never rewrites the
 * session header or raw log and never switches a session with an open turn.
 *
 * This is a TypeScript source built to `lib/session-modes.js`; edit THIS file
 * and run `pnpm run build`.
 *
 * @module dsh-plugin-wsl-env/session-modes
 */
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import z from "@deepseek-ai/schemastery";
import { installFacadeMethodStacked } from "./facade-method-stack.js";
import { beginSessionRepair, endSessionRepair } from "./session-mode-coordination.js";
import { publishSessionModeSeam, sessionModeSeam } from "./session-mode-seam.js";
import { WSL_EXEC_HOST_PRESET, classifySessionMode, classifyWorkspaceMode, isBPlaceholderPath, isModeMismatch, targetPresetId, workspaceMigrationState, } from "./session-mode-policy.js";
import { readSessionModeConversions, recordSessionModeConversion, sessionModeConversionPath, } from "./session-modes-state.js";
import { mountTakeover } from "./service-takeover.js";
import { workspaceChangesDiagnosticSnapshots } from "./environment-wsl-core.js";
import { isNonWorkspacePreset } from "./preset-choice.js";
export const name = "session-modes";
export const inject = [
    "workspaceRegistry",
    "workspaceMigration",
    "sessionController",
    "agentPresets",
    "sessionQuery",
    "agents",
];
export const Config = z.object({ repairLegacySessions: z.boolean().default(true) });
function isUnrecordedImportedSession(input) {
    return input.projected === null
        && input.headerPreset === undefined
        && input.selectable === true
        && input.blank === false;
}
/**
 * Extract the first non-empty diagnostic line from a preset's `broken` field,
 * capped so a multi-line stack or row list stays readable in status snapshots.
 */
function firstDiagnosticLine(broken) {
    if (typeof broken !== "string")
        return undefined;
    const line = broken.split(/\r?\n/u).map((entry) => entry.trim()).find((entry) => entry.length > 0);
    if (line === undefined)
        return undefined;
    return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}
export class SessionModesService {
    ctx;
    config;
    auditPath;
    now;
    availabilityTtlMs;
    availableTargets = new Set();
    unavailableReasons = new Map();
    availabilityAt = Number.NEGATIVE_INFINITY;
    repairContext = new AsyncLocalStorage();
    seamDisposers = [];
    seamStackDepths = new Map();
    installed = false;
    disposed = false;
    sessionChains = new Map();
    constructor(ctx, config, options = {}) {
        this.ctx = ctx;
        this.config = config;
        this.auditPath = options.auditPath ?? sessionModeConversionPath();
        this.now = options.now ?? (() => new Date());
        this.availabilityTtlMs = options.availabilityTtlMs ?? 1_000;
    }
    service(name) {
        try {
            return this.ctx.get(name);
        }
        catch {
            return undefined;
        }
    }
    access() {
        const policy = this.service("wslAccessPolicy");
        const defaultId = this.service("agentPresets")?.defaultId;
        const wslPresetId = policy?.wslPresetId() ?? "wsl";
        const fallbackHost = typeof defaultId === "string"
            && defaultId !== wslPresetId
            && defaultId !== WSL_EXEC_HOST_PRESET
            && !isNonWorkspacePreset(defaultId)
            ? defaultId
            : "ptc";
        const policyHost = policy?.hostPresetId();
        const hostPresetId = policyHost !== undefined && !isNonWorkspacePreset(policyHost) ? policyHost : fallbackHost;
        const hostPresetIds = [...new Set([hostPresetId, "ptc", "standard", "cordis"])]
            .filter((id) => id.length > 0 && id !== wslPresetId && id !== WSL_EXEC_HOST_PRESET && !isNonWorkspacePreset(id));
        return {
            policyAvailable: policy !== undefined,
            access: {
                windowsWorkspaces: policy?.windowsWorkspaces() ?? [],
                wslWindowsWorkspaces: policy?.wslWindowsWorkspaces() ?? [],
                wslPresetId,
                wslExecHostPresetId: WSL_EXEC_HOST_PRESET,
                hostPresetId,
                hostPresetIds,
            },
        };
    }
    bundleAvailable() {
        try {
            return this.service("workspaceMigration")?.status().officialBundleAvailable === true;
        }
        catch {
            return false;
        }
    }
    async refreshAvailability() {
        const nowMs = this.now().getTime();
        if (nowMs - this.availabilityAt < this.availabilityTtlMs)
            return;
        const { access } = this.access();
        const presets = this.service("agentPresets");
        const next = new Set();
        const reasons = new Map();
        if (presets?.resolve !== undefined) {
            const targets = [
                ["wsl-a", access.wslPresetId],
                ["wsl-b", access.wslExecHostPresetId],
                ["host", access.hostPresetId],
            ];
            for (const [target, id] of targets) {
                if (id === undefined)
                    continue;
                try {
                    const resolved = await presets.resolve(id);
                    if (resolved?.broken === undefined) {
                        next.add(target);
                    }
                    else {
                        const detail = firstDiagnosticLine(resolved.broken);
                        if (detail !== undefined)
                            reasons.set(target, detail);
                    }
                }
                catch {
                    // an absent preset is not a target
                }
            }
        }
        this.availableTargets = next;
        this.unavailableReasons = reasons;
        this.availabilityAt = nowMs;
    }
    targetAvailable(target, officialBundleAvailable) {
        if (target === "wsl-b" && !officialBundleAvailable)
            return false;
        return this.availableTargets.has(target);
    }
    /**
     * Read the current pre-mount repair seam state. The probe and diagnostics
     * use this instead of reaching into the module singleton.
     *
     * @returns the published seam state and its one-line reason.
     */
    repairSeam() {
        const seam = sessionModeSeam();
        return { state: seam.state, reason: seam.reason };
    }
    async snapshot() {
        const { access, policyAvailable } = this.access();
        const officialBundleAvailable = this.bundleAvailable();
        await this.refreshAvailability();
        const repairSeam = this.repairSeam();
        const registry = this.service("workspaceRegistry");
        const migrationStatus = this.service("workspaceMigration")?.status() ?? {};
        const remoteAccess = this.service("remoteAccess");
        const journalEntries = migrationStatus.journal?.entries ?? {};
        const accessible = (id) => {
            try {
                return remoteAccess?.allows?.({ kind: "workspace", id }) ?? true;
            }
            catch {
                return true;
            }
        };
        const workspaces = [];
        const workspaceModes = new Map();
        const workspaceMigrations = new Map();
        const workspaceBySession = new Map();
        for (const workspace of registry?.list() ?? []) {
            if (!accessible(workspace.id))
                continue;
            const environment = registry?.environments.get(workspace.defaultEnvironmentId);
            const paths = (environment?.resources ?? []).map((resource) => resource.path);
            const decision = classifyWorkspaceMode(paths, access, officialBundleAvailable);
            const entry = journalEntries[workspace.id];
            const state = workspaceMigrationState(decision.mode, entry?.state);
            const migration = { state, ...(entry?.reason === undefined ? {} : { reason: entry.reason }) };
            workspaces.push({
                workspaceId: workspace.id,
                title: workspace.title,
                mode: decision.mode,
                tags: decision.tags,
                migration,
                sessionCount: workspace.sessionIds.length,
            });
            workspaceModes.set(workspace.id, decision.mode);
            workspaceMigrations.set(workspace.id, migration);
            for (const sessionId of workspace.sessionIds)
                workspaceBySession.set(sessionId, workspace.id);
        }
        const signal = new AbortController().signal;
        const controller = this.service("sessionController");
        const query = this.service("sessionQuery");
        const [list, records] = await Promise.all([
            controller?.list({}, signal) ?? Promise.resolve({ items: [] }),
            query?.listSessions(signal) ?? Promise.resolve([]),
        ]);
        const headers = new Map(records.map((record) => [record.header.id, record.header]));
        const conversions = readSessionModeConversions(this.auditPath)?.entries ?? {};
        const defaultId = this.service("agentPresets")?.defaultId;
        const captureErrors = new Map();
        for (const diagnostic of workspaceChangesDiagnosticSnapshots()) {
            if (diagnostic.stage !== "baseline-failed" && diagnostic.stage !== "capture-failed" && diagnostic.stage !== "error")
                continue;
            if (typeof diagnostic.sessionId !== "string" || diagnostic.sessionId.length === 0)
                continue;
            const raw = typeof diagnostic.error === "string" && diagnostic.error.trim().length > 0
                ? diagnostic.error.trim()
                : diagnostic.stage;
            captureErrors.set(diagnostic.sessionId, raw.length > 240 ? `${raw.slice(0, 237)}...` : raw);
        }
        const sessions = list.items.map((item) => {
            const header = headers.get(item.sessionId);
            const cwd = item.cwd ?? header?.cwd;
            const projected = item.projections?.values?.agentPreset;
            const selectable = item.projections?.values?.agentPresetSelectable;
            const blank = item.projections?.values?.sessionListMetadata?.blank ?? item.blank;
            const unrecordedImported = isUnrecordedImportedSession({
                projected,
                headerPreset: header?.agentPreset,
                selectable,
                blank,
            });
            const preset = unrecordedImported
                ? undefined
                : typeof projected === "string"
                    ? projected
                    : projected === null ? defaultId : header?.agentPreset ?? defaultId;
            let decision = unrecordedImported
                ? { type: "unknown", repairNeeded: false }
                : classifySessionMode({ cwd, currentPreset: preset, access });
            // Without the shared access policy neither the host preset id nor the
            // access exceptions are known, so a repair cannot be promised. B
            // placeholder detection is pure, so its type survives; every A/host
            // target is the volatile policy's to decide, so those become unknown.
            if (!policyAvailable && decision.repairNeeded) {
                const accessDependent = decision.type === "legacy-wsl-a"
                    || (decision.type === "invalid" && !isBPlaceholderPath(cwd));
                decision = {
                    type: accessDependent ? "unknown" : decision.type,
                    repairNeeded: false,
                };
            }
            const workspaceId = workspaceBySession.get(item.sessionId);
            const workspaceMode = workspaceId === undefined ? undefined : workspaceModes.get(workspaceId);
            const workspaceMigration = workspaceId === undefined ? undefined : workspaceMigrations.get(workspaceId);
            const audit = conversions[item.sessionId];
            const target = decision.repairTarget;
            const targetId = target === undefined ? undefined : targetPresetId(target, access);
            const targetAvailable = target !== undefined && targetId !== undefined
                && this.targetAvailable(target, officialBundleAvailable);
            let repair;
            if (decision.repairNeeded && target !== undefined) {
                const live = this.service("agents")?.get?.(item.sessionId);
                const liveComposed = live !== undefined
                    ? this.service("agentPresets")?.composedPreset?.(live.ctx)
                    : undefined;
                const liveLocked = live !== undefined
                    && targetId !== undefined
                    && liveComposed !== targetId
                    && selectable === false;
                if (!targetAvailable) {
                    const brokenDetail = this.unavailableReasons.get(target);
                    repair = {
                        needed: true, target, targetAvailable: false, state: "failed",
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                        reason: target === "wsl-b" && !officialBundleAvailable
                            ? "B unavailable: official Execution Host bundle is not enabled"
                            : brokenDetail !== undefined
                                ? `target preset ${String(targetId)} is broken: ${brokenDetail}`
                                : `target preset ${String(targetId)} is unavailable`,
                    };
                }
                else if (!this.config.repairLegacySessions) {
                    repair = {
                        needed: true, target, targetAvailable, state: "pending",
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                    };
                }
                else if (audit?.state === "failed") {
                    repair = {
                        needed: true, target, targetAvailable, state: "failed",
                        from: audit.fromPreset,
                        at: audit.updatedAt,
                        ...(audit.reason === undefined ? {} : { reason: audit.reason }),
                        ...(audit.reloadRequired === true ? { reloadRequired: true } : {}),
                    };
                }
                else if (liveLocked) {
                    repair = {
                        needed: true, target, targetAvailable, state: "failed",
                        reloadRequired: true,
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                        reason: "this session already started a turn under its previous preset and is locked in memory; reopen it or restart DSH to apply the pre-mount repair",
                    };
                }
                else {
                    repair = {
                        needed: true, target, targetAvailable, state: "pending",
                        ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
                    };
                }
            }
            else {
                repair = this.convertedRepairState(preset, audit) ?? { needed: false, targetAvailable: false, state: "none" };
            }
            const changeCaptureError = captureErrors.get(item.sessionId);
            return {
                sessionId: item.sessionId,
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(workspaceMode === undefined ? {} : { workspaceMode }),
                ...(workspaceMigration === undefined ? {} : { workspaceMigration }),
                type: decision.type,
                ...(preset === undefined ? {} : { preset }),
                mismatch: workspaceMode !== undefined && isModeMismatch(decision.type, workspaceMode),
                repair,
                ...(changeCaptureError === undefined ? {} : { changeCaptureError }),
            };
        });
        const revision = createHash("sha256").update(JSON.stringify({
            officialBundleAvailable, autoRepair: this.config.repairLegacySessions, policyAvailable, repairSeam, workspaces, sessions,
        })).digest("hex");
        return {
            version: 1,
            revision,
            generatedAt: this.now().toISOString(),
            officialBundleAvailable,
            autoRepair: this.config.repairLegacySessions,
            policyAvailable,
            repairSeam,
            workspaces,
            sessions,
        };
    }
    defaultPresetId() {
        return this.service("agentPresets")?.defaultId;
    }
    warn(message) {
        try {
            this.ctx.logger?.warn?.(`session-modes: ${message}`);
        }
        catch {
            /* a warning is never worth failing a session over */
        }
    }
    enqueue(sessionId, task) {
        const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
        const run = previous.then(task, task);
        const guard = run.then(() => undefined, () => undefined);
        this.sessionChains.set(sessionId, guard);
        return run.finally(() => {
            if (this.sessionChains.get(sessionId) === guard)
                this.sessionChains.delete(sessionId);
        });
    }
    /**
     * Refresh target availability and install the resolve wrappers. Called once
     * by the row's `apply`; a host without the methods leaves the seam inactive
     * instead of failing the row.
     */
    async prepare() {
        if (this.installed || this.disposed)
            return;
        await this.refreshAvailability();
        if (this.disposed)
            return;
        this.installWrappers();
    }
    installWrappers() {
        const controller = this.service("sessionController");
        const facade = controller?.agents;
        if (facade === undefined
            || typeof facade.resolveAgent !== "function"
            || typeof facade.resolveObservedAgent !== "function"
            || typeof facade.presetForObservation !== "function") {
            publishSessionModeSeam("inactive", "the host's sessionController.agents exposes no resolveAgent/resolveObservedAgent/presetForObservation seam");
            return;
        }
        const self = this;
        const track = (method) => (remaining) => {
            this.seamStackDepths.set(method, remaining);
            this.publishSeamFromStacks();
        };
        const disposers = [
            installFacadeMethodStacked(facade, "presetForObservation", function (next, args) {
                return self.wrapPresetForObservation(this, next, args);
            }, track("presetForObservation")),
            installFacadeMethodStacked(facade, "resolveAgent", function (next, args) {
                return self.wrapResolve(this, next, args, "agent");
            }, track("resolveAgent")),
            installFacadeMethodStacked(facade, "resolveObservedAgent", function (next, args) {
                return self.wrapResolve(this, next, args, "observed");
            }, track("resolveObservedAgent")),
        ];
        if (disposers.some((disposer) => disposer === undefined)) {
            for (const disposer of disposers) {
                try {
                    disposer?.();
                }
                catch {
                    /* ignore */
                }
            }
            publishSessionModeSeam("inactive", "the host's session-controller seam could not be wrapped");
            return;
        }
        this.seamDisposers = disposers;
        if (typeof facade.composeAgent === "function") {
            const composeDisposer = installFacadeMethodStacked(facade, "composeAgent", function (next, args) {
                return self.wrapComposeAgent(this, next, args);
            }, track("composeAgent"));
            if (composeDisposer !== undefined)
                this.seamDisposers.push(composeDisposer);
        }
        this.installed = true;
        publishSessionModeSeam("active", "agents.presetForObservation is wrapped; invalid sessions compose the target before mount", "presetForObservation");
    }
    /**
     * Publish the seam from the shared wrapper stacks, matching auto-preset's
     * remaining-stack pattern: a stale row's disposer may remove only its own
     * entry, and the replacement's entry keeps the seam active.
     */
    publishSeamFromStacks() {
        let remaining = 0;
        for (const depth of this.seamStackDepths.values())
            remaining += depth;
        if (remaining > 0) {
            publishSessionModeSeam("active", "agents.presetForObservation is wrapped; invalid sessions compose the target before mount", "presetForObservation");
        }
        else {
            publishSessionModeSeam("inactive", "the session-modes row was disposed");
        }
    }
    wrapPresetForObservation(ownerThis, next, args) {
        const observation = args[0];
        const values = observation?.projections?.values;
        if (observation === undefined || values === undefined)
            return next.call(ownerThis, ...args);
        if (!this.config.repairLegacySessions)
            return next.call(ownerThis, ...args);
        const { access, policyAvailable } = this.access();
        if (!policyAvailable)
            return next.call(ownerThis, ...args);
        const defaultId = this.defaultPresetId();
        const projected = values.agentPreset;
        const meta = values.sessionListMetadata;
        if (isUnrecordedImportedSession({
            projected,
            headerPreset: observation.header.agentPreset,
            selectable: values.agentPresetSelectable,
            blank: meta?.blank,
        })) {
            return next.call(ownerThis, ...args);
        }
        const current = typeof projected === "string"
            ? projected
            : projected === null ? defaultId : observation.header.agentPreset ?? defaultId;
        const decision = classifySessionMode({ cwd: observation.header.cwd, currentPreset: current, access });
        if (!decision.repairNeeded || decision.repairTarget === undefined)
            return next.call(ownerThis, ...args);
        if (!this.targetAvailable(decision.repairTarget, this.bundleAvailable()))
            return next.call(ownerThis, ...args);
        const target = targetPresetId(decision.repairTarget, access);
        if (target === undefined)
            return next.call(ownerThis, ...args);
        const context = this.repairContext.getStore();
        if (context?.sessionId === observation.header.id && !context.began) {
            beginSessionRepair(observation.header.id);
            context.began = true;
        }
        return target;
    }
    /**
     * Refuse a broken preset before `composeAgent` enters `ctx.agents.create()`
     * or `ctx.agents.resume()`, avoiding a failed mount and upstream rollback
     * disposal. Since DSH 0.4.1-alpha.2 a stored session's `session/disposed`
     * publishes `api-session/added` (`agentAvailable: false`) rather than
     * `api-session/removed`, which is now reserved for absent/deleted records.
     * Always active as a non-mutating safety guard even when `repairLegacySessions` is false.
     */
    async wrapComposeAgent(ownerThis, next, args) {
        const presetId = typeof args[0] === "string" ? args[0] : undefined;
        const presets = this.service("agentPresets");
        if (presets?.resolve !== undefined) {
            const resolved = await presets.resolve(presetId);
            if (resolved?.broken !== undefined) {
                const detail = typeof resolved.broken === "string" && resolved.broken.trim().length > 0
                    ? resolved.broken.trim()
                    : `agent preset "${resolved.id}" is broken`;
                const error = new Error(detail);
                error.code = "agent-preset/invalid";
                throw error;
            }
        }
        return next.call(ownerThis, ...args);
    }
    wrapResolve(ownerThis, next, args, kind) {
        const observation = kind === "observed" ? args[0] : undefined;
        const sessionId = kind === "agent" ? (typeof args[0] === "string" ? args[0] : undefined) : observation?.header.id;
        if (sessionId === undefined || sessionId === "")
            return next.call(ownerThis, ...args);
        if (!this.config.repairLegacySessions)
            return next.call(ownerThis, ...args);
        if (!this.access().policyAvailable)
            return next.call(ownerThis, ...args);
        const context = { sessionId, began: false };
        return this.repairContext.run(context, async () => {
            try {
                await this.refreshAvailability();
                const result = await next.call(ownerThis, ...args);
                if (result?.agent !== undefined) {
                    try {
                        await this.afterResolve(context, result.agent);
                    }
                    catch (error) {
                        this.warn(`could not persist repair for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
                return result;
            }
            finally {
                if (context.began)
                    endSessionRepair(sessionId);
            }
        });
    }
    async afterResolve(context, agent) {
        await this.enqueue(context.sessionId, () => this.maybeRepair(agent));
    }
    async maybeRepair(agent) {
        const session = agent.session;
        const header = session?.header;
        if (session === undefined || header === undefined)
            return;
        const { access, policyAvailable } = this.access();
        if (!policyAvailable || !this.config.repairLegacySessions)
            return;
        const presets = this.service("agentPresets");
        const recordedRaw = presets?.presetForSession?.(session);
        const boundary = this.service("agents")?.turnBoundaryOf?.(session);
        if (recordedRaw === null && header.agentPreset === undefined && (boundary?.lastTurn ?? 0) > 0)
            return;
        const recorded = typeof recordedRaw === "string" ? recordedRaw : header.agentPreset ?? presets?.defaultId;
        if (recorded === undefined)
            return;
        const decision = classifySessionMode({ cwd: header.cwd, currentPreset: recorded, access });
        const mode = decision.repairTarget;
        if (!decision.repairNeeded || mode === undefined)
            return;
        if (!this.targetAvailable(mode, this.bundleAvailable()))
            return;
        const target = targetPresetId(mode, access);
        if (target === undefined)
            return;
        let composed = presets?.composedPreset?.(agent.ctx);
        let recordedBySelect = false;
        if (composed !== target) {
            const agents = this.service("agents");
            const boundary = agents?.turnBoundaryOf?.(session);
            if (boundary === undefined || boundary.openTurnStartSeq !== null)
                return;
            if (typeof presets?.select !== "function")
                return;
            try {
                const selected = await presets.select(agent, target);
                composed = typeof selected === "string" && selected.length > 0 ? selected : target;
                recordedBySelect = true;
            }
            catch (error) {
                const code = error?.code;
                if (code === "agent-preset/locked") {
                    const lockedError = new Error("this session already started a turn under its previous preset and is locked in memory; reopen it or restart DSH to apply the pre-mount repair");
                    this.warn(`select locked for ${header.id}: ${lockedError.message}`);
                    this.recordFailure(header.id, target, recorded, mode, lockedError, true);
                    return;
                }
                this.warn(`select failed for ${header.id}: ${error instanceof Error ? error.message : String(error)}`);
                this.recordFailure(header.id, target, recorded, mode, error);
                return;
            }
        }
        if (composed !== target)
            return;
        if (!recordedBySelect) {
            try {
                session.append?.("agent-preset/selected", { agentPreset: target });
            }
            catch (error) {
                this.warn(`could not append the preset selection for ${header.id}: ${error instanceof Error ? error.message : String(error)}`);
                this.recordFailure(header.id, target, recorded, mode, error);
                return;
            }
        }
        try {
            recordSessionModeConversion(this.auditPath, {
                sessionId: header.id,
                ...(header.agentPreset === undefined ? {} : { fromPreset: header.agentPreset }),
                toPreset: target,
                mode,
                state: "converted",
                updatedAt: this.now().toISOString(),
            });
        }
        catch (error) {
            this.warn(`the conversion succeeded but its audit could not be written: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    recordFailure(sessionId, toPreset, fromPreset, mode, error, reloadRequired = false) {
        try {
            recordSessionModeConversion(this.auditPath, {
                sessionId,
                fromPreset,
                toPreset,
                mode,
                state: "failed",
                reason: error instanceof Error ? error.message : String(error),
                ...(reloadRequired ? { reloadRequired: true } : {}),
                updatedAt: this.now().toISOString(),
            });
        }
        catch {
            /* audit failure is a diagnostic loss, never a session failure */
        }
    }
    /**
     * The final converted provenance for a session whose effective preset now
     * matches its conversion audit; undefined when the audit says otherwise.
     *
     * @param preset - the effective preset after the resolve/repair path.
     * @param audit - the session's conversion audit entry, when one exists.
     * @returns the converted repair state, or undefined.
     */
    convertedRepairState(preset, audit) {
        if (audit?.state !== "converted" || audit.toPreset !== preset)
            return undefined;
        return {
            needed: false,
            target: audit.mode,
            targetAvailable: true,
            state: "converted",
            ...(audit.fromPreset === undefined ? {} : { from: audit.fromPreset }),
            at: audit.updatedAt,
            ...(audit.reason === undefined ? {} : { reason: audit.reason }),
        };
    }
    async repairSession(sessionId) {
        if (!this.config.repairLegacySessions) {
            throw new SessionModeRepairError("AUTO_REPAIR_DISABLED", "automatic session repair is disabled");
        }
        if (!this.access().policyAvailable) {
            throw new SessionModeRepairError("POLICY_UNAVAILABLE", "the access policy service is unavailable");
        }
        if (!this.installed) {
            throw new SessionModeRepairError("SEAM_UNAVAILABLE", "the session-controller repair seam is not installed");
        }
        const facade = this.service("sessionController")?.agents;
        if (facade === undefined || typeof facade.resolveAgent !== "function") {
            throw new SessionModeRepairError("SEAM_UNAVAILABLE", "agents.resolveAgent is unavailable");
        }
        await this.refreshAvailability();
        const result = await facade.resolveAgent(sessionId);
        if (result?.error !== undefined) {
            if (result.error.code === "session/not-found") {
                throw new SessionModeRepairError("SESSION_NOT_FOUND", "session not found");
            }
            throw new SessionModeRepairError("RESOLVE_FAILED", result.error.message ?? "session resolve failed");
        }
        const agent = result?.agent;
        const session = agent?.session;
        const header = session?.header;
        if (agent === undefined || session === undefined || header === undefined) {
            throw new SessionModeRepairError("RESOLVE_FAILED", "the resolved session has no header");
        }
        const presets = this.service("agentPresets");
        const recordedRaw = presets?.presetForSession?.(session);
        const recorded = typeof recordedRaw === "string" ? recordedRaw : header.agentPreset ?? presets?.defaultId;
        if (recorded === undefined) {
            throw new SessionModeRepairError("REPAIR_FAILED", "the session records no preset");
        }
        const { access } = this.access();
        const audit = readSessionModeConversions(this.auditPath)?.entries[sessionId];
        const decision = classifySessionMode({ cwd: header.cwd, currentPreset: recorded, access });
        if (!decision.repairNeeded) {
            const repair = this.convertedRepairState(recorded, audit)
                ?? { needed: false, targetAvailable: false, state: "none" };
            return {
                repaired: true,
                type: decision.type,
                repair,
                ...(repair.reason === undefined ? {} : { reason: repair.reason }),
            };
        }
        const mode = decision.repairTarget;
        if (mode === undefined || !this.targetAvailable(mode, this.bundleAvailable())) {
            throw new SessionModeRepairError("TARGET_UNAVAILABLE", "the target preset is unavailable");
        }
        const boundary = this.service("agents")?.turnBoundaryOf?.(session);
        if (boundary !== undefined && boundary.openTurnStartSeq !== null) {
            throw new SessionModeRepairError("RUNNING", "the session has an active turn");
        }
        throw new SessionModeRepairError("REPAIR_FAILED", "the session could not be repaired");
    }
    dispose() {
        this.disposed = true;
        this.installed = false;
        for (const dispose of this.seamDisposers.splice(0)) {
            try {
                dispose();
            }
            catch {
                /* the row may already be torn down */
            }
        }
    }
}
export class SessionModeRepairError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "SessionModeRepairError";
        this.code = code;
    }
}
export async function apply(ctx, config) {
    // A shared service under out-of-order HMR can mount while the outgoing row
    // still holds the name; the takeover helper defers the provision instead of
    // failing the row on Cordis's duplicate-provide refusal.
    let service;
    let prepared;
    const mount = () => {
        const created = new SessionModesService(ctx, config);
        service = created;
        ctx.provide("sessionModes", created);
        prepared = created.prepare().catch((error) => {
            try {
                ctx.logger?.warn?.(`session-modes: could not prepare the repair seam: ${error instanceof Error ? error.message : String(error)}`);
            }
            catch {
                /* the row may already be gone */
            }
        });
    };
    mountTakeover(ctx, "sessionModes", mount);
    await prepared;
    ctx.effect?.(() => () => {
        service?.dispose();
    }, "wsl-session-modes");
}
