/**
 * The sidebar panel's policy configuration route (`GET`/`POST /api/wsl-env/policy`).
 *
 * Reads and updates the active profile's `cordis.patch.yml` so users can
 * toggle security postures (`socketIsolation`, `interopVisibility`,
 * `maskWindowsDrive`, `networkIsolation`), curated/custom `writableRoots`,
 * and curated/custom `denyReads` from the Web UI without manual YAML editing.
 *
 * Also supports `GET /api/wsl-env/policy?distro=<name>&detect=1` to probe
 * existing toolchain cache directories inside one installed distro.
 *
 * This is a TypeScript source built to `lib/policy-route.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/policy-route
 */
import z from "@deepseek-ai/schemastery";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installMessagesLocale, t } from "./messages.js";
import { DENY_READS_PRESETS, PolicyPatchFormatError, PolicyTaggedKeyError, PolicyValidationError, SECURITY_POSTURES, TOOLCHAIN_CACHE_PRESETS, detectDistroToolchainCaches, ensureDistroWritableRoots, inspectPolicyFromPatch, mergePolicyIntoPatch, readPatchFileSafe, readPatchFileSafeAsync, removePolicyFromPatch, validatePolicyInput, writePatchFileAtomicAsync, } from "./policy-config.js";
import { listDistros } from "./wsl.js";
export const name = "wsl-policy";
/** Exact Fetch route registered for policy inspection, cache probing, and updates. */
export const POLICY_PATH = "/api/wsl-env/policy";
const MAX_POST_BODY_BYTES = 64 * 1024;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SHIPPED_PATCH_PATH = join(ROOT, "cordis.patch.yml");
export const Config = z.object({
    /** `wsl.exe` executable path used when listing distros or detecting caches. */
    wslPath: z.string().default("wsl.exe"),
});
function json(body, status = 200) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json; charset=utf-8" },
    });
}
/** SHA-256 of the raw patch text, used as the optimistic-lock revision. */
function revisionOfPatchText(text) {
    return createHash("sha256").update(text, "utf8").digest("hex");
}
function defaultProfilePatchPath(ctx) {
    const profileContext = ctx.get?.("profileContext");
    if (typeof profileContext?.patchPath === "string" && profileContext.patchPath.trim().length > 0) {
        return profileContext.patchPath;
    }
    const configuredHome = (process.env.DSH_HOME ?? "").trim();
    const baseHome = configuredHome.length > 0 ? configuredHome : join(homedir(), ".dsh");
    return join(baseHome, "profiles", "default", "cordis.patch.yml");
}
function shippedPatchSource(override) {
    return override ?? readFileSync(SHIPPED_PATCH_PATH, "utf8");
}
/**
 * Create the `/api/wsl-env/policy` request handler.
 */
export function createPolicyHandler(options) {
    // Every write runs through this promise chain, so a read → hash-compare →
    // write → rename critical section never overlaps another save/reset.
    let writeTail = Promise.resolve();
    const serialize = (task) => {
        const result = writeTail.then(task, task);
        writeTail = result.then(() => undefined, () => undefined);
        return result;
    };
    const inspectCurrent = () => {
        const shipped = shippedPatchSource(options.shippedPatchText);
        const existing = readPatchFileSafe(options.patchPath);
        const inspection = inspectPolicyFromPatch(shipped, existing);
        return {
            policy: inspection.policy,
            posture: inspection.posture,
            presets: {
                caches: TOOLCHAIN_CACHE_PRESETS,
                denyReads: DENY_READS_PRESETS,
                postures: SECURITY_POSTURES,
            },
            patchPath: options.patchPath,
            writable: inspection.editable,
            hasOverrides: inspection.hasOverrides,
            drifts: inspection.drifts,
            nestedRowIds: inspection.nestedRowIds,
            ...(inspection.readonlyReason !== undefined ? { readonlyReason: inspection.readonlyReason } : {}),
            revision: revisionOfPatchText(existing),
        };
    };
    return async (request) => {
        if (request.method !== "GET" && request.method !== "POST") {
            return json({ error: t("policyMethodNotAllowed", {}) }, 405);
        }
        const url = new URL(request.url);
        if (request.method === "GET") {
            const detect = url.searchParams.get("detect") === "1";
            const requestedDistro = url.searchParams.get("distro");
            if (detect) {
                if (requestedDistro === null || requestedDistro.trim().length === 0) {
                    return json({ error: t("statusUnknownDistro", { distro: "" }) }, 400);
                }
                let installed;
                try {
                    installed = await options.distros();
                }
                catch (error) {
                    return json({ error: t("statusDistroListFailed", { detail: error?.message ?? String(error) }) }, 502);
                }
                if (!installed.includes(requestedDistro)) {
                    return json({ error: t("statusUnknownDistro", { distro: requestedDistro }) }, 400);
                }
                try {
                    const detected = await options.detectCaches(requestedDistro);
                    return json({ distro: requestedDistro, ...detected });
                }
                catch (error) {
                    return json({
                        error: t("policyDetectFailed", {
                            distro: requestedDistro,
                            detail: error?.message ?? String(error),
                        }),
                    }, 502);
                }
            }
            return json(inspectCurrent());
        }
        const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (contentType !== "application/json") {
            return json({ error: t("openInAppJsonContentType", {}) }, 415);
        }
        const rawText = await request.text();
        if (Buffer.byteLength(rawText, "utf8") > MAX_POST_BODY_BYTES) {
            return json({ error: t("policyPayloadTooLarge", {}) }, 413);
        }
        let payload;
        try {
            payload = JSON.parse(rawText);
        }
        catch {
            return json({ error: t("policyInvalidJson", {}) }, 400);
        }
        if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
            return json({ error: t("policyInvalidJson", {}) }, 400);
        }
        const record = payload;
        if (record.action === "mkdir") {
            const requestedDistro = typeof record.distro === "string" ? record.distro.trim() : "";
            if (requestedDistro.length === 0) {
                return json({ error: t("statusUnknownDistro", { distro: "" }) }, 400);
            }
            let installed;
            try {
                installed = await options.distros();
            }
            catch (error) {
                return json({ error: t("statusDistroListFailed", { detail: error?.message ?? String(error) }) }, 502);
            }
            if (!installed.includes(requestedDistro)) {
                return json({ error: t("statusUnknownDistro", { distro: requestedDistro }) }, 400);
            }
            let validatedPaths;
            try {
                validatedPaths = validatePolicyInput({ writableRoots: record.paths }).writableRoots;
                if (validatedPaths.length === 0) {
                    throw new PolicyValidationError("writableRoots requires at least one path to create");
                }
            }
            catch (error) {
                return json({ error: error instanceof Error ? error.message : String(error) }, 400);
            }
            try {
                const ensure = options.ensureWritableRoots
                    ?? ((targetDistro, paths) => ensureDistroWritableRoots(targetDistro, paths));
                const outcome = await ensure(requestedDistro, validatedPaths);
                return json({
                    ok: true,
                    distro: requestedDistro,
                    ...outcome,
                });
            }
            catch (error) {
                if (error instanceof PolicyValidationError) {
                    return json({ error: error.message }, 400);
                }
                return json({
                    error: t("policyMkdirFailed", {
                        distro: requestedDistro,
                        detail: error instanceof Error ? error.message : String(error),
                    }),
                }, 502);
            }
        }
        const expectedRevision = typeof record.expectedRevision === "string" ? record.expectedRevision.trim() : "";
        if (expectedRevision.length === 0) {
            return json({ error: t("policyRevisionRequired", {}), code: "POLICY_REVISION_REQUIRED" }, 400);
        }
        return serialize(async () => {
            try {
                const shipped = shippedPatchSource(options.shippedPatchText);
                const existing = await readPatchFileSafeAsync(options.patchPath);
                const currentRevision = revisionOfPatchText(existing);
                if (expectedRevision !== currentRevision) {
                    return json({
                        error: t("policyConflict", {}),
                        code: "POLICY_CONFLICT",
                        revision: currentRevision,
                    }, 409);
                }
                const updatedText = record.action === "reset"
                    ? removePolicyFromPatch(shipped, existing)
                    : mergePolicyIntoPatch(shipped, existing, record);
                await writePatchFileAtomicAsync(options.patchPath, updatedText);
                const after = inspectPolicyFromPatch(shipped, updatedText);
                return json({
                    ok: true,
                    restartHint: true,
                    policy: after.policy,
                    posture: after.posture,
                    patchPath: options.patchPath,
                    hasOverrides: after.hasOverrides,
                    drifts: after.drifts,
                    nestedRowIds: after.nestedRowIds,
                    revision: revisionOfPatchText(updatedText),
                });
            }
            catch (error) {
                if (error instanceof PolicyValidationError) {
                    return json({ error: error.message }, 400);
                }
                if (error instanceof PolicyPatchFormatError || error instanceof PolicyTaggedKeyError) {
                    return json({ error: error.message }, 409);
                }
                return json({
                    error: t("policyWriteFailed", { detail: error instanceof Error ? error.message : String(error) }),
                }, 500);
            }
        });
    };
}
/**
 * Mount the `wsl-policy` row on `ctx.connection.fetch`.
 */
export function apply(ctx, config = {}) {
    if (typeof ctx.inject !== "function")
        return;
    installMessagesLocale(ctx);
    const wslPath = config.wslPath ?? "wsl.exe";
    ctx.inject(["connection"], (scope) => {
        const connection = scope.connection ?? scope.get?.("connection");
        if (connection === undefined || typeof connection.fetch?.register !== "function")
            return;
        const handler = createPolicyHandler({
            patchPath: defaultProfilePatchPath(ctx),
            distros: () => listDistros({ wslPath }),
            detectCaches: (distro) => detectDistroToolchainCaches(distro, { wslPath }),
            ensureWritableRoots: (distro, paths) => ensureDistroWritableRoots(distro, paths, { wslPath }),
        });
        const dispose = connection.fetch.register({
            path: POLICY_PATH,
            methods: ["GET", "POST"],
            requestBody: "buffered",
            fetch: handler,
        });
        scope.effect?.(() => () => { void dispose(); }, `wsl-policy: ${POLICY_PATH}`);
    });
}
