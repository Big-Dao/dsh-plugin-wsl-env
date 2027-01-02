/**
 * Unit tests for `scripts/check-upstream-contract.mjs`: client contract
 * extraction and all thirteen upstream audit checks against synthetic fixtures.
 *
 *   node --test test/upstream-contract.test.mjs
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  COMPENSATED_DUAL_FACE_DISABLES,
  CONNECTION_SOURCES,
  ENV_SCRUB_MIRROR,
  ENV_SCRUB_SOURCES,
  EXEC_HOST_BOUND_SOURCES,
  EXEC_HOST_SELECTION_SOURCES,
  REMOTE_WORKSPACE_CONTRACT_SOURCES,
  WORKSPACE_FILES_CONTRACT_SOURCES,
  WORKSPACE_FILES_METHODS,
  FILE_REFERENCE_CONFIG_KEYS,
  FILE_REFERENCE_SOURCES,
  SESSION_CREATE_SOURCES,
  auditEnvScrubMirror,
  auditExecHostSelection,
  auditConnectionFetch,
  auditFileReferenceContract,
  auditFsWriteOptionsContract,
  auditAgentPresetSelectContract,
  auditOfficeKitRenderContract,
  auditOfficePreviewOpenContract,
  auditSessionModesContract,
  auditPermissionConfirmationSlotContract,
  auditPtcRuntimeContract,
  auditRemoteWorkspaceContract,
  auditWorkspaceFilesContract,
  auditSessionCreateSeam,
  extractClientContracts,
  FSIO_MIRROR_EXPORTS,
  packageNameOf,
  runAudit,
  SPAWN_SEAM_DOC,
} from "../scripts/check-upstream-contract.mjs";
import { pinnedLine, ptcSnapshotPath, snapshotPath } from "../scripts/preset-sync.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The harness line this package pins, and therefore the snapshot it compares against. */
const PINNED = pinnedLine(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));

/**
 * Create a minimal fake upstream checkout + plugin fixture pair so each audit
 * leg can be exercised deterministically without reading external workspaces.
 *
 * @param {(paths: { upstream: string, plugin: string }) => void} [customize] - optional mutator.
 * @returns {{ root: string, upstream: string, plugin: string }} temp roots.
 */
function createFixture(customize) {
  const root = mkdtempSync(join(tmpdir(), "dsh-upstream-contract-"));
  const upstream = join(root, "upstream");
  const plugin = join(root, "plugin");

  mkdirSync(join(upstream, "packages", "bundle", "base"), { recursive: true });
  mkdirSync(join(upstream, "packages", "bundle", "web-app", "presets"), { recursive: true });
  mkdirSync(join(upstream, "packages", "subprocess", "local"), { recursive: true });
  mkdirSync(join(upstream, "packages", "sandbox", "local"), { recursive: true });
  mkdirSync(join(upstream, "packages", "fs", "sandbox"), { recursive: true });
  mkdirSync(join(upstream, "packages", "host", "directory-picker-auto"), { recursive: true });
  mkdirSync(join(upstream, "packages", "api", "terminal-controller"), { recursive: true });
  mkdirSync(join(upstream, "packages", "api", "workspace-files"), { recursive: true });
  mkdirSync(join(upstream, "packages", "deliverables", "workspace-changes"), { recursive: true });
  mkdirSync(join(upstream, "packages", "context", "file-reference-local"), { recursive: true });
  mkdirSync(join(upstream, "packages", "extensions", "cordis-client-runner", "src", "client"), { recursive: true });
  mkdirSync(join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client"), { recursive: true });
  mkdirSync(join(upstream, "packages", "client", "ui-context-menu", "src", "client"), { recursive: true });
  mkdirSync(join(upstream, "packages", "shell", "bash-local", "src"), { recursive: true });
  mkdirSync(join(upstream, "packages", "fs", "fs-local", "src"), { recursive: true });
  mkdirSync(join(upstream, "docs", "upgrade-guide", "v0.2.3-alpha.3", "directory-picker-composition"), { recursive: true });

  writeFileSync(join(upstream, "packages", "bundle", "base", "cordis.patch.yml"), `- insert:
    - id: subprocess
      name: '@deepseek-ai/dsh-subprocess-local'
    - id: sandbox
      name: '@deepseek-ai/dsh-sandbox-local'
    - id: fs-sandbox
      name: '@deepseek-ai/dsh-fs-sandbox'
`);
  writeFileSync(join(upstream, "packages", "bundle", "web-app", "package.json"), JSON.stringify({
    name: "@deepseek-ai/dsh-web-app",
    version: "0.2.3-alpha.4",
  }));
  writeFileSync(join(upstream, "packages", "bundle", "web-app", "cordis.patch.yml"), `- insert:
    - id: directory-picker
      name: '@deepseek-ai/dsh-host-directory-picker-auto'
    - id: terminal-controller
      name: '@deepseek-ai/dsh-api-terminal-controller'
    - id: workspace-files
      name: '@deepseek-ai/dsh-api-workspace-files'
    - id: workspace-changes
      name: '@deepseek-ai/dsh-workspace-changes'
    - id: file-reference-local
      name: '@deepseek-ai/dsh-file-reference-local'
`);
  cpSync(snapshotPath(PINNED), join(upstream, "packages", "bundle", "web-app", "presets", "standard.patch.yml"));

  for (const [pkgPath, name, hasClient] of /** @type {Array<[string[], string, boolean]>} */ ([
    [["subprocess", "local"], "@deepseek-ai/dsh-subprocess-local", false],
    [["sandbox", "local"], "@deepseek-ai/dsh-sandbox-local", false],
    [["fs", "sandbox"], "@deepseek-ai/dsh-fs-sandbox", false],
    [["host", "directory-picker-auto"], "@deepseek-ai/dsh-host-directory-picker-auto", true],
    [["api", "terminal-controller"], "@deepseek-ai/dsh-api-terminal-controller", false],
    [["api", "workspace-files"], "@deepseek-ai/dsh-api-workspace-files", false],
    [["deliverables", "workspace-changes"], "@deepseek-ai/dsh-workspace-changes", false],
    [["context", "file-reference-local"], "@deepseek-ai/dsh-file-reference-local", false],
  ])) {
    writeFileSync(join(upstream, "packages", ...pkgPath, "package.json"), JSON.stringify({
      name,
      version: "0.2.3-alpha.4",
      ...(hasClient ? { dsh: { client: { platform: "web" } } } : {}),
    }));
  }

  const slotCatalog = [
    "settings.section",
    "settings.section.icon",
    "conversation.input.dock",
    "conversation.session.header.utilities",
    "conversation.hero.workspace.mark",
    "conversation.chat.turnTail",
    "permission.confirmation.content",
    "shell.overlay",
    "conversation.hero.workspace.directoryFlow",
    "sidebar.workspaces.directoryFlow",
    "sidebar.session.row.trailing",
    "workspace.picker.directoryFlow",
    "workspace.dialogs.directoryFlow",
  ].map((key) => `  {\n    key: '${key}',\n  },`).join("\n");
  writeFileSync(
    join(upstream, "packages", "extensions", "cordis-client-runner", "src", "client", "slot-catalog.ts"),
    `export const CLIENT_SLOT_API = [\n${slotCatalog}\n];\n`,
  );
  writeFileSync(
    join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client", "index.ts"),
    "ctx.slots.registerFactory({ name: 'directory.browser.web', scope: 'root' }, BrowseDirectoryFlow);\n",
  );
  writeFileSync(
    join(upstream, "packages", "client", "ui-context-menu", "src", "client", "index.ts"),
    "export type Target = 'sessionHeader';\n",
  );
  mkdirSync(join(upstream, "packages", "shell", "shell-local", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "shell", "bash-local", "src", "index.ts"),
    "export class LocalBashExecutor extends LocalShellExecutor {\n}\n",
  );
  writeFileSync(
    join(upstream, "packages", "shell", "shell-local", "src", "index.ts"),
    `export class LocalShellExecutor extends ShellExecutor {
  private spawnSpec(
    spec: ShellExecSpec,
    argv: readonly string[],
    signal: AbortSignal | undefined,
  ): SubprocessSpawnSpec {
    return spec as unknown as SubprocessSpawnSpec;
  }
}
`,
  );
  writeFileSync(
    join(upstream, "packages", "fs", "fs-local", "src", "fsio.ts"),
    `export async function localFileOperation<R>(request: R): Promise<R> {
  return request;
}
export function expandHomePrefix(requested: string): string {
  return requested;
}
export async function readByteWindow(): Promise<Uint8Array> {
  return new Uint8Array(0);
}
export async function* streamWholeText(): AsyncIterable<string> {
  yield "";
}
`,
  );
  for (const relative of Object.values(EXEC_HOST_BOUND_SOURCES)) {
    const path = join(upstream, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "export const tool = { host: 'bound' };\n");
  }
  mkdirSync(join(upstream, "packages", "ptc-runtime", "ptc-runtime-node", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "ptc-runtime", "ptc-runtime-node", "package.json"),
    JSON.stringify({ name: "@deepseek-ai/dsh-ptc-runtime-node", exports: { "./process": { default: "./lib/process.js" } } }),
  );
  writeFileSync(
    join(upstream, "packages", "ptc-runtime", "ptc-runtime-node", "src", "index.ts"),
    [
      "export class NodePtcRuntime {",
      "  static inject = ['fs', 'subprocess', 'sandbox', 'sandboxPolicy'];",
      "  resolve() {}",
      "  run() {}",
      "  release() {}",
      "  registerEnvironmentInitializer() {}",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(upstream, "packages", "ptc-runtime", "ptc-runtime-node", "src", "launch.ts"),
    "export type LaunchConfig = { kind: 'node-script'; executable: string; bootstrapPath?: string };\nexport function resolveLaunch(c?: LaunchConfig) { return c; }\n",
  );
  writeFileSync(
    join(upstream, "packages", "ptc-runtime", "ptc-runtime-node", "src", "process-entry.ts"),
    "import { openInheritedControlChannel } from '@deepseek-ai/dsh-subprocess/control';\nvoid runNodeMain(openInheritedControlChannel(), Number(process.argv[2]), process);\n",
  );
  mkdirSync(join(upstream, "packages", "subprocess", "subprocess", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "subprocess", "subprocess", "src", "control.ts"),
    "export const SUBPROCESS_CONTROL_FD = 7;\nexport const SUBPROCESS_CONTROL_ENV = 'DSH_SUBPROCESS_CONTROL';\nexport function openInheritedControlChannel() { if (marker !== 'pipe') throw new Error('x'); }\n",
  );
  mkdirSync(join(upstream, "packages", "core", "tool-registry-ptc", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "core", "tool-registry-ptc", "src", "index.ts"),
    "export function apply(ctx: unknown, config: unknown) {\n  new PtcToolRegistry(ctx, { name: RUN_CODE_NAME, config, host: 'bound' }).mountRoot();\n}\n",
  );
  mkdirSync(join(upstream, "vendor", "cordis", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "vendor", "cordis", "src", "registry.ts"),
    "export interface Context {\n  use<P extends Component>(plugin: P, config?: any) { return undefined as never }\n}\n",
  );
  for (const relative of Object.values(WORKSPACE_FILES_CONTRACT_SOURCES)) {
    mkdirSync(dirname(join(upstream, relative)), { recursive: true });
  }
  writeFileSync(
    join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.types),
    "export interface WorkspaceLocation {\n  readonly hostId?: string\n  readonly path: string\n}\n",
  );
  writeFileSync(
    join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.index),
    [
      "export class WorkspaceFilesService {",
      "  @Remote async read(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "  @Remote async readBytes(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "  @Remote async writeBytes(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "  @Remote async stat(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "  @Remote({ mode: 'stream' }) async *changes(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "  @Remote async list(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "  @Remote async search(workspaceFileScope: WorkspaceFileScope, location: WorkspaceLocation) {}",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.scopeAuth),
    "export interface WorkspaceFileScope {\n  readonly roots: readonly WorkspaceRootBinding[]\n}\n",
  );
  writeFileSync(
    join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.fileAddress),
    "export function sessionFileAddress(sessionId: string, path: string, hostId?: string): string {\n  const query = hostId ? `?host=${encodeURIComponent(hostId)}` : ''\n  return `dsh-resource://file/session/${sessionId}/${path}${query}`\n}\n",
  );
  // The connection fetch channel the panel routes register through (#153 item 10).
  for (const relative of Object.values(CONNECTION_SOURCES)) mkdirSync(dirname(join(upstream, relative)), { recursive: true });
  writeFileSync(
    join(upstream, CONNECTION_SOURCES.rpcTypes),
    "export type ConnectionFetchMethod = 'GET' | 'HEAD' | 'POST'\n",
  );
  writeFileSync(
    join(upstream, CONNECTION_SOURCES.rpcHost),
    [
      "import type { ConnectionFetchMethod } from './rpc';",
      "export interface Route { readonly methods: readonly ConnectionFetchMethod[]; fetch(request: Request): Promise<Response> }",
      "export function assertFetchRoute(route: Route): void { void route.methods; }",
      "export function dispatch(route: Route | undefined, request: Request): Promise<Response> {",
      "  const method = request.method;",
      "  if (route?.methods.has(method)) return route.fetch(request);",
      "  return Promise.resolve(new Response('not found', { status: 404 }));",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(upstream, CONNECTION_SOURCES.index),
    "export const route = { kind: 'prefix', path: '/api' };\n",
  );

  mkdirSync(join(plugin, "client"), { recursive: true });
  mkdirSync(join(plugin, "src"), { recursive: true });
  mkdirSync(join(plugin, "lib"), { recursive: true });
  cpSync(join(ROOT, "package.json"), join(plugin, "package.json"));
  cpSync(join(ROOT, "cordis.patch.yml"), join(plugin, "cordis.patch.yml"));
  cpSync(join(ROOT, "client"), join(plugin, "client"), { recursive: true });
  writeFileSync(
    join(plugin, "src", "wsl-shell.ts"),
    `export type SpawnSeamExecutor = Omit<LocalShellExecutor<LocalShellConfig>, "spawnSpec"> & {
  spawnSpec: (
    spec: ShellExecSpec,
    argv: readonly string[],
    signal?: AbortSignal,
  ) => SubprocessSpawnSpec;
};
`,
  );
  writeFileSync(
    join(plugin, "lib", "wsl-shell.js"),
    "const inheritedSpawnSpec = LocalShellExecutor.prototype.spawnSpec;\nexport class WslShellExecutor {}\n",
  );

  // Audits 10–13: the session-create seam, the environment scrub the plugin
  // mirrors, the execution-host selection and the `@` provider's base class.
  const sessionController = join(upstream, "packages", "api", "session-controller", "src");
  const subprocess = join(upstream, "packages", "subprocess", "subprocess", "src");
  const execHostPolicy = join(upstream, "packages", "experimental", "exec-host-policy", "src");
  for (const dir of [sessionController, subprocess, execHostPolicy, dirname(join(upstream, FILE_REFERENCE_SOURCES.index))]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(sessionController, "agent.ts"), [
    "export interface ApiSessionCreateRequest {",
    "  readonly sessionId?: SessionId",
    "  readonly cwd: string",
    "  readonly agentPreset?: string",
    "}",
    "export class ApiSessionAgentController {",
    "  async createSession(request: ApiSessionCreateRequest): Promise<ApiSessionCreated> {",
    "    return this.created(request.cwd, request.agentPreset)",
    "  }",
    "}",
    "",
  ].join("\n"));
  writeFileSync(
    join(sessionController, "index.ts"),
    "export class SessionController {\n  constructor(ctx: Context) {\n    this.agents = new ApiSessionAgentController(ctx)\n  }\n}\n",
  );
  writeFileSync(
    join(subprocess, "index.ts"),
    [
      "export const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i",
      "export function scrubbedParentEnv(): Record<string, string> {",
      "  for (const [key, value] of Object.entries(process.env)) {",
      "    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith(DSH_ENV_PREFIX)) env[key] = value",
      "  }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(join(subprocess, "types.ts"), "export const DSH_ENV_PREFIX = 'DSH_' as const\n");
  writeFileSync(
    join(execHostPolicy, "service.ts"),
    [
      "export class ExecHostPolicyService {",
      "  setAllowedHosts(session: Session, hosts: readonly AllowedHost[]): void {}",
      "  async setCurrentHost(agent: Agent, host: AllowedHost): Promise<void> {}",
      "  currentHost(session: Session): AllowedHost { return { kind: 'local' } }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(execHostPolicy, "selection.ts"),
    "export type AllowedHost = { readonly kind: 'local' } | { readonly kind: 'exec-host'; readonly id: string; readonly cwd: string }\n",
  );
  for (const relative of Object.values(REMOTE_WORKSPACE_CONTRACT_SOURCES)) {
    mkdirSync(dirname(join(upstream, relative)), { recursive: true });
  }
  writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.clientIndex), [
    "export interface Config { readonly workspaces: string }",
    "const Config = z.object({ workspaces: z.string().required() })",
  ].join("\n"));
  writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.workspaces), [
    "export interface RemoteWorkspace { readonly host: string; readonly cwd: string; readonly directory: string }",
    "const id = createHash('sha256').update(JSON.stringify([host, cwd])).digest('hex').slice(0, 16)",
    "const marker = join(root, `${id}.json`)",
    "const path = join(root, id, workspace.directory)",
  ].join("\n"));
  writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.files), [
    "export class ExecHostFiles {",
    "  files(handle: ExecHostHandle): ExecHostFileOperations { return this.filesOf(handle) }",
    "}",
  ].join("\n"));
  writeFileSync(
    join(upstream, FILE_REFERENCE_SOURCES.index),
    [
      "export class LocalFileReferenceService extends FileReferenceService {",
      "  static Config = Schema.object({ maxResults: Schema.number(), maxEntries: Schema.number(), excludedDirectories: Schema.array(Schema.string()) })",
      "  override async list(agent: ReferenceAgent, query: string, signal: AbortSignal) { return [] }",
      "}",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(plugin, ENV_SCRUB_MIRROR),
    [
      "export function launchEnvironment(env = process.env) {",
      "  for (const [key, value] of Object.entries(env)) {",
      '    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key) || key.toUpperCase().startsWith("DSH_")) continue;',
      "  }",
      "}",
      "",
    ].join("\n"),
  );

  mkdirSync(join(upstream, "packages", "fs", "fs", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "fs", "fs", "src", "index.ts"),
    [
      "export { isFsCreateMode, type FsWriteOptions } from './write-options.ts'",
      "export abstract class FileSystem {",
      "  abstract writeText(target: FsTarget, content: string, options: FsWriteOptions): Promise<FsWriteOutcome>",
      "  writeBytes(target: FsTarget, data: Uint8Array, options: FsWriteOptions): Promise<FsWriteBytesOutcome> { throw new Error('x') }",
      "}",
      "",
    ].join("\n"),
  );
  mkdirSync(join(upstream, "packages", "preset", "agent-preset-registry", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "preset", "agent-preset-registry", "src", "display.ts"),
    "export const PRESET_AVAILABILITIES = ['legacy', 'hidden'] as const;\n",
  );
  writeFileSync(
    join(upstream, "packages", "preset", "agent-preset-registry", "src", "index.ts"),
    "export class AgentPresetRegistry {\n  canonicalId(id: string): string { return id === 'cordis' ? 'standard' : id }\n  list() { const x = this.canonicalId('cordis'); return { unavailable: {}, x } }\n  @Remote('label')\n  label() {}\n  @Remote('select')\n  async select(agent: Agent, agentPreset: string): Promise<string> { return agentPreset }\n}\n",
  );
  writeFileSync(
    join(upstream, "packages", "preset", "agent-preset-registry", "src", "session.ts"),
    "export const agentPresetSelectableProjectionDefinition = { key: 'agentPresetSelectable' };\n",
  );
  mkdirSync(join(upstream, "packages", "client", "ui-agent-preset", "src", "client"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "client", "ui-agent-preset", "src", "client", "PresetPicker.tsx"),
    "export function isCurrentPresetOnlyChoice() { return false }\n",
  );
  writeFileSync(
    join(upstream, "packages", "client", "ui-agent-preset", "src", "chat-use.ts"),
    "export function observeChatUse() {}\n",
  );
  cpSync(ptcSnapshotPath(PINNED), join(upstream, "packages", "bundle", "web-app", "presets", "ptc.patch.yml"));
  mkdirSync(join(upstream, "packages", "client", "ui-permission-presets", "src", "client"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "client", "ui-permission-presets", "src", "client", "PermissionConfirmationHost.tsx"),
    "interface SlotMap { 'permission.confirmation.content': { kind: 'keyed'; scope: 'root'; owner: unknown } }\nconst m = renderSlot('permission.confirmation.content', { preset, target, dismiss }, { entryKey: preset });\n",
  );
  mkdirSync(join(upstream, "packages", "experimental", "auto-review", "src", "client"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "experimental", "auto-review", "src", "client", "index.ts"),
    "ctx.slots.register({ name: 'permission.confirmation.content', key: AUTO_PRESET }, AutoConfirmation);\n",
  );
  mkdirSync(join(upstream, "packages", "document", "office-kit", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "document", "office-kit", "src", "index.ts"),
    "export class OfficeKit {\n  @Remote\n  async render(scope: WorkspaceFileScope, location: WorkspaceLocation, priority: OfficeKitPriority, signal: AbortSignal): Promise<RenderedDocumentBytes> { throw new Error('x') }\n}\n",
  );
  mkdirSync(join(upstream, "packages", "experimental", "client-ui-office-frame-forwarding", "src"), { recursive: true });
  writeFileSync(
    join(upstream, "packages", "experimental", "client-ui-office-frame-forwarding", "src", "index.ts"),
    "export default class OfficePreview {\n  @Remote({ mode: 'stream' })\n  open(workspaceFileScope: WorkspaceFileScope, request: OfficeOpenRequest, signal: AbortSignal): AsyncIterable<OfficeOpenProgress> { throw new Error('x') }\n}\n",
  );
  writeFileSync(
    join(upstream, "packages", "experimental", "client-ui-office-frame-forwarding", "src", "types.ts"),
    "export interface OfficeOpenRequest {\n  readonly address: string\n  readonly hostId?: string\n  readonly path: string\n}\n",
  );

  customize?.({ upstream, plugin });
  return { root, upstream, plugin };
}

test("extractClientContracts captures all client slots, external factories, and menu targets", () => {
  const contracts = extractClientContracts(join(ROOT, "client"));
  assert.deepEqual(contracts.slots, [
    "conversation.chat.turnTail",
    "conversation.hero.workspace.directoryFlow",
    "conversation.hero.workspace.mark",
    "conversation.input.dock",
    "conversation.session.header.utilities",
    "permission.confirmation.content",
    "settings.section",
    "settings.section.icon",
    "shell.overlay",
    "sidebar.session.row.trailing",
    "sidebar.workspaces.directoryFlow",
    "workspace.dialogs.directoryFlow",
    "workspace.picker.directoryFlow",
  ]);
  assert.deepEqual(contracts.externalFactories, ["directory.browser.web"]);
  assert.deepEqual(contracts.contextMenuTargets, ["sessionHeader"]);
  assert.equal(packageNameOf("@deepseek-ai/dsh-host-directory-picker-auto/client"), "@deepseek-ai/dsh-host-directory-picker-auto");
  assert.equal(COMPENSATED_DUAL_FACE_DISABLES["directory-picker"]?.compensatedBy, "client/directory-flow.js");
});

test("extractClientContracts ignores lookalike AST contracts in comments, strings and regexes", () => {
  const clientDir = mkdtempSync(join(tmpdir(), "dsh-client-contract-ast-"));
  try {
    writeFileSync(join(clientDir, "index.js"), [
      "// ctx.slots.inject('comment.slot')",
      "/* ctx.contextMenus.register({ target: 'comment-target' }) */",
      "const a = \"renderFactorySlot('string.factory')\";",
      "const b = `ctx.slots.inject('template.slot')`;",
      "const c = /ctx\\.slots\\.inject\\('regex.slot'\\)/;",
      "// const DIRECTORY_FLOW_SLOTS = ['comment.slot'];",
      "export function real(ctx) {",
      "  ctx.slots.inject('real.slot');",
      "  renderFactorySlot('real.factory');",
      "  ctx.contextMenus.register({ target: 'real-target' });",
      "}",
      "",
    ].join("\n"));
    const contracts = extractClientContracts(clientDir);
    assert.deepEqual(contracts.slots, ["real.slot"]);
    assert.deepEqual(contracts.externalFactories, ["real.factory"]);
    assert.deepEqual(contracts.contextMenuTargets, ["real-target"]);
  } finally {
    rmSync(clientDir, { recursive: true, force: true });
  }
});

test("runAudit passes on a conforming upstream fixture", () => {
  const fixture = createFixture();
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.deepEqual(result.errors, []);
    assert.equal(result.disabledRows.length, 6);
    assert.equal(result.upgrades.total, 0);
    assert.deepEqual(result.upgrades.unreviewed, []);
    assert.deepEqual(result.spawnSeam, { upstreamArity: 3, pluginArity: 3 });
    assert.deepEqual(result.fsioMirror.found, [...FSIO_MIRROR_EXPORTS]);
    assert.deepEqual(result.execHostTools.bound, Object.keys(EXEC_HOST_BOUND_SOURCES));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when an uncompensated disabled row gains a browser half (dsh.client)", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(join(upstream, "packages", "sandbox", "local", "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh-sandbox-local",
      version: "0.2.3-alpha.4",
      dsh: { client: { platform: "web" } },
    }));
  });
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes('disabled row "sandbox"') && err.includes("@deepseek-ai/dsh-sandbox-local")));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when an injected slot or external factory disappears upstream", () => {
  const missingSlot = createFixture(({ upstream }) => {
    const catalog = join(upstream, "packages", "extensions", "cordis-client-runner", "src", "client", "slot-catalog.ts");
    writeFileSync(catalog, readFileSync(catalog, "utf8").replace("sidebar.workspaces.directoryFlow", "sidebar.workspaces.renamed"));
  });
  const missingFactory = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, "packages", "client", "ui-directory-picker-browse", "src", "client", "index.ts"),
      "ctx.slots.registerFactory({ name: 'directory.browser.v2', scope: 'root' }, BrowseDirectoryFlow);\n",
    );
  });
  try {
    const slotRes = runAudit({ upstreamDir: missingSlot.upstream, pluginRoot: missingSlot.plugin });
    assert.equal(slotRes.ok, false);
    assert.ok(slotRes.errors.some((err) => err.includes("sidebar.workspaces.directoryFlow")));

    const factoryRes = runAudit({ upstreamDir: missingFactory.upstream, pluginRoot: missingFactory.plugin });
    assert.equal(factoryRes.ok, false);
    assert.ok(factoryRes.errors.some((err) => err.includes("directory.browser.web")));
  } finally {
    rmSync(missingSlot.root, { recursive: true, force: true });
    rmSync(missingFactory.root, { recursive: true, force: true });
  }
});

test("runAudit reports preset parity drift and unreviewed upgrade guides", () => {
  const fixture = createFixture(({ upstream }) => {
    const presetPath = join(upstream, "packages", "bundle", "web-app", "presets", "standard.patch.yml");
    writeFileSync(presetPath, `${readFileSync(presetPath, "utf8")}          - id: brand-new-row\n            name: '@deepseek-ai/dsh-brand-new'\n`);
    mkdirSync(join(upstream, "docs", "upgrade-guide", `v${PINNED}`, "brand-new-breaking-change"), { recursive: true });
    mkdirSync(join(upstream, "docs", "upgrade-guide", "v0.3.0-rc.3", "older-line-breaking-change"), { recursive: true });
  });
  try {
    // Exercise the declared-floor rule independently of the exact dev pin:
    // the fixture claims an rc.3 floor while its dev dependencies stay on PINNED.
    const manifestPath = join(fixture.plugin, "package.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.engines.dsh = ">=0.3.0-rc.3";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const slug = `v${PINNED}/brand-new-breaking-change`;
    const olderLineSlug = "v0.3.0-rc.3/older-line-breaking-change";
    const lax = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(lax.ok, false);
    assert.ok(lax.errors.some((err) => err.includes("brand-new-row")));
    assert.deepEqual(lax.upgrades.unreviewed, [olderLineSlug, slug], "audit from engines.dsh, not the dev pin");
    assert.ok(lax.warnings.some((warn) => warn.includes(slug)));

    const strict = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(strict.ok, false);
    assert.ok(strict.errors.some((err) => err.includes(slug)));
    assert.ok(strict.errors.some((err) => err.includes(olderLineSlug)));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when the private spawnSpec seam opens, changes arity, or loses its artifact bridge", () => {
  const opened = createFixture(({ upstream }) => {
    const index = join(upstream, "packages", "shell", "shell-local", "src", "index.ts");
    writeFileSync(index, readFileSync(index, "utf8").replace("private spawnSpec(", "protected spawnSpec("));
  });
  const arity = createFixture(({ upstream }) => {
    const index = join(upstream, "packages", "shell", "shell-local", "src", "index.ts");
    writeFileSync(
      index,
      readFileSync(index, "utf8").replace("    signal: AbortSignal | undefined,", "    extra: number,\n    signal: AbortSignal | undefined,"),
    );
  });
  const artifact = createFixture(({ plugin }) => {
    writeFileSync(join(plugin, "lib", "wsl-shell.js"), "export class WslShellExecutor {}\n");
  });
  try {
    const openedRes = runAudit({ upstreamDir: opened.upstream, pluginRoot: opened.plugin });
    assert.equal(openedRes.ok, false);
    assert.ok(openedRes.errors.some((err) => err.includes("protected") && err.includes("instead of private") && err.includes(SPAWN_SEAM_DOC)));

    const arityRes = runAudit({ upstreamDir: arity.upstream, pluginRoot: arity.plugin });
    assert.equal(arityRes.ok, false);
    assert.equal(arityRes.spawnSeam.upstreamArity, 4);
    assert.equal(arityRes.spawnSeam.pluginArity, 3);
    assert.ok(arityRes.errors.some((err) => err.includes("4 parameter(s)") && err.includes("3") && err.includes(SPAWN_SEAM_DOC)));

    const artifactRes = runAudit({ upstreamDir: artifact.upstream, pluginRoot: artifact.plugin });
    assert.equal(artifactRes.ok, false);
    assert.ok(artifactRes.errors.some((err) => err.includes("inheritedSpawnSpec") && err.includes(SPAWN_SEAM_DOC)));
  } finally {
    for (const fixture of [opened, arity, artifact]) rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditSpawnSeam counts parameters via the TypeScript AST, not punctuation in types or comments", () => {
  const fixture = createFixture(({ upstream, plugin }) => {
    writeFileSync(
      join(upstream, "packages", "shell", "shell-local", "src", "index.ts"),
      `export class LocalShellExecutor extends ShellExecutor {
  /*
    private spawnSpec(decoy: string) {}
  */
  private spawnSpec(
    spec: { argv: readonly string[]; marker: string },
    argv: Map<string, number>,
    label = "),(",
  ): SubprocessSpawnSpec {
    return spec as unknown as SubprocessSpawnSpec;
  }
}
`,
    );
    writeFileSync(
      join(plugin, "src", "wsl-shell.ts"),
      `export type SpawnSeamExecutor = Omit<LocalShellExecutor<LocalShellConfig>, "spawnSpec"> & {
  spawnSpec: (
    spec: Record<string, readonly string[]>,
    argv: Map<string, number>,
    label?: string,
  ) => SubprocessSpawnSpec;
};
`,
    );
  });
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.deepEqual(result.spawnSeam, { upstreamArity: 3, pluginArity: 3 });
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when fs-local drops one of the mirrored fsio exports", () => {
  const fixture = createFixture(({ upstream }) => {
    const fsio = join(upstream, "packages", "fs", "fs-local", "src", "fsio.ts");
    writeFileSync(fsio, readFileSync(fsio, "utf8").replace("export async function* streamWholeText", "async function* streamWholeText"));
  });
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((err) => err.includes("streamWholeText") && err.includes("docs/UPSTREAM-FSIO-EXPORT.md")));
    assert.ok(!result.fsioMirror.found.includes("streamWholeText"));
    assert.deepEqual(result.fsioMirror.found, ["localFileOperation", "expandHomePrefix", "readByteWindow"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("runAudit fails when an execution-host tool drops host: 'bound'", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, "packages", "fs", "tool-fs", "src", "read.ts"),
      "export const tool = { name: 'read' };\n",
    );
  });
  try {
    const result = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin });
    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((err) => err.includes('execution-host tool "read"')
        && err.includes("host: 'bound'")
        && err.includes("docs/EXEC-HOST-TOOLS.md")),
    );
    assert.ok(!result.execHostTools.bound.includes("read"));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditConnectionFetch accepts the current host: plain membership dispatch, prefix route, type-only union", () => {
  const fixture = createFixture();
  try {
    const result = auditConnectionFetch(fixture.upstream);
    assert.deepEqual(result.errors, []);
    assert.match(result.dispatch, /\.methods\.has\(/u);
    assert.deepEqual(result.typedMethods, ["GET", "HEAD", "POST"]);
    const full = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(full.ok, true, full.errors.join("\n"));
    assert.deepEqual(full.connectionFetch.typedMethods, ["GET", "HEAD", "POST"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditConnectionFetch goes red when the host enforces the method union at runtime", () => {
  // The clear action is a DELETE, which the union does not list. A value
  // position is how enforcement would be written; the type-only references in
  // the fixture above (a type annotation and an `import type` specifier) pass.
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, CONNECTION_SOURCES.rpcHost),
      [
        "import { ConnectionFetchMethod } from './rpc';",
        "const KNOWN: readonly ConnectionFetchMethod[] = ['GET', 'HEAD', 'POST'];",
        "export function assertFetchRoute(route: { methods: string[] }): void {",
        "  if (!KNOWN.includes(route.methods[0] as ConnectionFetchMethod)) throw new Error('bad method');",
        "}",
        "export function dispatch(route: { methods: Set<string> } | undefined, request: Request) {",
        "  if (route?.methods.has(request.method)) return route;",
        "}",
        "",
      ].join("\n"),
    );
  });
  try {
    const result = auditConnectionFetch(fixture.upstream);
    assert.ok(result.errors.some((err) => err.includes("allow-list") && err.includes("DELETE")), result.errors.join("\n"));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditConnectionFetch goes red when dispatch or the prefix route changes", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(join(upstream, CONNECTION_SOURCES.rpcHost), "export const dispatch = (method: string) => method === 'GET' || method === 'POST';\n");
    writeFileSync(join(upstream, CONNECTION_SOURCES.index), "export const route = { kind: 'exact', path: '/api' };\n");
  });
  try {
    const result = auditConnectionFetch(fixture.upstream);
    assert.ok(result.errors.some((err) => err.includes("plain method membership")), result.errors.join("\n"));
    assert.ok(result.errors.some((err) => err.includes("prefix route")), result.errors.join("\n"));
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("audits 10–13 accept the current seams on a conforming upstream", () => {
  const fixture = createFixture();
  try {
    assert.deepEqual(auditSessionCreateSeam(fixture.upstream), { errors: [], requestFields: ["cwd", "agentPreset"] });
    const scrub = auditEnvScrubMirror(fixture.upstream, fixture.plugin);
    assert.deepEqual(scrub.errors, []);
    assert.equal(scrub.mirror?.fold, "toUpperCase");
    assert.deepEqual(auditExecHostSelection(fixture.upstream), { errors: [], shape: "currentHost" });
    assert.deepEqual(auditFileReferenceContract(fixture.upstream), { errors: [], configKeys: [...FILE_REFERENCE_CONFIG_KEYS] });
    const full = runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true });
    assert.equal(full.ok, true, full.errors.join("\n"));
    assert.deepEqual(full.sessionCreateSeam.requestFields, ["cwd", "agentPreset"]);
    assert.equal(full.execHostSelection.shape, "currentHost");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditSessionCreateSeam goes red when the createSession frame or the facade changes", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, SESSION_CREATE_SOURCES.agent),
      [
        "export interface ApiSessionCreateRequest { readonly cwd: string }",
        "export class ApiSessionAgentController {",
        "  async createSession(cwd: string, agentPreset?: string): Promise<ApiSessionCreated> { return this.created(cwd) }",
        "}",
        "",
      ].join("\n"),
    );
    writeFileSync(join(upstream, SESSION_CREATE_SOURCES.index), "export class SessionController { sessions = new SessionList(ctx) }\n");
  });
  try {
    const result = auditSessionCreateSeam(fixture.upstream);
    assert.ok(result.errors.some((err) => err.includes("frame changed")), result.errors.join("\n"));
    assert.ok(result.errors.some((err) => err.includes("no longer names `agentPreset`")), result.errors.join("\n"));
    assert.ok(result.errors.some((err) => err.includes("ApiSessionAgentController")), result.errors.join("\n"));
    assert.equal(runAudit({ upstreamDir: fixture.upstream, pluginRoot: fixture.plugin, strictUpgrades: true }).ok, false);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditEnvScrubMirror goes red when the plugin copy stops folding case or the host widens its pattern", () => {
  const caseSensitive = createFixture(({ plugin }) => {
    writeFileSync(
      join(plugin, ENV_SCRUB_MIRROR),
      [
        "export function launchEnvironment(env = process.env) {",
        "  for (const [key, value] of Object.entries(env)) {",
        '    if (/KEY|PASSWORD|SECRET|TOKEN/i.test(key) || key.startsWith("DSH_")) continue;',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });
  try {
    const result = auditEnvScrubMirror(caseSensitive.upstream, caseSensitive.plugin);
    assert.ok(result.errors.some((err) => err.includes("does not fold case")), result.errors.join("\n"));
    assert.equal(result.mirror?.fold, undefined);
  } finally {
    rmSync(caseSensitive.root, { recursive: true, force: true });
  }

  const widened = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, ENV_SCRUB_SOURCES.index),
      "export const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN|CREDENTIAL/i\nexport const scrub = key => !SENSITIVE_ENV_PATTERN.test(key) && !key.toUpperCase().startsWith(DSH_ENV_PREFIX)\n",
    );
  });
  try {
    const result = auditEnvScrubMirror(widened.upstream, widened.plugin);
    assert.ok(result.errors.some((err) => err.includes("CREDENTIAL") && err.includes("keeps a name the host would drop")), result.errors.join("\n"));
  } finally {
    rmSync(widened.root, { recursive: true, force: true });
  }
});

test("auditExecHostSelection goes red when execHostPolicy.currentHost is missing", () => {
  const missing = createFixture(({ upstream }) => {
    writeFileSync(join(upstream, EXEC_HOST_SELECTION_SOURCES.policyService), "export class ExecHostPolicyService { allowedHosts(session: Session) { return [] } }\n");
  });
  try {
    const result = auditExecHostSelection(missing.upstream);
    assert.equal(result.shape, undefined);
    assert.ok(result.errors.some((err) => err.includes("ctx.execHostPolicy.currentHost(session)") && err.includes("no longer exists")), result.errors.join("\n"));
    assert.equal(runAudit({ upstreamDir: missing.upstream, pluginRoot: missing.plugin, strictUpgrades: true }).ok, false);
  } finally {
    rmSync(missing.root, { recursive: true, force: true });
  }
});

test("auditFileReferenceContract goes red when the base class seals list or drops a config key", () => {
  const fixture = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, FILE_REFERENCE_SOURCES.index),
      [
        "export class LocalFileReferenceService extends FileReferenceService {",
        "  static Config = Schema.object({ maxResults: Schema.number() })",
        "  private async list(agent: ReferenceAgent, query: string, signal: AbortSignal) { return [] }",
        "}",
        "",
      ].join("\n"),
    );
  });
  try {
    const result = auditFileReferenceContract(fixture.upstream);
    assert.ok(result.errors.some((err) => err.includes("no longer an async override")), result.errors.join("\n"));
    assert.ok(result.errors.some((err) => err.includes("`maxEntries`")), result.errors.join("\n"));
    assert.ok(result.errors.some((err) => err.includes("`excludedDirectories`")), result.errors.join("\n"));
    assert.deepEqual(result.configKeys, ["maxResults"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("auditRemoteWorkspaceContract checks the marker/policy/files contract and reports drift", () => {
  const modern = createFixture();
  try {
    assert.deepEqual(auditRemoteWorkspaceContract(modern.upstream), { errors: [], execHostFiles: true });
    const drifted = createFixture(({ upstream }) => {
      for (const relative of Object.values(REMOTE_WORKSPACE_CONTRACT_SOURCES)) {
        mkdirSync(dirname(join(upstream, relative)), { recursive: true });
      }
      writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.clientIndex), "const Config = z.object({ workspaces: z.string() })\n");
      writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.workspaces), [
        "export interface RemoteWorkspace { readonly host: string; readonly cwd: string }",
        "const id = createHash('sha256').update(value).digest('hex').slice(0, 12)",
        "const marker = join(root, `${id}.json`)",
        "const path = join(root, id)",
      ].join("\n"));
      writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.policyService), "class Policy { currentHost(session: Session) {} }\n");
      writeFileSync(join(upstream, REMOTE_WORKSPACE_CONTRACT_SOURCES.files), "export class OtherFiles {}\n");
    });
    try {
      const result = auditRemoteWorkspaceContract(drifted.upstream);
      assert.equal(result.execHostFiles, false);
      assert.ok(result.errors.some((error) => error.includes("Config.workspaces")), result.errors.join("\n"));
      assert.ok(result.errors.some((error) => error.includes("marker field directory")), result.errors.join("\n"));
      assert.ok(result.errors.some((error) => error.includes("marker id length 16")), result.errors.join("\n"));
      assert.ok(result.errors.some((error) => error.includes("setAllowedHosts")), result.errors.join("\n"));
      assert.ok(result.errors.some((error) => error.includes("ExecHostFiles.files")), result.errors.join("\n"));
    } finally {
      rmSync(drifted.root, { recursive: true, force: true });
    }
  } finally {
    rmSync(modern.root, { recursive: true, force: true });
  }
});

test("auditWorkspaceFilesContract accepts the 0.4.0-alpha.2 shape and reports drift", () => {
  const valid = createFixture();
  try {
    assert.deepEqual(auditWorkspaceFilesContract(valid.upstream), {
      errors: [],
      methods: [...WORKSPACE_FILES_METHODS],
    });
  } finally {
    rmSync(valid.root, { recursive: true, force: true });
  }
  const drifted = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.types),
      "export interface WorkspaceLocation {\n  readonly path: string\n}\n",
    );
    writeFileSync(
      join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.index),
      [
        "@Remote async read(scope: WorkspaceFileScope, path: string) {}",
        "@Remote async readBytes(scope: WorkspaceFileScope, location: WorkspaceLocation) {}",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.scopeAuth),
      "export interface WorkspaceFileScope {\n  readonly workspaceRoot: string\n}\n",
    );
    writeFileSync(
      join(upstream, WORKSPACE_FILES_CONTRACT_SOURCES.fileAddress),
      "export function sessionFileAddress(sessionId: string, path: string): string { return path }\n",
    );
  });
  try {
    const result = auditWorkspaceFilesContract(drifted.upstream);
    assert.ok(result.errors.some((error) => error.includes("WorkspaceLocation")), result.errors.join("\n"));
    assert.ok(result.errors.some((error) => error.includes("@Remote read")), result.errors.join("\n"));
    assert.ok(result.errors.some((error) => error.includes("@Remote search")), result.errors.join("\n"));
    assert.ok(result.errors.some((error) => error.includes("readonly roots")), result.errors.join("\n"));
    assert.ok(result.errors.some((error) => error.includes("?host=")), result.errors.join("\n"));
  } finally {
    rmSync(drifted.root, { recursive: true, force: true });
  }
});

test("auditPtcRuntimeContract accepts the pinned shape and reports drift", () => {
  const valid = createFixture();
  try {
    const res = auditPtcRuntimeContract(valid.upstream, valid.plugin);
    assert.deepEqual(res.errors, []);
  } finally {
    rmSync(valid.root, { recursive: true, force: true });
  }
  const drifted = createFixture(({ upstream }) => {
    const node = join(upstream, "packages", "ptc-runtime", "ptc-runtime-node");
    writeFileSync(join(node, "package.json"), JSON.stringify({ exports: { "./process": "./lib/other.js" } }));
    writeFileSync(join(node, "src", "index.ts"), "export class NodePtcRuntime { static inject = ['fs']; resolve() {} }\n");
    writeFileSync(join(node, "src", "launch.ts"), "export type LaunchConfig = { kind: 'node' };\n");
    writeFileSync(join(node, "src", "process-entry.ts"), "void 0;\n");
    writeFileSync(join(upstream, "packages", "subprocess", "subprocess", "src", "control.ts"), "export const SUBPROCESS_CONTROL_FD = 3;\nexport const SUBPROCESS_CONTROL_ENV = 'X';\n");
    writeFileSync(join(upstream, "packages", "core", "tool-registry-ptc", "src", "index.ts"), "export const x = 1;\n");
  });
  try {
    const res = auditPtcRuntimeContract(drifted.upstream, drifted.plugin);
    const text = res.errors.join("\n");
    assert.match(text, /\.\/process/u);
    assert.match(text, /static inject missing 'subprocess'/u);
    assert.match(text, /missing method run\(/u);
    assert.match(text, /bootstrapPath/u);
    assert.match(text, /openInheritedControlChannel or runNodeMain/u);
    assert.match(text, /SUBPROCESS_CONTROL_FD is no longer 7/u);
    assert.match(text, /SUBPROCESS_CONTROL_ENV/u);
    assert.match(text, /host: 'bound'/u);
  } finally {
    rmSync(drifted.root, { recursive: true, force: true });
  }
});

test("auditFsWriteOptionsContract, auditAgentPresetSelectContract, auditOfficeKitRenderContract, and auditOfficePreviewOpenContract detect drift", () => {
  const valid = createFixture();
  try {
    assert.deepEqual(auditFsWriteOptionsContract(valid.upstream), { errors: [], methods: ["writeText", "writeBytes"] });
    assert.deepEqual(auditAgentPresetSelectContract(valid.upstream), { errors: [], hasSelect: true });
    assert.deepEqual(auditOfficeKitRenderContract(valid.upstream), { errors: [], hasRender: true });
    assert.deepEqual(auditOfficePreviewOpenContract(valid.upstream), { errors: [], hasOpen: true });
  } finally {
    rmSync(valid.root, { recursive: true, force: true });
  }
  const drifted = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, "packages", "fs", "fs", "src", "index.ts"),
      "export abstract class FileSystem { abstract writeText(target: FsTarget, content: string, expected?: FsWriteIntent): Promise<FsWriteOutcome> }\n",
    );
    writeFileSync(
      join(upstream, "packages", "preset", "agent-preset-registry", "src", "index.ts"),
      "export class AgentPresetRegistry { async recompose(ctx: Context, id: string): Promise<void> {} }\n",
    );
    writeFileSync(
      join(upstream, "packages", "document", "office-kit", "src", "index.ts"),
      "export class OfficeKit { @Remote async render(scope: WorkspaceFileScope, path: string): Promise<void> {} }\n",
    );
    writeFileSync(
      join(upstream, "packages", "experimental", "client-ui-office-frame-forwarding", "src", "index.ts"),
      "export default class OfficePreview { @Remote open(scope: WorkspaceFileScope, path: string): void {} }\n",
    );
    writeFileSync(
      join(upstream, "packages", "experimental", "client-ui-office-frame-forwarding", "src", "types.ts"),
      "export interface OfficeOpenRequest { readonly address: string }\n",
    );
  });
  try {
    const fsRes = auditFsWriteOptionsContract(drifted.upstream);
    assert.ok(fsRes.errors.some((e) => e.includes("FsWriteOptions")));
    assert.ok(fsRes.errors.some((e) => e.includes("writeText")));
    assert.ok(fsRes.errors.some((e) => e.includes("writeBytes")));

    const selectRes = auditAgentPresetSelectContract(drifted.upstream);
    assert.equal(selectRes.hasSelect, false);
    assert.ok(selectRes.errors.some((e) => e.includes("select")));
    assert.ok(selectRes.errors.some((e) => e.includes("recompose")));

    const officeRes = auditOfficeKitRenderContract(drifted.upstream);
    assert.equal(officeRes.hasRender, false);
    assert.ok(officeRes.errors.some((e) => e.includes("WorkspaceLocation")));

    const previewRes = auditOfficePreviewOpenContract(drifted.upstream);
    assert.equal(previewRes.hasOpen, false);
    assert.ok(previewRes.errors.some((e) => e.includes("OfficeOpenRequest")));
    assert.ok(previewRes.errors.some((e) => e.includes("readonly hostId?: string")));
  } finally {
    rmSync(drifted.root, { recursive: true, force: true });
  }
});

test("auditSessionModesContract and auditPermissionConfirmationSlotContract detect drift", () => {
  const valid = createFixture();
  try {
    assert.deepEqual(auditSessionModesContract(valid.upstream, valid.plugin), { errors: [], checked: true });
    assert.deepEqual(auditPermissionConfirmationSlotContract(valid.upstream), { errors: [], hasSlot: true, autoOwned: true });
  } finally {
    rmSync(valid.root, { recursive: true, force: true });
  }
  const drifted = createFixture(({ upstream }) => {
    writeFileSync(
      join(upstream, "packages", "preset", "agent-preset-registry", "src", "display.ts"),
      "export const PRESET_AVAILABILITIES = ['legacy'] as const;\n",
    );
    writeFileSync(
      join(upstream, "packages", "preset", "agent-preset-registry", "src", "session.ts"),
      "export const otherProjection = {};\n",
    );
    writeFileSync(
      join(upstream, "packages", "client", "ui-permission-presets", "src", "client", "PermissionConfirmationHost.tsx"),
      "interface SlotMap { 'permission.confirmation.content': { kind: 'single'; scope: 'root' } }\n",
    );
    writeFileSync(
      join(upstream, "packages", "experimental", "auto-review", "src", "client", "index.ts"),
      "ctx.slots.register({ name: 'other.slot', key: 'x' }, AutoConfirmation);\n",
    );
  });
  try {
    const modeRes = auditSessionModesContract(drifted.upstream, drifted.plugin);
    assert.equal(modeRes.checked, false);
    assert.ok(modeRes.errors.some((e) => e.includes("PRESET_AVAILABILITIES")));
    assert.ok(modeRes.errors.some((e) => e.includes("agentPresetSelectable")));

    const permRes = auditPermissionConfirmationSlotContract(drifted.upstream);
    assert.equal(permRes.hasSlot, false);
    assert.equal(permRes.autoOwned, false);
    assert.ok(permRes.errors.some((e) => e.includes("permission.confirmation.content")));
    assert.ok(permRes.errors.some((e) => e.includes("AUTO_PRESET")));
  } finally {
    rmSync(drifted.root, { recursive: true, force: true });
  }
});
