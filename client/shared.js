/**
 * Shared constants, path/UNC helpers, HTTP JSON transports, and service-host
 * accessors consumed across `client/*.js`.
 */

/** Browser globals reached explicitly so checkJs does not depend on DOM libs. */
export const platform = /** @type {ClientPlatform} */ (/** @type {unknown} */ (globalThis));

/** The plugin's status route (checks on GET, repair on POST, clear on DELETE); the row registers this exact path. */
export const STATUS_PATH = "/api/wsl-env/status";
/** The plugin version/upgrade route: GET reads, POST performs the confirmed upgrade. */
export const PLUGIN_UPDATE_PATH = "/api/wsl-env/plugin-update";
/** The policy config route: GET reads/detects caches, POST validates and updates cordis.patch.yml. */
export const POLICY_PATH = "/api/wsl-env/policy";
/** The launch route for opening a distro workspace in VS Code through Remote-WSL. */
export const OPEN_IN_APP_PATH = "/api/wsl-env/open-in-app";
/** Authenticated mapping view: which Windows drives currently point at WSL roots. */
export const WINDOWS_PATHS_PATH = "/api/wsl-env/windows-paths";
/** Workspace migration status: GET reads the mode, POST requests retry or rollback. */
export const MIGRATIONS_PATH = "/api/wsl-env/migrations";
/** Workspace/session mode snapshot route. */
export const SESSION_MODES_PATH = "/api/wsl-env/session-modes";
/** Current-session repair route; body is `{ sessionId }`. */
export const SESSION_MODES_REPAIR_PATH = `${SESSION_MODES_PATH}/repair`;
/** Placeholder workspace creation for a WSL directory: POST with host and remoteCwd. */
export const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";
/** Settings section id and order: standalone page after built-in Settings sections. */
export const PANEL_ID = "wsl-env";
export const PANEL_ORDER = 35;
/** Profile entry id of the row whose volatile field carries the access choice. */
export const AUTO_PRESET_ENTRY = "auto-preset";
export const WINDOWS_FIELD = "windowsWorkspaces";
/** Settings field listing native Windows directories explicitly approved for WSL mode. */
export const WSL_WINDOWS_FIELD = "wslWindowsWorkspaces";
export const UNC_RE = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(?:\\([\s\S]*))?$/i;

/**
 * Turn a WSL UNC directory into the host handle and POSIX cwd the placeholder
 * route accepts.
 * @param {unknown} value - candidate workspace path.
 * @returns {{ host: string, remoteCwd: string } | undefined} the target, or undefined.
 */
export const wslUncToHost = (value) => {
  const match = UNC_RE.exec(String(value));
  if (!match?.[1]) return undefined;
  const rest = (match[2] ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/gu, "");
  if (rest.length === 0) return undefined;
  return { host: `wsl-${match[1]}`, remoteCwd: `/${rest.split("/").filter(Boolean).join("/")}` };
};

/**
 * The row phases in which a request is still in flight: a list read must
 * leave such a row alone (see `loadDistros`).
 * @type {Set<string | undefined>}
 */
export const IN_FLIGHT = new Set(["checking", "fullChecking", "repairing", "installing", "systemFixing", "refreshing"]);

/**
 * Resolve one browser service by its registered name.
 * @template {keyof ClientServiceMap} Name
 * @param {ClientServiceHost} ctx - client root context.
 * @param {Name} name - the service's registered name.
 * @returns {ClientServiceMap[Name] | undefined} the service, or undefined when the host provides none.
 */
export const service = (ctx, name) => {
  try {
    return /** @type {ClientServiceMap[Name] | undefined} */ (ctx.get(name));
  } catch (error) {
    return undefined;
  }
};

/**
 * One error's message, whatever value was thrown.
 * @param {unknown} error - the thrown value.
 * @returns {string} its message, or the value stringified.
 */
export const messageOf = (error) => (error && typeof (/** @type {ClientServiceError} */ (error)).message === "string"
  ? /** @type {{ message: string }} */ (error).message
  : String(error));

/** @type {(value: unknown) => value is string} */
export const isWslUnc = (value) => typeof value === "string" && UNC_RE.test(value);

/**
 * @param {string} value - a workspace path.
 * @returns {string} the comparable form: separators unified, trailing ones dropped, lowercased.
 */
export const normalize = (value) => value.trim().replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();

/**
 * @param {unknown} a - one path.
 * @param {unknown} b - the other path.
 * @returns {boolean} whether both are strings naming the same path.
 */
export const samePath = (a, b) => typeof a === "string" && typeof b === "string" && normalize(a) === normalize(b);

/**
 * Fetch one exact route and decode its JSON answer.
 * @template Reply
 * @param {string} path - the route's absolute path.
 * @param {string} query - the query string, including `?`, or empty.
 * @param {string} [method] - `GET` to read, `POST` to act, `DELETE` to clear.
 * @param {ClientTranslate} [t] - localizes the transport fallback when the body carries no error.
 * @param {unknown} [payload] - optional JSON body sent on write methods.
 * @returns {Promise<Reply>} the decoded body.
 * @throws with the route's own error message. The status routes answer a
 *   string `error`; the plugin route answers a structured one, which this
 *   transport has never rendered as anything but its string form.
 */
export const jsonRequest = async (path, query, method = "GET", t, payload) => {
  const init = method === "GET"
    ? { method }
    : payload === undefined
      ? { method, headers: { "content-type": "application/json" } }
      : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(payload) };
  const answer = await fetch(path + (query ?? ""), init);
  const body = /** @type {Reply} */ (await answer.json().catch(() => ({})));
  const fallback = t === undefined ? `HTTP ${answer.status}` : t("notice.httpError", { status: answer.status });
  if (!answer.ok) throw new Error(/** @type {{ error?: string }} */ (body).error ?? fallback);
  return body;
};

/**
 * The doctor route: list/quick/full read-only checks on GET, the explicit
 * plugin-owned repair on POST, and clearing stored results on DELETE.
 * @param {string} query - the query string, including `?`, or empty.
 * @param {string} [method] - `GET` for a check, `POST` for repair,
 *   `DELETE` to clear one distro's result (named by `distro`) or all.
 * @param {ClientTranslate} [t] - localizes the transport fallback.
 * @returns {Promise<ClientStatusReply>} the decoded body.
 */
export const statusRequest = (query, method = "GET", t) => jsonRequest(STATUS_PATH, query, method, t);

/**
 * The plugin version route: read on GET, confirmed one-click upgrade on POST.
 * @param {string} query - the query string, including `?`, or empty.
 * @param {string} [method] - `GET` for a check, `POST` for the upgrade.
 * @param {ClientTranslate} [t] - localizes the transport fallback.
 * @returns {Promise<ClientPluginReply>} the decoded body.
 */
export const pluginRequest = (query, method = "GET", t) => jsonRequest(PLUGIN_UPDATE_PATH, query, method, t);

/**
 * The policy configuration route: GET reads policy or detects distro caches; POST saves or resets.
 * @param {string} query - query string, including `?`, or empty.
 * @param {string} [method] - `GET` or `POST`.
 * @param {ClientTranslate} [t] - localizes transport errors.
 * @param {unknown} [body] - JSON payload for POST requests.
 * @returns {Promise<ClientPolicyReply>} decoded reply.
 */
export const policyRequest = (query, method = "GET", t, body) => jsonRequest(POLICY_PATH, query, method, t, body);

/**
 * The workspace migration route: GET reads the status; POST retries or rolls
 * back one entry.
 * @param {string} suffix - the action suffix (`/retry`, `/rollback`), or empty.
 * @param {string} [method] - `GET` to read, `POST` to act.
 * @param {ClientTranslate} [t] - localizes the transport fallback.
 * @param {unknown} [body] - optional JSON body sent on write methods.
 * @returns {Promise<import("../lib/workspace-migration.js").WorkspaceMigrationStatus & { ok?: boolean, error?: string }>} the decoded body.
 */
export const migrationRequest = (suffix, method, t, body) => jsonRequest(`${MIGRATIONS_PATH}${suffix}`, "", method, t, body);

// ── Access-mode records ────────────────────────────────────────────────
// The choice lives in the auto-preset row so the host can honor it without
// a plugin-specific client Remote (the Client Remote assembly fixes its
// namespaces at build time). Settings reads/writes go through the shipped
// namespace.

/**
 * Find the auto-preset settings view and its Windows-access paths.
 * @param {ClientSettingsReply} describe - the `settings.describe` answer.
 * @returns {{ entry: ClientSettingsNamespace, paths: string[], wslWindows: string[], preset: string } | undefined} the namespace view and the directory lists it currently carries.
 */
export const accessViewOf = (describe) => {
  if (!describe || describe.ok !== true) return undefined;
  const value = describe.value;
  if (!value || value.writable !== true || !Array.isArray(value.namespaces)) return undefined;
  // The composed entry id is the patch row id (`auto-preset`); a profile that
  // nests the bundle under an include may qualify it, so accept that shape too.
  const entry = value.namespaces.find((row) => row
    && (row.ns === AUTO_PRESET_ENTRY || row.ns.endsWith("/" + AUTO_PRESET_ENTRY)));
  if (entry === undefined) return undefined;
  const configured = /** @type {unknown[]} */ (entry.value && Array.isArray(entry.value[WINDOWS_FIELD]) ? entry.value[WINDOWS_FIELD] : []);
  const approved = /** @type {unknown[]} */ (entry.value && Array.isArray(entry.value[WSL_WINDOWS_FIELD]) ? entry.value[WSL_WINDOWS_FIELD] : []);
  // The row's `preset` field is the preset auto-preset adopts for distro
  // workspaces; the reminder compares the session's projection against it.
  const preset = entry.value && typeof entry.value.preset === "string" ? entry.value.preset : "";
  return {
    entry,
    paths: /** @type {string[]} */ (configured.filter((path) => typeof path === "string")),
    wslWindows: /** @type {string[]} */ (approved.filter((path) => typeof path === "string")),
    preset,
  };
};

/** The preset auto-preset adopts when the row does not name one. */
export const PRESET_FALLBACK = "wsl";

/** The experimental preset whose tools run through an official execution host. */
export const WSL_EXEC_HOST_PRESET = "wsl-exec-host";

/**
 * Whether a Session's `workingDirectoryHost` projection names a WSL execution
 * host. A `wsl-exec-host` preset alone does not run tools in the distro: the
 * Session must also have selected a WSL host (its handle starts with `wsl-`)
 * and an absolute directory there.
 * @param {unknown} binding - the projected execution-host binding, if any.
 * @returns {boolean} true when the binding is a WSL execution host.
 */
export const isWslExecHostBinding = (binding) => {
  if (binding === null || typeof binding !== "object") return false;
  const { id, cwd } = /** @type {{ id?: unknown, cwd?: unknown }} */ (binding);
  return typeof id === "string" && id.toLowerCase().startsWith("wsl-") && typeof cwd === "string" && cwd.startsWith("/");
};

/**
 * Whether a workspace is one of the recorded Windows-access directories or
 * below one (whole-segment, case-insensitive, like the host's comparison).
 * @param {string} cwd - the session workspace.
 * @param {readonly string[]} paths - the configured directories.
 * @returns {boolean} true when the workspace opted out of the distro environment.
 */
export const isWindowsAccessPath = (cwd, paths) => {
  const target = normalize(cwd);
  return paths.some((entry) => {
    if (typeof entry !== "string" || entry.trim() === "") return false;
    const base = normalize(entry);
    return target === base || target.startsWith(base + "\\");
  });
};

/**
 * The distro a UNC workspace names.
 * @param {unknown} cwd - the session workspace.
 * @returns {string | undefined} the distro name, or undefined for a non-UNC path.
 */
export const distroOf = (cwd) => {
  const match = typeof cwd === "string" ? UNC_RE.exec(cwd) : null;
  return match === null ? undefined : match[1];
};

/** Built-in presets that do not bind a workspace execution environment. */
export const NON_WORKSPACE_PRESETS = new Set(["chat", "minimal"]);

/**
 * Whether a preset id is a non-workspace mode (`chat`, `minimal`).
 * @param {unknown} preset - candidate preset id.
 * @returns {boolean} true for non-workspace modes.
 */
export const isNonWorkspacePreset = (preset) => typeof preset === "string" && NON_WORKSPACE_PRESETS.has(preset);

/**
 * The reminder state for one session, or null when its environment is right.
 * A missing projection and a matching preset both mean "nothing to say": the
 * banner never guesses an environment.
 * @param {{ cwd?: string, preset?: unknown, target: string, paths?: string[], subagent?: boolean, execHost?: unknown }} input - the session workspace, its projected preset, the configured target preset, the Windows-access list, subagent membership, and the projected `workingDirectoryHost` binding.
 * @returns {{ target: string, windowsAccess: boolean, execHostPreset: boolean } | null} the reminder state for a distro workspace on a non-WSL preset, or null when the environment is WSL or unknown.
 */
export const hostModeOf = ({ cwd, preset, target, paths, subagent, execHost }) => {
  if (subagent === true || !isWslUnc(cwd)) return null;
  if (typeof preset !== "string" || preset === "" || preset === target || isNonWorkspacePreset(preset)) return null;
  // A `wsl-exec-host` Session can legitimately run in the distro when it has
  // selected a WSL execution host. Without that binding the same preset runs
  // its bound tools locally, so the host-mode reminder stays truthful.
  if (isWslExecHostBinding(execHost)) return null;
  return {
    target,
    windowsAccess: isWindowsAccessPath(cwd, paths ?? []),
    execHostPreset: preset === WSL_EXEC_HOST_PRESET,
  };
};

/**
 * Format a check timestamp with a relative hint.
 * @param {number} at - epoch milliseconds.
 * @param {ClientTranslate} t - the active translate function.
 * @returns {string} the display label.
 */
export const checkedLabel = (at, t) => {
  const date = new Date(at);
  const now = Date.now();
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  const relative = minutes < 1
    ? t("time.now")
    : minutes < 60
      ? t("time.minutes", { n: minutes })
      : minutes < 1440
        ? t("time.hours", { n: Math.floor(minutes / 60) })
        : t("time.days", { n: Math.floor(minutes / 1440) });
  const stamp = `${date.toLocaleDateString()} ${date.toLocaleTimeString()}`;
  return t("time.stamp", { stamp, relative });
};

const COMMAND_HEAD_RE = /^(?:wsl\.exe|npx|pnpm|git|systemctl|loginctl|bwrap|apt-get|dnf|pacman|zypper|apk)\b/;
const QUOTED_COMMAND_RE = /"((?:wsl\.exe|npx|pnpm|git|systemctl|loginctl|apt-get|dnf|pacman|zypper|apk)\s+[^"]+)"/;
const WINDOWS_GIT_RE = /\bon Windows:\s*(git\s+[^\n,]+)/;

/**
 * Extract one self-contained shell command from a doctor remedy line so the
 * web panel can offer a clean one-click copy action without prose suffixes.
 * @param {unknown} remedy - raw remedy text from doctor or cached report.
 * @returns {string} runnable command, or empty string when only prose exists.
 */
export const extractCopyableCommand = (remedy) => {
  if (typeof remedy !== "string") return "";
  const trimmed = remedy.trim();
  if (trimmed === "") return "";
  if (COMMAND_HEAD_RE.test(trimmed)) {
    let inQuotes = false;
    for (let index = 0; index < trimmed.length; index += 1) {
      const ch = trimmed[index];
      if (ch === '"' && trimmed[index - 1] !== "\\") {
        inQuotes = !inQuotes;
        continue;
      }
      if (inQuotes) continue;
      const tail = trimmed.slice(index);
      if (
        tail.startsWith(", or ")
        || tail.startsWith(", run ")
        || tail.startsWith(", then ")
        || tail.startsWith(" (this needs")
        || tail.startsWith(" (the ")
        || tail.startsWith(" — ")
      ) {
        return trimmed.slice(0, index).trim();
      }
    }
    return trimmed;
  }
  const winGit = WINDOWS_GIT_RE.exec(trimmed);
  if (winGit !== null && typeof winGit[1] === "string") return winGit[1].trim();
  const quoted = QUOTED_COMMAND_RE.exec(trimmed);
  if (quoted !== null && typeof quoted[1] === "string") return quoted[1].trim();
  return "";
};

/**
 * Copy text to the system clipboard when available in the host WebView.
 * Never throws when clipboard APIs are absent (for example in unit sandboxes).
 * @param {string} text - command or snippet to copy.
 * @returns {Promise<boolean>} true when a clipboard API reported success.
 */
export const copyText = async (text) => {
  if (typeof text !== "string" || text === "") return false;
  try {
    const write = platform.navigator?.clipboard?.writeText;
    if (typeof write === "function") {
      await write.call(platform.navigator?.clipboard, text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  try {
    const doc = platform.document;
    if (typeof doc?.createElement === "function" && doc.body?.appendChild && doc.body?.removeChild && typeof doc.execCommand === "function") {
      const el = doc.createElement("textarea");
      el.value = text;
      el.setAttribute?.("readonly", "true");
      el.style.position = "fixed";
      el.style.opacity = "0";
      doc.body.appendChild(el);
      el.select?.();
      const ok = doc.execCommand("copy");
      doc.body.removeChild(el);
      return ok === true;
    }
  } catch {
    return false;
  }
  return false;
};
