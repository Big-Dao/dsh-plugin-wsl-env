/**
 * Ambient TypeScript/checkJs declarations for the modular web client under
 * `client/`. Kept without top-level `import`/`export` statements so every
 * `client/*.js` file shares these types directly under `tsconfig.json`.
 */

type ClientStorage = {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
};

type ClientKeyEvent = {
  key?: string;
  shiftKey?: boolean;
  preventDefault?: () => void;
};

type ClientMouseEvent = {
  target?: unknown;
  currentTarget?: unknown;
};

type ClientElement = {
  focus?: () => void;
  querySelector?: (selector: string) => ClientElement | null;
  querySelectorAll?: (selector: string) => ArrayLike<ClientElement>;
};

type ClientModuleLoader = {
  load: (module: { id: string; factory: (require: (name: string) => unknown) => unknown }) => void;
};

interface ClientWindow {
  __ModuleLoader__: ClientModuleLoader;
  sessionStorage: ClientStorage;
}

interface ClientDocument {
  activeElement?: ClientElement | null;
  addEventListener: (type: string, listener: (event: ClientKeyEvent) => void) => void;
  removeEventListener: (type: string, listener: (event: ClientKeyEvent) => void) => void;
  createElement?: (tag: string) => { value: string; setAttribute?: (key: string, val: string) => void; style: Record<string, string>; select?: () => void };
  body?: { appendChild?: (el: unknown) => void; removeChild?: (el: unknown) => void };
  execCommand?: (commandId: string) => boolean;
}

interface ClientPlatform {
  window: ClientWindow;
  document: ClientDocument;
  navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } };
  fetch?: typeof fetch;
}

/**
 * The slice of React's API the panel uses. The harness hands the real React
 * through the loader's `require`; no typings ship for it, so this is the
 * contract the client is written against.
 */
interface ReactApi {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown;
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void;
  useRef: <T>(initial: T) => { current: T };
}

type DistroStatusView = import("../lib/status.js").DistroStatusView;
type StatusCheck = import("../lib/status.js").StatusCheck;
type StatusRepair = import("../lib/status.js").StatusRepair;
type StatusWarning = import("../lib/status.js").StatusWarning;
type PluginVersionView = import("../lib/plugin-update.js").PluginVersionView;
type PluginUpdateReply = import("../lib/plugin-update.js").PluginUpdateReply;
type ChangeApplication = import("../lib/plugin-update.js").ChangeApplication;
type ListedVersion = import("../lib/update-check.js").ListedVersion;
type WslPolicyState = import("../lib/policy-config.js").WslPolicyState;
type AllowedDeviceName = import("../lib/policy-config.js").AllowedDeviceName;
type SessionSandboxMode = import("../lib/policy-config.js").SessionSandboxMode;
type AgentBackendMode = import("../lib/policy-config.js").AgentBackendMode;
type ExecHostSandboxMode = import("../lib/policy-config.js").ExecHostSandboxMode;
type PolicyPosture = import("../lib/policy-config.js").PolicyPosture;
type PolicyViewReply = import("../lib/policy-route.js").PolicyViewReply;
type PolicySaveReply = import("../lib/policy-route.js").PolicySaveReply;

interface ClientPolicyDetectReply {
  distro?: string;
  detectedPresets?: string[];
  detectedPaths?: string[];
  error?: string;
}

interface ClientPolicyMkdirReply {
  created?: string[];
  existing?: string[];
  rejected?: Array<{ path: string; reason: string }>;
}

type ClientPolicyReply = PolicyViewReply & PolicySaveReply & ClientPolicyDetectReply & ClientPolicyMkdirReply & { error?: string };

interface ClientStatusBase {
  distro?: string;
  verdict?: DistroStatusView["verdict"];
  full?: boolean;
  repaired?: boolean;
  repairs?: StatusRepair[];
  repairable?: string[];
  installable?: boolean;
  systemRepairable?: string[];
  checkedAt?: number;
  failures?: DistroStatusView["failures"];
  warnings?: StatusWarning[];
  sections?: DistroStatusView["sections"];
  checks?: StatusCheck[];
  notRun?: number;
  blockers?: string[];
  source?: DistroStatusView["source"];
  cached?: DistroStatusView[] | boolean;
  error?: string;
}

interface ClientStatusReply extends ClientStatusBase {
  ok?: boolean;
  distros?: string[];
  internalDistros?: string[];
  running?: string[];
  remoteWorkspaces?: { hosts?: unknown[]; runtime?: unknown[]; electronSource?: string; fileBridge?: boolean; toolBridge?: boolean; workspaceChanges?: unknown[] };
  cleared?: number;
  counts?: DistroStatusView["counts"];
}

interface ClientCheckRow extends ClientStatusBase {
  phase?: string;
  counts?: Partial<DistroStatusView["counts"]>;
}

type ClientCheckTable = Record<string, ClientCheckRow | undefined>;
type ClientFinding = { id: string; detail?: string; remedy?: string };
type ClientNotice = { kind: "ok" | "info" | "warn" | "error"; text: string };
type ClientAccess = { target: string; paths: string[] };
type ClientAccessRead = { ok: true; paths: string[]; wslWindows: string[]; preset: string } | { ok: false; message?: string };

interface ClientPluginBase {
  installed?: string;
  running?: string;
  status?: PluginVersionView["status"];
  checkedAt?: number;
  cached?: boolean;
  updateSupported?: boolean;
  canUpdate?: boolean;
  registry?: string | null;
  problem?: string;
  reason?: string;
}

interface ClientPluginReply extends ClientPluginBase {
  latest?: ListedVersion;
  updated?: boolean;
  application?: ChangeApplication;
  from?: string;
  to?: string;
  step?: PluginUpdateReply["step"];
  restartReason?: string;
  restored?: boolean;
  error?: { code?: string; diagnostic?: string };
  pendingBuilds?: readonly string[];
  restoreError?: { code?: string; diagnostic?: string };
}

interface ClientPluginState extends ClientPluginBase {
  phase?: string;
  latest?: ListedVersion | null;
  error?: string | { code?: string; diagnostic?: string };
  upgrade?: ClientPluginReply;
}

type ClientServiceHost = { get: (name: string) => unknown };
type ClientServiceError = { message?: string; code?: string; details?: Record<string, unknown> };

interface ClientSettingsNamespace {
  ns: string;
  revision: number;
  value?: Record<string, unknown>;
}

interface ClientSettingsReply {
  ok?: boolean;
  value?: { writable?: boolean; namespaces?: ClientSettingsNamespace[] };
  error?: ClientServiceError;
}

interface ClientSettingsService {
  describe: () => Promise<ClientSettingsReply>;
  update: (ns: string, patch: Record<string, unknown>, revision: number) => Promise<{ ok?: boolean; error?: ClientServiceError }>;
}

type ClientPresetEntry = { id?: string; isDefault?: boolean };

interface ClientPresetService {
  select: (sessionId: string, presetId: string) => Promise<{ ok?: boolean; error?: ClientServiceError }>;
  list: () => Promise<{ ok?: boolean; error?: ClientServiceError; value?: { presets?: ClientPresetEntry[] } }>;
}

type ClientSessionSummary = {
  cwd?: string;
  localPath?: string;
  parentId?: string;
  origin?: string;
  blank?: boolean;
  retainedBy?: Readonly<Record<string, number>>;
  projectionValues?: {
    agentPreset?: string | null;
    agentPresetSelectable?: boolean;
    sessionListMetadata?: { blank?: boolean };
  };
};
type ClientSessionSnapshot = { byId: Record<string, ClientSessionSummary> };
type ClientSessionCreateOptions = { workspaceId?: string; cwd?: string; sessionId?: string; agentPreset?: string };
type ClientSessionsService = {
  list: {
    getSnapshot: () => ClientSessionSnapshot;
    subscribe?: (listener: () => void) => () => void;
  };
  create?: (opts?: ClientSessionCreateOptions) => Promise<string>;
};
type ClientWorkspaceEntry = { workspaceId: string; path: string; sessionIds: string[] };
type ClientWorkspaceSnapshot = { phase?: string; items: ClientWorkspaceEntry[] };

interface ClientWorkspacesService {
  create?: (input: { path: string }) => Promise<ClientWorkspaceEntry>;
  delete?: (workspaceId: string) => Promise<unknown>;
  archiveSession?: (sessionId: string) => Promise<unknown>;
  list: {
    getSnapshot: () => ClientWorkspaceSnapshot;
    subscribe: (listener: () => void) => () => void;
  };
}

type UseSessions = <T>(selector: (state: ClientSessionSnapshot) => T) => T;
type UseProjection = (name: string) => unknown;
type ClientPanelProps = { ctx: ClientContext; modeStore?: ClientModeStore };
type ClientReminderProps = { ctx: ClientContext; sessionId: string; useSessions: UseSessions; useProjection: UseProjection };
type ClientModeSnapshot = import("../lib/session-modes.js").SessionModesSnapshot;
type ClientModeSession = import("../lib/session-modes.js").SessionModesSession;
type ClientSessionMode = import("../lib/session-mode-policy.js").SessionMode;
type ClientWorkspaceMode = import("../lib/session-mode-policy.js").WorkspaceMode;
type ClientRepairTarget = import("../lib/session-mode-policy.js").RepairTarget;
type ClientModeStore = ReturnType<typeof import("./session-modes.js").createSessionModes>;
type ClientModeProps = ClientReminderProps & { modeStore: ClientModeStore };
type ClientModeMarkProps = { ctx: ClientContext; sessionId: string; modeStore: ClientModeStore };
type ClientSlotProps = { size?: number; active?: boolean; sessionId?: string; useSessions?: UseSessions; useProjection?: UseProjection };
type ClientPillProps = { label: string; tone: "ready" | "blocked" | "error" | "idle"; title?: string };
type ClientBtnProps = { label: string; onClick?: () => void; primary?: boolean; disabled?: boolean; small?: boolean };
type ClientCardProps = { title?: unknown; actions?: unknown; children?: unknown };

type ClientDirectoryFlowOwnerProps = {
  open?: boolean;
  busy?: boolean;
  onPicked?: (path: string) => void;
  onCancel?: () => void;
  onError?: (error: unknown) => void;
};
type ClientDirectoryFlowProps = ClientDirectoryFlowOwnerProps & {
  renderFactorySlot: (name: string, props: ClientDirectoryFlowOwnerProps, options?: { fallback?: unknown }) => unknown;
};

type ClientSlotSnapshotNode = {
  type?: string;
  name?: string;
  occupants?: Array<{ active?: boolean; priority?: number }>;
};

type ClientPermissionConfirmationProps = {
  preset: string;
  target: "session" | "default";
  dismiss: () => void;
};

interface ClientSlots {
  inject: (name: string, install: () => Generator<unknown, void, unknown>) => void;
  register: {
    (spec: { name: "permission.confirmation.content"; key: string }, render: (props: ClientPermissionConfirmationProps) => unknown): unknown;
    (spec: Record<string, unknown>, render: (props: ClientSlotProps) => unknown): unknown;
    (spec: Record<string, unknown>, render: (props: ClientDirectoryFlowProps) => unknown): unknown;
  };
  registerFactory?: (options: { name: string; scope: string }, component: (props: ClientDirectoryFlowProps) => unknown) => unknown;
  snapshot?: (root?: string) => ClientSlotSnapshotNode[];
}

type ClientMenuItem = { id: string; label: string; failureLabel: string; run: () => Promise<void> };

interface ClientMenuDefinition {
  id: string;
  target: string;
  order: number;
  observe: () => unknown[];
  resolve: (context: { sessionId: string }) => ClientMenuItem[];
}

type ClientContextMenuRegistry = { register: (definition: ClientMenuDefinition) => unknown };
type ClientScope = { get: (name: string) => unknown; effect: (callback: () => unknown, label?: string) => unknown; contextMenus: ClientContextMenuRegistry; sessions: ClientSessionsService; slots: ClientSlots; remote?: ClientServiceMap["remote"] };
type ClientContext = ClientServiceHost & { slots: ClientSlots; inject: (dependencies: readonly string[], callback: (scope: ClientScope) => void) => unknown };
type ClientPromptRequest = { workspaceId: string; path: string };

interface ClientAccessPrompt {
  value: ClientPromptRequest | null;
  listeners: Set<() => void>;
  get: () => ClientPromptRequest | null;
  set: (next: ClientPromptRequest | null) => void;
  subscribe: (listener: () => void) => () => void;
}

type ClientLocaleSnapshot = { active: string; revision: number };
type ClientLocaleService = { getLocale: () => ClientLocaleSnapshot; subscribe: (listener: () => void) => () => void };
type ClientTranslate = (key: string, params?: Record<string, unknown>) => string;
type ClientServiceMap = {
  remote?: {
    desktopFiles?: unknown;
    $on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void;
  };
  "remote:settings": ClientSettingsService;
  "remote:agentPresets": ClientPresetService;
  "remote:workspaceFiles": Record<string, unknown>;
  "remote:desktopFiles"?: {
    open?: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
    applications?: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  };
  "remote:officeKit"?: {
    render?: (sessionId: string, target: unknown, ...rest: unknown[]) => Promise<unknown>;
    generation?: (signal?: AbortSignal) => Promise<unknown>;
  };
  "remote:officePreview"?: {
    open?: (sessionId: string, request: unknown, ...rest: unknown[]) => AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>;
  };
  /** Official Execution Host client Remote; `createWorkspace` marks the remote-workspace capable release. */
  "remote:execHostOption"?: { createWorkspace?: unknown };
  resources: Record<string, unknown>;
  sessions: ClientSessionsService;
  workspaces: ClientWorkspacesService;
  locale: ClientLocaleService;
  uiWorkspace?: { openSession?: (sessionId: string) => void };
};
