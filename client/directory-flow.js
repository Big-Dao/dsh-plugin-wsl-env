/**
 * Workspace directory-flow wiring for DeepSeek Harness >= 0.2.3-alpha.4.
 *
 * Since 0.2.3-alpha.4 (`2026-12-03-directory-picker-surfaces-and-boot-advertisement`),
 * `@deepseek-ai/dsh-client-ui-directory-picker-browse` only registers the
 * `directory.browser.web` Component Factory, while `@deepseek-ai/dsh-host-directory-picker-auto`
 * registers `directory.browser` and occupies the three original `directoryFlow`
 * slots; DSH 0.4 adds the fourth hole the Edit workspace dialog's Add folder
 * opens.
 * Because `cordis.patch.yml` disables `directory-picker` so `WslDirectoryPicker`
 * serves `ctx.directoryPicker`, this module supplies the unified Factory and the
 * `directoryFlow` occupants at `priority: 100` (yielding to `priority: 0` on
 * 0.2.3-alpha.3 and filling the otherwise empty holes on 0.2.3-alpha.4+).
 */

export const DIRECTORY_FLOW_SLOTS = [
  "conversation.hero.workspace.directoryFlow",
  "sidebar.workspaces.directoryFlow",
  "workspace.picker.directoryFlow",
  "workspace.dialogs.directoryFlow",
];

export const DIRECTORY_FLOW_PRIORITY = 100;

/**
 * Extract the owner conversation props passed through a directory-flow hole.
 * @param {ClientDirectoryFlowProps} props - directory-flow or factory props.
 * @returns {ClientDirectoryFlowOwnerProps} the forwarded owner conversation props.
 */
function forwardOwner(props) {
  return {
    open: props.open,
    busy: props.busy,
    onPicked: props.onPicked,
    onCancel: props.onCancel,
    onError: props.onError,
  };
}

/**
 * Unified `directory.browser` Factory component routing to `directory.browser.web`.
 * @param {ClientDirectoryFlowProps} props - factory props from `renderFactorySlot`.
 * @returns {unknown} rendered `directory.browser.web` occurrence, or null if absent.
 */
function DirectoryFlow(props) {
  return props.renderFactorySlot("directory.browser.web", forwardOwner(props), { fallback: null });
}

/**
 * Occupant registered into each workspace `directoryFlow` slot.
 * @param {ClientDirectoryFlowProps} props - slot props from `ui-workspace`.
 * @returns {unknown} rendered `directory.browser` occurrence, or null if absent.
 */
function DirectoryFlowOutlet(props) {
  return props.renderFactorySlot("directory.browser", forwardOwner(props), { fallback: null });
}

/**
 * Register the unified `directory.browser` Factory and occupy every workspace
 * `directoryFlow` slot when the host runtime supports Component Factories.
 * @param {ClientContext} ctx - client root context.
 */
export function registerDirectoryFlow(ctx) {
  if (typeof ctx.slots.registerFactory !== "function") return () => {};
  let disposeFactory = () => {};
  try {
    const disposed = ctx.slots.registerFactory({ name: "directory.browser", scope: "root" }, DirectoryFlow);
    // The registry hands back the factory's disposer: without it a hot
    // reload left the old closure registered under the same name.
    if (typeof disposed === "function") disposeFactory = /** @type {() => void} */ (disposed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/already has a definition/.test(message)) throw error;
  }
  const disposers = /** @type {Array<() => void>} */ ([disposeFactory]);
  for (const name of DIRECTORY_FLOW_SLOTS) {
    const injected = ctx.slots.inject(name, function* () {
      yield ctx.slots.register({ name, priority: DIRECTORY_FLOW_PRIORITY }, DirectoryFlowOutlet);
    });
    if (typeof injected === "function") disposers.push(injected);
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose();
      } catch {
        // A slot the host already tore down: nothing left to undo.
      }
    }
  };
}

/**
 * Inspect whether the frontend workspace directory-picker wiring is active on runtimes
 * that expose `ctx.slots.snapshot()`, surfacing silent slot/Factory drops visibly.
 * @param {ClientContext} ctx - client root context.
 * @returns {{ ok: boolean, checked: boolean, missing: string[] }} health summary.
 */
export function inspectDirectoryFlowHealth(ctx) {
  if (typeof ctx.slots.snapshot !== "function") {
    return { ok: true, checked: false, missing: [] };
  }
  /** @type {string[]} */
  const missing = [];
  const sidebarSlot = ctx.slots.snapshot("sidebar.workspaces.directoryFlow")[0];
  const activeOccupant = sidebarSlot?.occupants?.find((entry) => entry.active === true);
  if (sidebarSlot !== undefined && activeOccupant === undefined) {
    missing.push("sidebar.workspaces.directoryFlow");
  }
  const shadowedByHigherPriority =
    activeOccupant !== undefined
    && typeof activeOccupant.priority === "number"
    && activeOccupant.priority < DIRECTORY_FLOW_PRIORITY
    && sidebarSlot?.occupants?.some((entry) => entry.priority === DIRECTORY_FLOW_PRIORITY && entry.active !== true) === true;
  if (
    !shadowedByHigherPriority
    && typeof ctx.slots.registerFactory === "function"
    && ctx.slots.snapshot("factory:directory.browser").length > 0
    && ctx.slots.snapshot("factory:directory.browser.web").length === 0
  ) {
    missing.push("factory:directory.browser.web");
  }
  return { ok: missing.length === 0, checked: true, missing };
}
