# 旧会话模式修复与类型提示 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让无效旧会话在打开/解析时自动修复到可运行模式（保留 header、ID、标题和历史），并在会话头、会话行、新建会话工作区控件、WSL 环境面板和当前会话 banner 上显示完整模式、迁移状态与 A/B 不匹配。

**Architecture:** Host 新增 `sessionModes` 服务和 `wsl-session-modes` 行：读取 Host 的 session/workspace projection 与现有 migration journal，按纯策略模块分类；在真实 session-controller 的 `presetForObservation` 组装缝上选择目标 preset，再由 `resolveAgent`/`resolveObservedAgent` 包装器把转换落成正常的 `agent-preset/selected` 事件和审计记录。Client 读取 `GET /api/wsl-env/session-modes` 的共享快照，不自行推导模式；当前会话打开时用 `POST /api/wsl-env/session-modes/repair` 触发一次转换。

**Tech Stack:** TypeScript（Host，编译到 `lib/`）、JSDoc JavaScript（Client，esbuild 到 `client.js`）、Cordis 4.2.2-alpha.3、DSH 0.4.0-alpha.1、Node `node:test`、Playwright（浏览器门禁用例）。

对应设计：[session mode repair and indicators design](../specs/2026-12-24-session-mode-repair-and-indicators-design.md)。

实现说明：本计划在 spec 的快照 `repair` 对象上增加 `targetAvailable: boolean`，并在顶层增加 `repairSeam`，这样 Client 只在目标可用且 seam 可用时触发修复，窗口内不会反复请求不可用目标；这与 spec 的“B 不可用/修复失败不阻塞打开”的行为一致，不改变类型或修复范围。修复实现使用 DSH 0.4 实际的 `presetForObservation` 组装缝（与会把目标 preset 写进 observation 的 pre-mount 效果相同，但保留原 resolve 的错误映射）；真实 Host probe 会验证这一 seam。

## Global Constraints

- `engines.dsh` 与所有 `@deepseek-ai/dsh-*` peer 下限保持 `>=0.4.0-alpha.1`；开发依赖精确到 `0.4.0-alpha.1`，Cordis 为 `4.2.2-alpha.3`。
- 禁止手改 `lib/`、`client.js`；修改 `src/` 或 `client/` 后运行 `pnpm run build`，最终运行 `pnpm run build && pnpm test`。
- 新 Host 行必须声明 `inject` 或用 `ctx.get` 取服务；Cordis 4.2.2 对未声明的属性读取会抛错。
- 修复只追加正常的 `agent-preset/selected` 事件，不重写 session header、原始日志、会话 ID、标题或 cwd。
- 只对策略判定的无效已知模式做修复；有效 A/B、自定义 preset、运行中的 turn、显式批准的 `windowsWorkspaces` / `wslWindowsWorkspaces` 不改写。
- 快照/分类绝不触发修复；只有当前打开的会话、resolve/prompt 路径或显式 repair 路由修复，不做列表批量转换。
- `repairLegacySessions`（默认 `true`）是自动修复 kill switch；关闭时只显示待修复类型。
- 不新增运行时依赖；使用已有 DSH/Cordis 能力；需要 Node 内建模块时只使用内建能力（如 `node:async_hooks`、`node:crypto`）。
- 访问策略必须与 `auto-preset` 共用同一份 `windowsWorkspaces`/`wslWindowsWorkspaces`；不能复制列表读取逻辑。
- 新增路由沿用现有 `connection.fetch.register` owner 认证方式；路由不可用时 Client 显示可重试的“模式不可用”，不影响会话打开。
- Client 只支持 en/zh 文案，其他 locale 沿用现有英文回退。
- 文档先中文再对齐英文；`enforcement: "partial"` 与文件失败关闭 `FS_IO_ERROR` 不变。
- 每个任务先写失败测试，再实现，最后提交；提交只包含该任务的文件。
- 真实 Host probe 在进入 Client 大改之前完成；若 seam 无法按计划工作，先回报并调整，不把未验证的包装当成功。

---

### Task 1: 纯模式策略与类型分类

**Files:**
- Create: `src/session-mode-policy.ts`
- Test: `test/session-mode-policy.test.mjs`

**Interfaces:**
- Consumes: `src/paths.ts` 的 `isWslUnc`、`src/preset-choice.ts` 的 `isWindowsAccessWorkspace`。
- Produces: `WSL_EXEC_HOST_PRESET`、`ModeAccessPolicy`、`SessionMode`、`WorkspaceMode`、`RepairTarget`、`WorkspaceTag`、`MigrationState`、`SessionModeDecision`、`WorkspaceModeDecision`、`isBPlaceholderPath`、`classifySessionMode`、`classifyWorkspaceMode`、`workspaceMigrationState`、`isModeMismatch`、`targetPresetId`。

- [ ] **Step 1: 写失败测试**

`test/session-mode-policy.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import {
  WSL_EXEC_HOST_PRESET,
  classifySessionMode,
  classifyWorkspaceMode,
  isBPlaceholderPath,
  isModeMismatch,
  targetPresetId,
  workspaceMigrationState,
} from "../lib/session-mode-policy.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const B = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";
const WIN = "C:\\Users\\you\\proj";
const ACCESS = {
  windowsWorkspaces: [],
  wslWindowsWorkspaces: [],
  wslPresetId: "wsl",
  wslExecHostPresetId: "wsl-exec-host",
  hostPresetId: "standard",
};

test("B placeholder detection covers the official and legacy stores", () => {
  assert.equal(isBPlaceholderPath(B), true);
  assert.equal(isBPlaceholderPath("C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\project"), true);
  assert.equal(isBPlaceholderPath(UNC), false);
  assert.equal(isBPlaceholderPath(WIN), false);
});

test("legacy host sessions on WSL and B paths get the right repair target", () => {
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "standard", access: ACCESS }), {
    type: "legacy-wsl-a", repairNeeded: true, repairTarget: "wsl-a",
  });
  assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: "standard", access: ACCESS }), {
    type: "legacy-wsl-b", repairNeeded: true, repairTarget: "wsl-b",
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl", access: ACCESS }), {
    type: "wsl-a", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: "wsl-exec-host", access: ACCESS }), {
    type: "wsl-b", repairNeeded: false,
  });
});

test("explicit A/B on the wrong cwd is invalid and is not mistaken for a valid mode", () => {
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl-exec-host", access: ACCESS }), {
    type: "invalid", repairNeeded: true, repairTarget: "wsl-a",
  });
  assert.deepEqual(classifySessionMode({ cwd: B, currentPreset: "wsl", access: ACCESS }), {
    type: "invalid", repairNeeded: true, repairTarget: "wsl-b",
  });
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "wsl", access: ACCESS }), {
    type: "invalid", repairNeeded: true, repairTarget: "host",
  });
});

test("access exceptions keep their deliberate modes and targets", () => {
  const windowsAccess = { ...ACCESS, windowsWorkspaces: [UNC] };
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "standard", access: windowsAccess }), {
    type: "windows-access", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl", access: windowsAccess }), {
    type: "wsl-a", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "wsl-exec-host", access: windowsAccess }), {
    type: "invalid", repairNeeded: true, repairTarget: "host",
  });
  const wslConsent = { ...ACCESS, wslWindowsWorkspaces: [WIN] };
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "wsl", access: wslConsent }), {
    type: "wsl-on-windows", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "standard", access: wslConsent }), {
    type: "windows", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: WIN, currentPreset: "wsl-exec-host", access: wslConsent }), {
    type: "invalid", repairNeeded: true, repairTarget: "wsl-a",
  });
});

test("custom presets and unknown cwd are left alone", () => {
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: "my-preset", access: ACCESS }), {
    type: "other", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: "relative/path", currentPreset: "standard", access: ACCESS }), {
    type: "unknown", repairNeeded: false,
  });
  assert.deepEqual(classifySessionMode({ cwd: UNC, currentPreset: undefined, access: ACCESS }), {
    type: "unknown", repairNeeded: false,
  });
});

test("workspace modes carry multi-directory, access, and bundle tags", () => {
  assert.deepEqual(classifyWorkspaceMode([UNC], ACCESS, true), { mode: "wsl-a", tags: [] });
  assert.deepEqual(classifyWorkspaceMode([B], ACCESS, false), {
    mode: "wsl-b", tags: ["bundle-unavailable"],
  });
  assert.deepEqual(classifyWorkspaceMode([UNC, B], ACCESS, true), {
    mode: "mixed", tags: ["multi-directory"],
  });
  const access = { ...ACCESS, windowsWorkspaces: [UNC], wslWindowsWorkspaces: [WIN] };
  assert.deepEqual(classifyWorkspaceMode([UNC], access, true), {
    mode: "wsl-a", tags: ["windows-access"],
  });
  assert.deepEqual(classifyWorkspaceMode([WIN], access, true), {
    mode: "windows", tags: ["wsl-on-windows"],
  });
});

test("migration defaults and A/B mismatch are deterministic", () => {
  assert.equal(workspaceMigrationState("wsl-b", undefined), "not-needed");
  assert.equal(workspaceMigrationState("wsl-a", undefined), "no-record");
  assert.equal(workspaceMigrationState("windows", undefined), "not-applicable");
  assert.equal(workspaceMigrationState("wsl-a", "skipped"), "skipped");
  assert.equal(isModeMismatch("wsl-a", "wsl-b"), true);
  assert.equal(isModeMismatch("wsl-b", "wsl-a"), true);
  assert.equal(isModeMismatch("wsl-a", "wsl-a"), false);
  assert.equal(isModeMismatch("windows-access", "wsl-a"), false);
});

test("targetPresetId maps A/B/host to the configured ids", () => {
  assert.equal(targetPresetId("wsl-a", ACCESS), "wsl");
  assert.equal(targetPresetId("wsl-b", ACCESS), WSL_EXEC_HOST_PRESET);
  assert.equal(targetPresetId("host", ACCESS), "standard");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm run build && node --test test/session-mode-policy.test.mjs`
Expected: FAIL — `lib/session-mode-policy.js` does not exist.

- [ ] **Step 3: 实现策略模块**

`src/session-mode-policy.ts`：

```ts
import type { WorkspaceMigrationEntryState } from "./workspace-migration-state.js";
import { isWslUnc } from "./paths.js";
import { isWindowsAccessWorkspace } from "./preset-choice.js";

export const WSL_EXEC_HOST_PRESET = "wsl-exec-host";

export type WorkspaceMode = "wsl-b" | "wsl-a" | "windows" | "mixed" | "unknown";
export type SessionMode =
  | "wsl-b" | "wsl-a" | "legacy-wsl-a" | "legacy-wsl-b" | "invalid"
  | "windows-access" | "wsl-on-windows" | "windows" | "other" | "unknown";
export type RepairTarget = "wsl-a" | "wsl-b" | "host";
export type WorkspaceTag = "multi-directory" | "windows-access" | "wsl-on-windows" | "bundle-unavailable";
export type MigrationState = WorkspaceMigrationEntryState | "not-needed" | "no-record" | "not-applicable";

export interface ModeAccessPolicy {
  readonly windowsWorkspaces: readonly string[];
  readonly wslWindowsWorkspaces: readonly string[];
  readonly wslPresetId: string;
  readonly wslExecHostPresetId: string;
  readonly hostPresetId?: string;
}

export interface SessionModeDecision {
  readonly type: SessionMode;
  readonly repairNeeded: boolean;
  readonly repairTarget?: RepairTarget;
}

export interface WorkspaceModeDecision {
  readonly mode: WorkspaceMode;
  readonly tags: readonly WorkspaceTag[];
}

type CwdKind = "wsl-unc" | "wsl-unc-windows-access" | "wsl-b" | "windows" | "windows-wsl-approved" | "unknown";
type CurrentMode = "wsl-a" | "wsl-b" | "host" | "other" | "unknown";

const B_PLACEHOLDER_RE = /(?:^|\\)(?:remote-workspaces|data\\client-ui-exec-host\\workspaces)\\[0-9a-f]{16}\\[^\\]+/iu;

function comparablePath(value: string): string {
  return value.trim().replace(/\//g, "\\").replace(/\\+$/u, "").toLowerCase();
}

export function isBPlaceholderPath(cwd: unknown): boolean {
  return typeof cwd === "string" && B_PLACEHOLDER_RE.test(comparablePath(cwd));
}

function isWindowsNativePath(cwd: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(cwd) || /^\\\\[^\\]+\\[^\\]+/u.test(cwd);
}

function cwdKind(cwd: string | undefined, access: ModeAccessPolicy): CwdKind {
  if (typeof cwd !== "string" || cwd.trim() === "") return "unknown";
  if (isBPlaceholderPath(cwd)) return "wsl-b";
  if (isWslUnc(cwd)) {
    return isWindowsAccessWorkspace(cwd, access.windowsWorkspaces) ? "wsl-unc-windows-access" : "wsl-unc";
  }
  if (isWindowsNativePath(cwd)) {
    return isWindowsAccessWorkspace(cwd, access.wslWindowsWorkspaces) ? "windows-wsl-approved" : "windows";
  }
  return "unknown";
}

function modeOfPreset(preset: string | undefined, access: ModeAccessPolicy): CurrentMode {
  if (preset === undefined || preset === "") return "unknown";
  if (preset === access.wslPresetId) return "wsl-a";
  if (preset === access.wslExecHostPresetId) return "wsl-b";
  if (access.hostPresetId !== undefined && preset === access.hostPresetId) return "host";
  return "other";
}

function repair(type: SessionMode, target: RepairTarget): SessionModeDecision {
  return { type, repairNeeded: true, repairTarget: target };
}

function ok(type: SessionMode): SessionModeDecision {
  return { type, repairNeeded: false };
}

export function classifySessionMode(input: {
  cwd: string | undefined;
  currentPreset: string | undefined;
  access: ModeAccessPolicy;
}): SessionModeDecision {
  const kind = cwdKind(input.cwd, input.access);
  const current = modeOfPreset(input.currentPreset, input.access);
  if (current === "other") return ok("other");
  if (current === "unknown" || kind === "unknown") return ok("unknown");
  if (kind === "wsl-b") {
    if (current === "wsl-b") return ok("wsl-b");
    if (current === "host") return repair("legacy-wsl-b", "wsl-b");
    return repair("invalid", "wsl-b");
  }
  if (kind === "wsl-unc") {
    if (current === "wsl-a") return ok("wsl-a");
    if (current === "host") return repair("legacy-wsl-a", "wsl-a");
    return repair("invalid", "wsl-a");
  }
  if (kind === "wsl-unc-windows-access") {
    if (current === "host") return ok("windows-access");
    if (current === "wsl-a") return ok("wsl-a");
    return repair("invalid", "host");
  }
  if (kind === "windows") {
    if (current === "host") return ok("windows");
    return repair("invalid", "host");
  }
  if (current === "host") return ok("windows");
  if (current === "wsl-a") return ok("wsl-on-windows");
  return repair("invalid", "wsl-a");
}

export function classifyWorkspaceMode(
  paths: readonly string[],
  access: ModeAccessPolicy,
  officialBundleAvailable: boolean,
): WorkspaceModeDecision {
  if (paths.length === 0) return { mode: "unknown", tags: [] };
  const kinds = paths.map((path) => {
    if (isBPlaceholderPath(path)) return "wsl-b" as const;
    if (isWslUnc(path)) return "wsl-a" as const;
    if (isWindowsNativePath(path)) return "windows" as const;
    return "unknown" as const;
  });
  const unique = new Set(kinds);
  const mode: WorkspaceMode = unique.size === 1 ? kinds[0]! : "mixed";
  const tags: WorkspaceTag[] = [];
  if (paths.length > 1) tags.push("multi-directory");
  const main = paths[0]!;
  if (isWindowsAccessWorkspace(main, access.windowsWorkspaces)) tags.push("windows-access");
  if (isWindowsAccessWorkspace(main, access.wslWindowsWorkspaces)) tags.push("wsl-on-windows");
  if (mode === "wsl-b" && !officialBundleAvailable) tags.push("bundle-unavailable");
  return { mode, tags };
}

export function workspaceMigrationState(mode: WorkspaceMode, entryState: WorkspaceMigrationEntryState | undefined): MigrationState {
  if (entryState !== undefined) return entryState;
  if (mode === "windows") return "not-applicable";
  if (mode === "wsl-b") return "not-needed";
  return "no-record";
}

export function isModeMismatch(sessionType: SessionMode, workspaceMode: WorkspaceMode): boolean {
  return (sessionType === "wsl-a" && workspaceMode === "wsl-b")
    || (sessionType === "wsl-b" && workspaceMode === "wsl-a");
}

export function targetPresetId(target: RepairTarget, access: ModeAccessPolicy): string | undefined {
  if (target === "wsl-a") return access.wslPresetId;
  if (target === "wsl-b") return access.wslExecHostPresetId;
  return access.hostPresetId;
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm run build && node --test test/session-mode-policy.test.mjs`
Expected: PASS.

- [ ] **Step 5: 提交**

```bash
git add src/session-mode-policy.ts test/session-mode-policy.test.mjs
git commit -m "feat: add pure session mode policy"
```

### Task 2: 会话模式转换审计

**Files:**
- Create: `src/session-modes-state.ts`
- Test: `test/session-modes-state.test.mjs`

**Interfaces:**
- Consumes: 无。
- Produces: `SESSION_MODE_CONVERSION_VERSION`、`SessionModeConversionState`、`SessionModeConversionEntry`、`SessionModeConversionJournal`、`sessionModeConversionPath`、`readSessionModeConversions`、`writeSessionModeConversions`、`recordSessionModeConversion`。

- [ ] **Step 1: 写失败测试**

`test/session-modes-state.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_MODE_CONVERSION_VERSION,
  readSessionModeConversions,
  recordSessionModeConversion,
  sessionModeConversionPath,
  writeSessionModeConversions,
} from "../lib/session-modes-state.js";

test("the audit path is under DSH_HOME data and an empty journal is created on write", () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-state-"));
  try {
    const path = sessionModeConversionPath({ DSH_HOME: root }, "/home/test");
    assert.equal(path, join(root, "data", "dsh-plugin-wsl-env", "session-mode-conversions.json"));
    writeSessionModeConversions(path, { version: SESSION_MODE_CONVERSION_VERSION, entries: {} });
    assert.deepEqual(readSessionModeConversions(path), { version: SESSION_MODE_CONVERSION_VERSION, entries: {} });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record replaces a failed attempt with a successful conversion", () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-state-"));
  try {
    const path = sessionModeConversionPath({ DSH_HOME: root }, "/home/test");
    recordSessionModeConversion(path, {
      sessionId: "s1", fromPreset: "standard", toPreset: "wsl", mode: "wsl-a",
      state: "failed", reason: "busy", updatedAt: "2026-12-24T00:00:00.000Z",
    });
    recordSessionModeConversion(path, {
      sessionId: "s1", fromPreset: "standard", toPreset: "wsl", mode: "wsl-a",
      state: "converted", updatedAt: "2026-12-24T00:00:01.000Z",
    });
    const journal = readSessionModeConversions(path);
    assert.equal(journal.entries.s1.state, "converted");
    assert.equal(journal.entries.s1.fromPreset, "standard");
    assert.equal(journal.entries.s1.updatedAt, "2026-12-24T00:00:01.000Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed or old-version files are ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-state-"));
  try {
    const path = sessionModeConversionPath({ DSH_HOME: root }, "/home/test");
    assert.equal(readSessionModeConversions(path), undefined);
    writeFileSync(path, JSON.stringify({ version: 0, entries: {} }));
    assert.equal(readSessionModeConversions(path), undefined);
    writeFileSync(path, "not json");
    assert.equal(readSessionModeConversions(path), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm run build && node --test test/session-modes-state.test.mjs`
Expected: FAIL — module missing.

- [ ] **Step 3: 实现审计持久化**

`src/session-modes-state.ts`：

```ts
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RepairTarget } from "./session-mode-policy.js";

export const SESSION_MODE_CONVERSION_VERSION = 1;
export type SessionModeConversionState = "converted" | "failed";

export interface SessionModeConversionEntry {
  readonly sessionId: string;
  readonly fromPreset?: string;
  readonly toPreset: string;
  readonly mode: RepairTarget;
  readonly state: SessionModeConversionState;
  readonly reason?: string;
  readonly updatedAt: string;
}

export interface SessionModeConversionJournal {
  readonly version: number;
  readonly entries: Readonly<Record<string, SessionModeConversionEntry>>;
}

export function sessionModeConversionPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
  return join(dshHome, "data", "dsh-plugin-wsl-env", "session-mode-conversions.json");
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

export function readSessionModeConversions(path: string): SessionModeConversionJournal | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<SessionModeConversionJournal>;
    if (parsed.version !== SESSION_MODE_CONVERSION_VERSION) return undefined;
    if (parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return undefined;
    return parsed as SessionModeConversionJournal;
  } catch {
    return undefined;
  }
}

export function writeSessionModeConversions(path: string, journal: SessionModeConversionJournal): void {
  atomicWriteJson(path, journal);
}

export function recordSessionModeConversion(path: string, entry: SessionModeConversionEntry): void {
  const current = readSessionModeConversions(path) ?? { version: SESSION_MODE_CONVERSION_VERSION, entries: {} };
  const entries = { ...current.entries, [entry.sessionId]: entry };
  writeSessionModeConversions(path, { version: SESSION_MODE_CONVERSION_VERSION, entries });
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm run build && node --test test/session-modes-state.test.mjs`
Expected: PASS.

- [ ] **Step 5: 提交**

```bash
git add src/session-modes-state.ts test/session-modes-state.test.mjs
git commit -m "feat: persist session mode conversion audit"
```

### Task 3: 共享访问策略服务

**Files:**
- Modify: `src/auto-preset.ts` (provide `wslAccessPolicy`; expose current lists and preset ids)
- Test: `test/auto-preset.test.mjs` (extend fake context and add one access-policy case)

**Interfaces:**
- Consumes: existing `windowsAccessList`, `hostPresetId`, `defaultPresetId`, `target`, and `config` in auto-preset.
- Produces: Cordis service `wslAccessPolicy` with:
  - `windowsWorkspaces(): readonly string[]`
  - `wslWindowsWorkspaces(): readonly string[]`
  - `wslPresetId(): string`
  - `hostPresetId(): string | undefined`

- [ ] **Step 1: 给 fake context 加 `provide` 并写失败用例**

在 `test/auto-preset.test.mjs` 的 `fakeCtx` 里，增加 `provided` 和服务挂载：

```js
const provided = {};
const originalCtx = { ...ctx, provide: (/** @type {string} */ name, /** @type {unknown} */ value) => { provided[name] = value; } };
return { ctx: originalCtx, provided, /* 现有返回值 */ };
```

在文件下方加一个用例（使用现有 `fakeCtx` 和 `apply`）：

```js
test("auto-preset provides the shared access-policy service with current lists", async () => {
  const windows = ["C:\\Users\\you\\win"];
  const approved = ["C:\\Users\\you\\approved"];
  const { ctx, provided } = fakeCtx({ controller: {}, defaultId: "standard" });
  await apply(ctx, {
    preset: "wsl",
    windowsWorkspaces: windows,
    wslWindowsWorkspaces: approved,
  });
  assert.deepEqual(provided.wslAccessPolicy.windowsWorkspaces(), windows);
  assert.deepEqual(provided.wslAccessPolicy.wslWindowsWorkspaces(), approved);
  assert.equal(provided.wslAccessPolicy.wslPresetId(), "wsl");
  assert.equal(provided.wslAccessPolicy.hostPresetId(), "standard");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm run build && node --test test/auto-preset.test.mjs`
Expected: FAIL — `ctx.provide` is undefined / no service provided.

- [ ] **Step 3: 在 auto-preset 中提供服务**

在 `src/auto-preset.ts` 的 `AutoPresetContext` 类型上补 `provide`（如果现有 Cordis Context 类型不能直接认出服务名）：

```ts
  provide: (name: string, service: unknown) => unknown,
```

在 `apply` 中、`target` 和访问列表函数可用之后，加入：

```ts
  ctx.provide("wslAccessPolicy", {
    windowsWorkspaces: () => windowsAccessList(config.windowsWorkspaces),
    wslWindowsWorkspaces: () => windowsAccessList(config.wslWindowsWorkspaces),
    wslPresetId: () => target,
    hostPresetId: () => hostPresetId(ctx, target, defaultPresetId(ctx)),
  });
```

保证读取 `windowsWorkspaces`/`wslWindowsWorkspaces` 时每次调用都取当前 volatile 配置，不缓存成启动时数组。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm run build && node --test test/auto-preset.test.mjs`
Expected: PASS（包括原有 auto-preset 用例）。

- [ ] **Step 5: 提交**

```bash
git add src/auto-preset.ts test/auto-preset.test.mjs
git commit -m "feat: share auto-preset access policy with session modes"
```

---

### Task 4: 模式快照服务与 GET 路由

**Files:**
- Create: `src/session-modes.ts`
- Create: `src/session-modes-route.ts`
- Modify: `package.json` (exports)、`cordis.patch.yml` (两行服务/路由)
- Test: `test/session-modes.test.mjs`、`test/session-modes-route.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `classifySessionMode`/`classifyWorkspaceMode`/`workspaceMigrationState`/`isModeMismatch`/`targetPresetId`/`isBPlaceholderPath`，Task 2 的审计读取，现有 `workspaceMigration` 服务、`workspaceRegistry`、`sessionController`、`sessionQuery`、`agentPresets`。
- Produces: `SessionModesService`（本任务只有 `snapshot()`）、`SessionModesSnapshot`、`SessionModesConfig`、`SessionModesServiceOptions`；`createSessionModesHandlers(lookup)` 的 `get()`（后续任务补 `repair()`）；路由 `GET /api/wsl-env/session-modes`。

- [ ] **Step 1: 写失败测试**

`test/session-modes.test.mjs`（最小真实分类用例；`SessionModesService` 用 fake `ctx`，不启动 Cordis）：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionModesService } from "../lib/session-modes.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
const B = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\project";

const summary = (sessionId, cwd, agentPreset) => ({
  sessionId, cwd, projections: { values: { agentPreset } },
});

const harness = ({ officialBundleAvailable = true, autoRepair = true, access = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "session-modes-service-"));
  const auditPath = join(root, "data", "session-modes.json");
  const accessPolicy = access
    ? {
      windowsWorkspaces: () => [],
      wslWindowsWorkspaces: () => [],
      wslPresetId: () => "wsl",
      hostPresetId: () => "standard",
    }
    : undefined;
  const services = {
    workspaceRegistry: {
      list: () => [
        { id: "ws-b", title: "B project", defaultEnvironmentId: "env-b", sessionIds: ["legacy", "mismatch", "valid-b"] },
        { id: "ws-a", title: "A project", defaultEnvironmentId: "env-a", sessionIds: ["valid-a"] },
      ],
      environments: {
        get: (id) => (id === "env-b"
          ? { resources: [{ path: B }] }
          : id === "env-a" ? { resources: [{ path: UNC }] } : undefined),
      },
    },
    workspaceMigration: {
      status: () => ({
        officialBundleAvailable,
        journal: { entries: { "ws-b": { state: "migrated", reason: "migrated at 2026-12-01" } } },
      }),
    },
    sessionController: {
      list: async () => ({ items: [
        summary("legacy", B, "standard"),
        summary("mismatch", B, "wsl"),
        summary("valid-b", B, "wsl-exec-host"),
        summary("valid-a", UNC, "wsl"),
      ] }),
    },
    sessionQuery: {
      listSessions: async () => [
        { header: { id: "legacy", cwd: B, agentPreset: "standard" } },
        { header: { id: "mismatch", cwd: B, agentPreset: "standard" } },
        { header: { id: "valid-b", cwd: B, agentPreset: "wsl-exec-host" } },
        { header: { id: "valid-a", cwd: UNC, agentPreset: "wsl" } },
      ],
    },
    agentPresets: {
      defaultId: "standard",
      resolve: async (id) => ({ id }),
    },
    ...(accessPolicy === undefined ? {} : { wslAccessPolicy: accessPolicy }),
  };
  const ctx = { get: (name) => services[name], logger: { warn: () => {} } };
  const service = new SessionModesService(ctx, { repairLegacySessions: autoRepair }, {
    auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  return { service, root };
};

test("snapshot classifies legacy B, valid B/A and A-in-B mismatch without repairing", async () => {
  const { service, root } = harness();
  try {
    const snapshot = await service.snapshot();
    const byId = Object.fromEntries(snapshot.sessions.map((entry) => [entry.sessionId, entry]));
    assert.equal(byId.legacy.type, "legacy-wsl-b");
    assert.equal(byId.legacy.repair.needed, true);
    assert.equal(byId.legacy.repair.target, "wsl-b");
    assert.equal(byId.legacy.repair.targetAvailable, true);
    assert.equal(byId.legacy.repair.state, "pending");
    assert.equal(byId.legacy.repair.from, "standard");
    assert.equal(byId.validB.repair.state, "none");
    assert.equal(byId.mismatch.mismatch, true, "a valid A session in a B workspace is mismatch");
    assert.equal(byId.validA.mismatch, false);
    const wsB = snapshot.workspaces.find((entry) => entry.workspaceId === "ws-b");
    assert.equal(wsB.mode, "wsl-b");
    assert.deepEqual(wsB.tags, []);
    assert.equal(wsB.migration.state, "migrated");
    assert.equal(wsB.sessionCount, 3);
    assert.equal(snapshot.sessions.some((entry) => entry.repair.state === "converted"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing official bundle marks the B target unavailable, not a silent conversion", async () => {
  const { service, root } = harness({ officialBundleAvailable: false });
  try {
    const snapshot = await service.snapshot();
    const legacy = snapshot.sessions.find((entry) => entry.sessionId === "legacy");
    assert.equal(legacy.repair.targetAvailable, false);
    assert.equal(legacy.repair.state, "failed");
    assert.equal(legacy.type, "legacy-wsl-b");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the kill switch keeps the classification but does not promise a pending repair", async () => {
  const { service, root } = harness({ autoRepair: false });
  try {
    const snapshot = await service.snapshot();
    const legacy = snapshot.sessions.find((entry) => entry.sessionId === "legacy");
    assert.equal(snapshot.autoRepair, false);
    assert.equal(legacy.repair.needed, true);
    assert.equal(legacy.repair.state, "pending");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing access policy suppresses repair and keeps policyAvailable false", async () => {
  const { service, root } = harness({ access: false });
  try {
    const snapshot = await service.snapshot();
    const legacy = snapshot.sessions.find((entry) => entry.sessionId === "legacy");
    assert.equal(snapshot.policyAvailable, false);
    assert.notEqual(legacy.repair.state, "pending");
    assert.equal(legacy.repair.needed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

`test/session-modes-route.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { apply, createSessionModesHandlers } from "../lib/session-modes-route.js";

const snapshot = {
  version: 1, revision: "r1", generatedAt: "2026-12-24T00:00:00.000Z",
  officialBundleAvailable: true, autoRepair: true, policyAvailable: true,
  workspaces: [], sessions: [],
};

test("GET returns the snapshot and the route registers its path", async () => {
  const handlers = createSessionModesHandlers(() => ({ snapshot: async () => snapshot }));
  const response = await handlers.get();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, ...snapshot });

  const routes = new Map();
  const connection = { fetch: { register: (route) => { routes.set(route.path, route); return () => {}; } } };
  const root = {
    get: (name) => (name === "connection" ? connection : name === "sessionModes" ? { snapshot: async () => snapshot } : undefined),
    inject: (_deps, callback) => callback({ get: (name) => root.get(name), effect: () => () => {} }),
  };
  apply(root);
  assert.equal(routes.has("/api/wsl-env/session-modes"), true);
  const route = routes.get("/api/wsl-env/session-modes");
  const response2 = await route.fetch(new Request("http://localhost/api/wsl-env/session-modes"));
  assert.equal(response2.status, 200);
});

test("an absent service answers 404 instead of throwing", async () => {
  const handlers = createSessionModesHandlers(() => undefined);
  const response = await handlers.get();
  assert.equal(response.status, 404);
  assert.equal((await response.json()).ok, false);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm run build && node --test test/session-modes.test.mjs test/session-modes-route.test.mjs`
Expected: FAIL — modules missing.

- [ ] **Step 3: 实现快照服务**

`src/session-modes.ts`：

```ts
import { createHash } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import {
  WSL_EXEC_HOST_PRESET,
  classifySessionMode,
  classifyWorkspaceMode,
  isBPlaceholderPath,
  isModeMismatch,
  targetPresetId,
  workspaceMigrationState,
  type ModeAccessPolicy,
  type RepairTarget,
  type SessionMode,
  type WorkspaceMode,
  type WorkspaceTag,
} from "./session-mode-policy.js";
import {
  readSessionModeConversions,
  sessionModeConversionPath,
  type SessionModeConversionEntry,
} from "./session-modes-state.js";
import type { WorkspaceMigrationEntryState } from "./workspace-migration-state.js";

export const name = "session-modes";
export const inject = ["workspaceRegistry", "workspaceMigration", "sessionController", "agentPresets", "sessionQuery", "agents"];
export const Config = z.object({ repairLegacySessions: z.boolean().default(true) });

export interface SessionModesConfig {
  readonly repairLegacySessions: boolean;
}

export interface SessionModesSnapshot {
  readonly version: number;
  readonly revision: string;
  readonly generatedAt: string;
  readonly officialBundleAvailable: boolean;
  readonly autoRepair: boolean;
  readonly policyAvailable: boolean;
  readonly workspaces: readonly SessionModesWorkspace[];
  readonly sessions: readonly SessionModesSession[];
}

export interface SessionModesWorkspace {
  readonly workspaceId: string;
  readonly title: string;
  readonly mode: WorkspaceMode;
  readonly tags: readonly WorkspaceTag[];
  readonly migration: { readonly state: string; readonly reason?: string };
  readonly sessionCount: number;
}

export interface SessionModesSession {
  readonly sessionId: string;
  readonly workspaceId?: string;
  readonly workspaceMode?: WorkspaceMode;
  readonly workspaceMigration?: { readonly state: string; readonly reason?: string };
  readonly type: SessionMode;
  readonly preset?: string;
  readonly mismatch: boolean;
  readonly repair: {
    readonly needed: boolean;
    readonly target?: RepairTarget;
    readonly targetAvailable: boolean;
    readonly state: "none" | "pending" | "running" | "converted" | "failed";
    readonly from?: string;
    readonly at?: string;
    readonly reason?: string;
  };
}

export interface SessionModesServiceOptions {
  readonly auditPath?: string;
  readonly now?: () => Date;
  readonly availabilityTtlMs?: number;
}

interface SessionSummaryView {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly projections?: { readonly values?: { readonly agentPreset?: unknown } };
}

interface SessionHeaderView {
  readonly id: string;
  readonly cwd?: string;
  readonly agentPreset?: string;
}

interface SessionRecordView {
  readonly header: SessionHeaderView;
}

interface WorkspaceView {
  readonly id: string;
  readonly title: string;
  readonly defaultEnvironmentId: string;
  readonly sessionIds: readonly string[];
}

interface WorkspaceRegistryView {
  list(): readonly WorkspaceView[];
  environments: { get(id: string): { readonly resources: readonly { readonly path: string }[] } | undefined };
}

interface SessionControllerView {
  list(request: Record<string, never>, signal: AbortSignal): Promise<{ readonly items: readonly SessionSummaryView[] }>;
}

interface SessionQueryView {
  listSessions(signal?: AbortSignal): Promise<readonly SessionRecordView[]>;
}

interface AgentPresetServiceView {
  readonly defaultId?: string;
  resolve?(id?: string): Promise<{ readonly id: string; readonly broken?: unknown }>;
}

interface AccessPolicyView {
  windowsWorkspaces(): readonly string[];
  wslWindowsWorkspaces(): readonly string[];
  wslPresetId(): string;
  hostPresetId(): string | undefined;
}

interface WorkspaceMigrationView {
  status(): {
    readonly officialBundleAvailable?: boolean;
    readonly journal?: { readonly entries?: Readonly<Record<string, { readonly state?: string; readonly reason?: string }>> } | null;
  };
}

interface RemoteAccessView {
  allows?(resource: { readonly kind: "workspace"; readonly id: string }): boolean;
}

export class SessionModesService {
  private readonly auditPath: string;
  private readonly now: () => Date;
  private readonly availabilityTtlMs: number;
  private availableTargets = new Set<RepairTarget>();
  private availabilityAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly ctx: Context,
    private readonly config: SessionModesConfig,
    options: SessionModesServiceOptions = {},
  ) {
    this.auditPath = options.auditPath ?? sessionModeConversionPath();
    this.now = options.now ?? (() => new Date());
    this.availabilityTtlMs = options.availabilityTtlMs ?? 1_000;
  }

  private service<T>(name: string): T | undefined {
    try {
      return this.ctx.get(name) as T | undefined;
    } catch {
      return undefined;
    }
  }

  private access(): { access: ModeAccessPolicy; policyAvailable: boolean } {
    const policy = this.service<AccessPolicyView>("wslAccessPolicy");
    const defaultId = this.service<AgentPresetServiceView>("agentPresets")?.defaultId;
    const wslPresetId = policy?.wslPresetId() ?? "wsl";
    const fallbackHost = typeof defaultId === "string"
      && defaultId !== wslPresetId
      && defaultId !== WSL_EXEC_HOST_PRESET
      ? defaultId
      : "standard";
    return {
      policyAvailable: policy !== undefined,
      access: {
        windowsWorkspaces: policy?.windowsWorkspaces() ?? [],
        wslWindowsWorkspaces: policy?.wslWindowsWorkspaces() ?? [],
        wslPresetId,
        wslExecHostPresetId: WSL_EXEC_HOST_PRESET,
        hostPresetId: policy?.hostPresetId() ?? fallbackHost,
      },
    };
  }

  private bundleAvailable(): boolean {
    try {
      return this.service<WorkspaceMigrationView>("workspaceMigration")?.status().officialBundleAvailable === true;
    } catch {
      return false;
    }
  }

  private async refreshAvailability(): Promise<void> {
    const nowMs = this.now().getTime();
    if (nowMs - this.availabilityAt < this.availabilityTtlMs) return;
    const { access } = this.access();
    const presets = this.service<AgentPresetServiceView>("agentPresets");
    const next = new Set<RepairTarget>();
    if (presets?.resolve !== undefined) {
      const targets: Array<[RepairTarget, string | undefined]> = [
        ["wsl-a", access.wslPresetId],
        ["wsl-b", access.wslExecHostPresetId],
        ["host", access.hostPresetId],
      ];
      for (const [target, id] of targets) {
        if (id === undefined) continue;
        try {
          const resolved = await presets.resolve(id);
          if (resolved?.broken === undefined) next.add(target);
        } catch {
          // an absent preset is not a target
        }
      }
    }
    this.availableTargets = next;
    this.availabilityAt = nowMs;
  }

  private targetAvailable(target: RepairTarget, officialBundleAvailable: boolean): boolean {
    if (target === "wsl-b" && !officialBundleAvailable) return false;
    return this.availableTargets.has(target);
  }

  async snapshot(): Promise<SessionModesSnapshot> {
    const { access, policyAvailable } = this.access();
    const officialBundleAvailable = this.bundleAvailable();
    await this.refreshAvailability();

    const registry = this.service<WorkspaceRegistryView>("workspaceRegistry");
    const migrationStatus = this.service<WorkspaceMigrationView>("workspaceMigration")?.status() ?? {};
    const remoteAccess = this.service<RemoteAccessView>("remoteAccess");
    const journalEntries = migrationStatus.journal?.entries ?? {};
    const accessible = (id: string): boolean => {
      try {
        return remoteAccess?.allows?.({ kind: "workspace", id }) ?? true;
      } catch {
        return true;
      }
    };
    const workspaces: SessionModesWorkspace[] = [];
    const workspaceModes = new Map<string, WorkspaceMode>();
    const workspaceMigrations = new Map<string, { state: string; reason?: string }>();
    const workspaceBySession = new Map<string, string>();
    for (const workspace of registry?.list() ?? []) {
      if (!accessible(workspace.id)) continue;
      const environment = registry?.environments.get(workspace.defaultEnvironmentId);
      const paths = (environment?.resources ?? []).map((resource) => resource.path);
      const decision = classifyWorkspaceMode(paths, access, officialBundleAvailable);
      const entry = journalEntries[workspace.id];
      const state = workspaceMigrationState(
        decision.mode,
        entry?.state as WorkspaceMigrationEntryState | undefined,
      );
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
      for (const sessionId of workspace.sessionIds) workspaceBySession.set(sessionId, workspace.id);
    }

    const signal = new AbortController().signal;
    const controller = this.service<SessionControllerView>("sessionController");
    const query = this.service<SessionQueryView>("sessionQuery");
    const [list, records] = await Promise.all([
      controller?.list({}, signal) ?? Promise.resolve({ items: [] }),
      query?.listSessions(signal) ?? Promise.resolve([]),
    ]);
    const headers = new Map(records.map((record) => [record.header.id, record.header]));
    const conversions = readSessionModeConversions(this.auditPath)?.entries ?? {};
    const defaultId = this.service<AgentPresetServiceView>("agentPresets")?.defaultId;

    const sessions: SessionModesSession[] = list.items.map((item) => {
      const header = headers.get(item.sessionId);
      const cwd = item.cwd ?? header?.cwd;
      const projected = item.projections?.values?.agentPreset;
      const preset = typeof projected === "string"
        ? projected
        : projected === null ? defaultId : header?.agentPreset ?? defaultId;
      let decision = classifySessionMode({ cwd, currentPreset: preset, access });
      if (!policyAvailable
        && (decision.type === "legacy-wsl-a" || (decision.type === "invalid" && !isBPlaceholderPath(cwd)))) {
        decision = { type: "unknown", repairNeeded: false };
      }
      const workspaceId = workspaceBySession.get(item.sessionId);
      const workspaceMode = workspaceId === undefined ? undefined : workspaceModes.get(workspaceId);
      const workspaceMigration = workspaceId === undefined ? undefined : workspaceMigrations.get(workspaceId);
      const audit = conversions[item.sessionId] as SessionModeConversionEntry | undefined;
      const target = decision.repairTarget;
      const targetId = target === undefined ? undefined : targetPresetId(target, access);
      const targetAvailable = target !== undefined && targetId !== undefined
        && this.targetAvailable(target, officialBundleAvailable);
      let repair: SessionModesSession["repair"];
      if (decision.repairNeeded && target !== undefined) {
        if (!targetAvailable) {
          repair = {
            needed: true, target, targetAvailable: false, state: "failed",
            ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
            reason: target === "wsl-b" && !officialBundleAvailable
              ? "B unavailable: official Execution Host bundle is not enabled"
              : `target preset ${String(targetId)} is unavailable`,
          };
        } else if (!this.config.repairLegacySessions) {
          repair = {
            needed: true, target, targetAvailable, state: "pending",
            ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
          };
        } else if (audit?.state === "failed") {
          repair = {
            needed: true, target, targetAvailable, state: "failed",
            from: audit.fromPreset,
            at: audit.updatedAt,
            ...(audit.reason === undefined ? {} : { reason: audit.reason }),
          };
        } else {
          repair = {
            needed: true, target, targetAvailable, state: "pending",
            ...(header?.agentPreset === undefined ? {} : { from: header.agentPreset }),
          };
        }
      } else if (audit?.state === "converted" && audit.toPreset === preset) {
        repair = {
          needed: false, target: audit.mode, targetAvailable: true, state: "converted",
          from: audit.fromPreset, at: audit.updatedAt,
        };
      } else {
        repair = { needed: false, targetAvailable: false, state: "none" };
      }
      return {
        sessionId: item.sessionId,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        ...(workspaceMode === undefined ? {} : { workspaceMode }),
        ...(workspaceMigration === undefined ? {} : { workspaceMigration }),
        type: decision.type,
        ...(preset === undefined ? {} : { preset }),
        mismatch: workspaceMode !== undefined && isModeMismatch(decision.type, workspaceMode),
        repair,
      };
    });

    const revision = createHash("sha256").update(JSON.stringify({
      officialBundleAvailable, autoRepair: this.config.repairLegacySessions, policyAvailable, workspaces, sessions,
    })).digest("hex");
    return {
      version: 1,
      revision,
      generatedAt: this.now().toISOString(),
      officialBundleAvailable,
      autoRepair: this.config.repairLegacySessions,
      policyAvailable,
      workspaces,
      sessions,
    };
  }
}

export function apply(ctx: Context, config: SessionModesConfig): void {
  ctx.provide("sessionModes", new SessionModesService(ctx, config));
}

export interface SessionModesRouteService {
  snapshot(): Promise<SessionModesSnapshot>;
  repairSession?(sessionId: string): Promise<unknown>;
}

```

`src/session-modes-route.ts`：

```ts
/**
 * Authenticated HTTP endpoint for session/workspace mode classification.
 * `GET /api/wsl-env/session-modes` serves the snapshot. The repair POST
 * endpoint is added by the next task.
 *
 * @module dsh-plugin-wsl-env/session-modes-route
 */
import type { SessionModesRouteService } from "./session-modes.js";

export const name = "wsl-session-modes-route";

interface ContextFace {
  get?: (name: string) => unknown;
  inject?: (deps: readonly string[], callback: (scope: ContextFace) => void) => unknown;
  effect?: (callback: () => () => void, label?: string) => unknown;
  connection?: { readonly fetch?: { register?: (route: {
    readonly path: string;
    readonly methods: readonly string[];
    readonly requestBody: "buffered" | "streaming";
    readonly fetch: (request: Request) => Promise<Response>;
  }) => () => Promise<void> | void } };
}

const json = (body: unknown, status = 200): Response => Response.json(body, {
  status,
  headers: { "cache-control": "no-store" },
});

export function createSessionModesHandlers(lookup: () => SessionModesRouteService | undefined) {
  return {
    async get(): Promise<Response> {
      const service = lookup();
      if (service === undefined) {
        return json({ ok: false, error: "session mode classification is unavailable" }, 404);
      }
      try {
        return json({ ok: true, ...await service.snapshot() });
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
      }
    },
  };
}

export function apply(ctx: ContextFace): void {
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection ?? (scope.get?.("connection") as ContextFace["connection"] | undefined);
    if (connection?.fetch === undefined || typeof connection.fetch.register !== "function") return;
    const handlers = createSessionModesHandlers(() => {
      const current = ctx.get?.("sessionModes") ?? scope.get?.("sessionModes");
      return current === undefined || current === null ? undefined : current as SessionModesRouteService;
    });
    const dispose = connection.fetch.register({
      path: "/api/wsl-env/session-modes",
      methods: ["GET"],
      requestBody: "buffered",
      fetch: () => handlers.get(),
    });
    scope.effect?.(() => () => { void dispose(); }, "wsl-session-modes-route");
  });
}
```

`package.json` 的 `exports` 加两项（放在 workspace-migration 附近）：

```json
    "./session-modes": {
      "types": "./lib/session-modes.d.ts",
      "default": "./lib/session-modes.js"
    },
    "./session-modes-route": {
      "types": "./lib/session-modes-route.d.ts",
      "default": "./lib/session-modes-route.js"
    },
```

`cordis.patch.yml` 在 `wsl-workspace-migration-route` 后插入：

```yaml
    - id: wsl-session-modes
      name: 'dsh-plugin-wsl-env/session-modes'
      config:
        repairLegacySessions: true
    # Status endpoint for workspace/session modes; the repair POST is added by
    # the next task. Both endpoints resolve the service lazily.
    - id: wsl-session-modes-route
      name: 'dsh-plugin-wsl-env/session-modes-route'
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm run build && node --test test/session-modes.test.mjs test/session-modes-route.test.mjs`
Expected: PASS.

- [ ] **Step 5: 提交**

```bash
git add src/session-modes.ts src/session-modes-route.ts package.json cordis.patch.yml test/session-modes.test.mjs test/session-modes-route.test.mjs
git commit -m "feat: classify session and workspace modes"
```

---

### Task 5: 旧会话修复 seam、审计与 repair POST

**Files:**
- Create: `src/facade-method-stack.ts`
- Create: `src/session-mode-coordination.ts`
- Create: `src/session-mode-seam.ts`
- Modify: `src/session-modes.ts`
- Modify: `src/session-modes-route.ts`
- Modify: `src/auto-preset.ts`（导入 repair 协调并在 `consider` 顶部跳过正在修复的 session）
- Test: `test/session-modes.test.mjs`（追加 repair 用例）、`test/session-modes-route.test.mjs`（更新 POST 用例）、`test/auto-preset.test.mjs`（marker 用例）

**Interfaces:**
- Consumes: Task 4 的 `SessionModesService`/`createSessionModesHandlers`；`agentPresets.presetForObservation`/`presetForSession`/`composedPreset`/`recompose`；`agents.turnBoundaryOf`；`session.append`。
- Produces: `installFacadeMethodStacked`、`beginSessionRepair`/`endSessionRepair`/`isSessionRepairActive`、`publishSessionModeSeam`/`sessionModeSeam`、`SessionModeRepairError`、`SessionModesService.prepare()`/`dispose()`/`repairSession()`；`POST /api/wsl-env/session-modes/repair`。

- [ ] **Step 1: 先写 repair 失败用例**

在 `test/session-modes.test.mjs` 追加一个 fake facade harness。它让原始 `resolveAgent` 通过被包装的 `presetForObservation` 决定组装 preset，从而验证真正的组装缝，而不是只测 helper：

```js
import { readSessionModeConversions } from "../lib/session-modes-state.js";

const makeRepairHarness = ({ cwd = B, headerPreset = "standard", currentPreset = "standard", autoRepair = true, access = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "session-mode-repair-"));
  const auditPath = join(root, "audit.json");
  const events = [];
  let recorded = currentPreset;
  let composed = currentPreset;
  let live = false;
  let openTurn = false;
  const session = {
    header: { id: "s1", cwd, agentPreset: headerPreset },
    append(type, data) {
      events.push([type, data]);
      if (type === "agent-preset/selected") recorded = data.agentPreset;
    },
  };
  const agent = { id: "s1", ctx: {}, session };
  const facade = {
    presetForObservation(obs) {
      return obs.projections?.values?.agentPreset ?? null;
    },
    async resolveAgent(id) {
      if (id !== "s1") return { error: { code: "session/not-found", message: "not found" } };
      if (live) return { agent };
      const desired = facade.presetForObservation({
        header: session.header,
        projections: { values: { agentPreset: recorded } },
      });
      composed = desired ?? "standard";
      return { agent };
    },
    async resolveObservedAgent(obs) {
      const desired = facade.presetForObservation(obs);
      composed = desired ?? "standard";
      return { agent };
    },
  };
  const services = {
    sessionController: { agents: facade },
    agentPresets: {
      defaultId: "standard",
      resolve: async (id) => ({ id }),
      presetForSession: () => recorded,
      composedPreset: () => composed,
      recompose: async (_ctx, id) => { composed = id; return { id }; },
    },
    agents: {
      get: () => (live ? agent : undefined),
      turnBoundaryOf: () => ({ openTurnStartSeq: openTurn ? 1 : null }),
    },
    workspaceMigration: { status: () => ({ officialBundleAvailable: true, journal: null }) },
    wslAccessPolicy: access
      ? {
        windowsWorkspaces: () => [],
        wslWindowsWorkspaces: () => [],
        wslPresetId: () => "wsl",
        hostPresetId: () => "standard",
      }
      : undefined,
  };
  const ctx = { get: (name) => services[name], logger: { warn: () => {} } };
  const service = new SessionModesService(ctx, { repairLegacySessions: autoRepair }, {
    auditPath,
    now: () => new Date("2026-12-24T00:00:00.000Z"),
    availabilityTtlMs: 0,
  });
  return {
    service, facade, session, events, auditPath, root,
    setLive: (value) => { live = value; },
    setOpenTurn: (value) => { openTurn = value; },
    recorded: () => recorded,
    composed: () => composed,
  };
};

test("a legacy B session composes B before mount and records a normal selection event once", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    const result = await h.facade.resolveAgent("s1");
    assert.equal(result.error, undefined);
    assert.equal(h.session.header.agentPreset, "standard", "header is never rewritten");
    assert.equal(h.recorded(), "wsl-exec-host");
    assert.equal(h.composed(), "wsl-exec-host");
    assert.deepEqual(h.events, [["agent-preset/selected", { agentPreset: "wsl-exec-host" }]]);
    assert.equal(readSessionModeConversions(h.auditPath).entries.s1.state, "converted");
    await h.facade.resolveAgent("s1");
    assert.equal(h.events.length, 1, "a second open is idempotent");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repair is disabled by the kill switch and the seam stays non-destructive", async () => {
  const h = makeRepairHarness({ autoRepair: false });
  try {
    await h.service.prepare();
    await h.facade.resolveAgent("s1");
    assert.equal(h.recorded(), "standard");
    assert.equal(h.events.length, 0);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("a running live agent is not switched mid-turn", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    h.setLive(true);
    h.setOpenTurn(true);
    await h.facade.resolveAgent("s1");
    assert.equal(h.recorded(), "standard");
    assert.equal(h.events.length, 0);
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});

test("repairSession reports a missing session by code and converts a valid one", async () => {
  const h = makeRepairHarness();
  try {
    await h.service.prepare();
    await assert.rejects(
      () => h.service.repairSession("missing"),
      (error) => error instanceof Error && /** @type {any} */ (error).code === "SESSION_NOT_FOUND",
    );
    const outcome = await h.service.repairSession("s1");
    assert.equal(outcome.type, "wsl-b");
    assert.equal(h.recorded(), "wsl-exec-host");
  } finally {
    h.service.dispose();
    rmSync(h.root, { recursive: true, force: true });
  }
});
```

在 `test/session-modes-route.test.mjs` 追加：

```js
import { SessionModeRepairError } from "../lib/session-modes.js";

test("POST repair delegates a valid body and maps stable codes", async () => {
  const service = {
    snapshot: async () => snapshot,
    repairSession: async (sessionId) => {
      if (sessionId === "missing") throw new SessionModeRepairError("SESSION_NOT_FOUND", "not found");
      if (sessionId === "running") throw new SessionModeRepairError("RUNNING", "busy");
      return { repaired: true, type: "wsl-b" };
    },
  };
  const handlers = createSessionModesHandlers(() => service);
  const post = (body) => new Request("http://localhost/api/wsl-env/session-modes/repair", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal((await handlers.repair(post({ sessionId: "s1" }))).status, 200);
  assert.equal((await handlers.repair(post({ sessionId: "missing" }))).status, 404);
  assert.equal((await handlers.repair(post({ sessionId: "running" }))).status, 409);
  assert.equal((await handlers.repair(post({}))).status, 400);
});
```

在 `test/auto-preset.test.mjs` 里补一个协调用例（导入 `beginSessionRepair`/`endSessionRepair`）：

```js
test("auto-preset does not start a second conversion while session-mode repair is active", async () => {
  const { ctx, handlers, switches } = fakeCtx();
  await apply(ctx, { preset: "wsl" });
  beginSessionRepair("s1");
  try {
    handlers["agent/created"]?.({ agent: fakeAgent({ id: "s1", cwd: "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj", agentPreset: "standard" }) });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(switches.length, 0);
  } finally {
    endSessionRepair("s1");
  }
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm run build && node --test test/session-modes.test.mjs test/session-modes-route.test.mjs test/auto-preset.test.mjs`
Expected: FAIL — `prepare()` / `repair()` / `beginSessionRepair` / seam do not exist yet.

- [ ] **Step 3: 抽取通用 method stack 与协调模块**

1. 把 `src/auto-preset.ts` 中的 `installCreateSessionStacked`（连同它需要的 stack entry 类型、`unwrapCordisTarget` 和符号存储）移动到新文件 `src/facade-method-stack.ts`，改为：

```ts
export type StackMethod = (this: unknown, ...args: unknown[]) => unknown;

export function installFacadeMethodStacked(
  facade: object,
  method: string,
  run: (this: unknown, next: StackMethod, args: unknown[]) => unknown,
  onStackChange: (remaining: number) => void,
): (() => void) | undefined;
```

现有实现的内部逻辑保持不变：同一 `facade` 上的同一个 method 共用栈、动态解析下一层 `next`、卸载最后一层时恢复原型/删除自有属性、HMR 跨模块实例共享。`auto-preset.ts` 改为导入它并用 `method = "createSession"`；现有 `cordis-wrap-172` 与 `auto-preset` 测试必须继续通过。

2. 新建 `src/session-mode-coordination.ts`：

```ts
const KEY = Symbol.for("dsh-plugin-wsl-env/sessionModeRepairState");

interface RepairState {
  readonly active: Map<string, number>;
}

const state = (): RepairState => {
  const root = globalThis as Record<symbol, unknown>;
  let current = root[KEY] as RepairState | undefined;
  if (current === undefined) {
    current = { active: new Map() };
    Object.defineProperty(root, KEY, { value: current, configurable: true });
  }
  return current;
};

export function beginSessionRepair(sessionId: string): void {
  const active = state().active;
  active.set(sessionId, (active.get(sessionId) ?? 0) + 1);
}

export function endSessionRepair(sessionId: string): void {
  const active = state().active;
  const next = (active.get(sessionId) ?? 0) - 1;
  if (next > 0) active.set(sessionId, next);
  else active.delete(sessionId);
}

export function isSessionRepairActive(sessionId: string): boolean {
  return (state().active.get(sessionId) ?? 0) > 0;
}
```

3. 新建 `src/session-mode-seam.ts`（与 `auto-preset-seam.ts` 同构）：

```ts
export type SessionModeSeamState = "active" | "inactive" | "unknown";

export interface SessionModeSeam {
  readonly state: SessionModeSeamState;
  readonly method?: string;
  readonly reason: string;
  readonly at: number;
}

let seam: SessionModeSeam = {
  state: "unknown",
  reason: "the session-modes row has not mounted in this process",
  at: 0,
};

export function publishSessionModeSeam(state: SessionModeSeamState, reason: string, method?: string): void {
  seam = { state, reason, at: Date.now(), ...(method === undefined ? {} : { method }) };
}

export function sessionModeSeam(): SessionModeSeam {
  return seam;
}
```

4. 在 `src/auto-preset.ts` 的 `consider` 开头加：

```ts
if (isSessionRepairActive(agent.id)) {
  trace(`  -> skipped: session-mode repair is active for ${agent.id}`);
  return;
}
```

并在文件顶部导入 `isSessionRepairActive`。

- [ ] **Step 4: 在 SessionModesService 上安装 repair seam**

在 `src/session-modes.ts` 顶部补入：

```ts
import { AsyncLocalStorage } from "node:async_hooks";
import { installFacadeMethodStacked, type StackMethod } from "./facade-method-stack.js";
import { beginSessionRepair, endSessionRepair } from "./session-mode-coordination.js";
import { publishSessionModeSeam, sessionModeSeam } from "./session-mode-seam.js";
```

扩展 interfaces（替换 Task 4 的同名接口）：

```ts
interface AgentPresetServiceView {
  readonly defaultId?: string;
  resolve?(id?: string): Promise<{ readonly id: string; readonly broken?: unknown }>;
  presetForSession?(session: unknown): string | null;
  composedPreset?(ctx: unknown): string | undefined;
  recompose?(ctx: unknown, id: string): Promise<unknown>;
}

interface AgentView {
  readonly id?: string;
  readonly ctx?: unknown;
  readonly session?: SessionView;
}

interface SessionView {
  readonly header: SessionHeaderView;
  append?(type: string, data: { readonly agentPreset: string }): unknown;
}

interface ObservationView {
  readonly header: SessionHeaderView;
  readonly projections?: { readonly values?: Readonly<Record<string, unknown>> };
  retain?(): ObservationView;
}

interface ResolutionView {
  readonly agent?: AgentView;
  readonly error?: { readonly code?: string; readonly message?: string };
}

interface SessionAgentFacadeView {
  resolveAgent?(sessionId: string): Promise<ResolutionView>;
  resolveObservedAgent?(observation: ObservationView): Promise<ResolutionView>;
  presetForObservation?(observation: ObservationView): string | undefined;
}

interface SessionControllerView {
  list(request: Record<string, never>, signal: AbortSignal): Promise<{ readonly items: readonly SessionSummaryView[] }>;
  readonly agents?: SessionAgentFacadeView;
}

interface AgentRegistryView {
  get?(sessionId: string): AgentView | undefined;
  turnBoundaryOf?(session: unknown): { readonly openTurnStartSeq: number | null };
}
```

在 `SessionModesSnapshot` 加 `readonly repairSeam: { readonly state: string; readonly reason: string };`，在 `snapshot()` 的返回对象加：

```ts
repairSeam: { state: sessionModeSeam().state, reason: sessionModeSeam().reason },
```

在 `SessionModesService` 内加字段：

```ts
private readonly repairContext = new AsyncLocalStorage<{ readonly sessionId: string; began: boolean }>();
private seamDisposers: Array<() => void> = [];
private installed = false;
private readonly sessionChains = new Map<string, Promise<void>>();
```

并加以下方法（keep Task 4 的 `access`/`refreshAvailability`/`bundleAvailable`/`snapshot` 实现）：

```ts
private defaultPresetId(): string | undefined {
  return this.service<AgentPresetServiceView>("agentPresets")?.defaultId;
}

private warn(message: string): void {
  try { this.ctx.logger?.warn?.(`session-modes: ${message}`); } catch { /* ignore */ }
}

private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = this.sessionChains.get(sessionId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const guard = run.then(() => undefined, () => undefined);
  this.sessionChains.set(sessionId, guard);
  return run.finally(() => {
    if (this.sessionChains.get(sessionId) === guard) this.sessionChains.delete(sessionId);
  });
}

async prepare(): Promise<void> {
  await this.refreshAvailability();
  this.installWrappers();
}

private installWrappers(): void {
  const controller = this.service<SessionControllerView>("sessionController");
  const facade = controller?.agents;
  if (facade === undefined
    || typeof facade.resolveAgent !== "function"
    || typeof facade.resolveObservedAgent !== "function"
    || typeof facade.presetForObservation !== "function") {
    publishSessionModeSeam("inactive", "the host's sessionController.agents exposes no resolveAgent/resolveObservedAgent/presetForObservation seam");
    return;
  }
  const self = this;
  const disposers = [
    installFacadeMethodStacked(facade, "presetForObservation", function (next, args) {
      return self.wrapPresetForObservation(this, next, args);
    }, () => {}),
    installFacadeMethodStacked(facade, "resolveAgent", function (next, args) {
      return self.wrapResolve(this, next, args, "agent");
    }, () => {}),
    installFacadeMethodStacked(facade, "resolveObservedAgent", function (next, args) {
      return self.wrapResolve(this, next, args, "observed");
    }, () => {}),
  ];
  if (disposers.some((disposer) => disposer === undefined)) {
    for (const disposer of disposers) { try { disposer?.(); } catch { /* ignore */ } }
    publishSessionModeSeam("inactive", "the host's session-controller seam could not be wrapped");
    return;
  }
  this.seamDisposers = disposers as Array<() => void>;
  this.installed = true;
  publishSessionModeSeam(
    "active",
    "agents.presetForObservation is wrapped; invalid sessions compose the target before mount",
    "presetForObservation",
  );
}

private wrapPresetForObservation(ownerThis: unknown, next: StackMethod, args: unknown[]): unknown {
  const observation = args[0] as ObservationView | undefined;
  if (observation?.projections?.values === undefined) return next.call(ownerThis, ...args);
  if (!this.config.repairLegacySessions) return next.call(ownerThis, ...args);
  const { access, policyAvailable } = this.access();
  if (!policyAvailable) return next.call(ownerThis, ...args);
  const defaultId = this.defaultPresetId();
  const projected = observation.projections.values.agentPreset;
  const current = typeof projected === "string"
    ? projected
    : projected === null ? defaultId : observation.header.agentPreset ?? defaultId;
  const decision = classifySessionMode({ cwd: observation.header.cwd, currentPreset: current, access });
  if (!decision.repairNeeded || decision.repairTarget === undefined) return next.call(ownerThis, ...args);
  if (!this.targetAvailable(decision.repairTarget, this.bundleAvailable())) return next.call(ownerThis, ...args);
  const target = targetPresetId(decision.repairTarget, access);
  if (target === undefined) return next.call(ownerThis, ...args);
  const context = this.repairContext.getStore();
  if (context?.sessionId === observation.header.id && !context.began) {
    beginSessionRepair(observation.header.id);
    context.began = true;
  }
  return target;
}

private wrapResolve(ownerThis: unknown, next: StackMethod, args: unknown[], kind: "agent" | "observed"): Promise<unknown> | unknown {
  const observation = kind === "observed" ? args[0] as ObservationView | undefined : undefined;
  const sessionId = kind === "agent" ? (typeof args[0] === "string" ? args[0] : undefined) : observation?.header.id;
  if (sessionId === undefined || sessionId === "") return next.call(ownerThis, ...args);
  if (!this.config.repairLegacySessions) return next.call(ownerThis, ...args);
  if (!this.access().policyAvailable) return next.call(ownerThis, ...args);
  const context = { sessionId, began: false };
  return this.repairContext.run(context, async () => {
    try {
      await this.refreshAvailability();
      const result = await next.call(ownerThis, ...args) as ResolutionView | undefined;
      if (result?.agent !== undefined) {
        try {
          await this.afterResolve(context, result.agent);
        } catch (error) {
          this.warn(`could not persist repair for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return result;
    } finally {
      if (context.began) endSessionRepair(sessionId);
    }
  });
}

private async afterResolve(context: { readonly sessionId: string; began: boolean }, agent: AgentView): Promise<void> {
  await this.enqueue(context.sessionId, () => this.maybeRepair(agent));
}

private async maybeRepair(agent: AgentView): Promise<void> {
  const session = agent.session;
  const header = session?.header;
  if (session === undefined || header === undefined) return;
  const { access, policyAvailable } = this.access();
  if (!policyAvailable || !this.config.repairLegacySessions) return;
  const presets = this.service<AgentPresetServiceView>("agentPresets");
  const recordedRaw = presets?.presetForSession?.(session);
  const recorded = typeof recordedRaw === "string" ? recordedRaw : header.agentPreset ?? presets?.defaultId;
  if (recorded === undefined) return;
  const decision = classifySessionMode({ cwd: header.cwd, currentPreset: recorded, access });
  if (!decision.repairNeeded || decision.repairTarget === undefined) return;
  const officialBundleAvailable = this.bundleAvailable();
  if (!this.targetAvailable(decision.repairTarget, officialBundleAvailable)) return;
  const target = targetPresetId(decision.repairTarget, access);
  if (target === undefined) return;
  let composed = presets?.composedPreset?.(agent.ctx);
  if (composed !== target) {
    const agents = this.service<AgentRegistryView>("agents");
    const boundary = agents?.turnBoundaryOf?.(session);
    if (boundary === undefined || boundary.openTurnStartSeq !== null) return;
    if (typeof presets?.recompose !== "function") return;
    try {
      await presets.recompose(agent.ctx, target);
      composed = target;
    } catch (error) {
      this.warn(`recompose failed for ${header.id}: ${error instanceof Error ? error.message : String(error)}`);
      this.recordFailure(header.id, target, recorded, decision.repairTarget, error);
      return;
    }
  }
  if (composed !== target) return;
  try {
    session.append?.("agent-preset/selected", { agentPreset: target });
  } catch (error) {
    this.warn(`could not append the preset selection for ${header.id}: ${error instanceof Error ? error.message : String(error)}`);
    this.recordFailure(header.id, target, recorded, decision.repairTarget, error);
    return;
  }
  try {
    recordSessionModeConversion(this.auditPath, {
      sessionId: header.id,
      ...(header.agentPreset === undefined ? {} : { fromPreset: header.agentPreset }),
      toPreset: target,
      mode: decision.repairTarget,
      state: "converted",
      updatedAt: this.now().toISOString(),
    });
  } catch (error) {
    this.warn(`the conversion succeeded but its audit could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

private recordFailure(
  sessionId: string,
  toPreset: string,
  fromPreset: string,
  mode: RepairTarget,
  error: unknown,
): void {
  try {
    recordSessionModeConversion(this.auditPath, {
      sessionId,
      fromPreset,
      toPreset,
      mode,
      state: "failed",
      reason: error instanceof Error ? error.message : String(error),
      updatedAt: this.now().toISOString(),
    });
  } catch {
    /* audit failure is a diagnostic loss, never a session failure */
  }
}

async repairSession(sessionId: string): Promise<{ readonly repaired: boolean; readonly type: SessionMode }> {
  if (!this.config.repairLegacySessions) throw new SessionModeRepairError("AUTO_REPAIR_DISABLED", "automatic session repair is disabled");
  if (!this.access().policyAvailable) throw new SessionModeRepairError("POLICY_UNAVAILABLE", "the access policy service is unavailable");
  if (!this.installed) throw new SessionModeRepairError("SEAM_UNAVAILABLE", "the session-controller repair seam is not installed");
  const controller = this.service<SessionControllerView>("sessionController");
  const facade = controller?.agents;
  if (facade?.resolveAgent === undefined) throw new SessionModeRepairError("SEAM_UNAVAILABLE", "agents.resolveAgent is unavailable");
  const result = await facade.resolveAgent(sessionId);
  if (result?.error !== undefined) {
    if (result.error.code === "session/not-found") throw new SessionModeRepairError("SESSION_NOT_FOUND", "session not found");
    throw new SessionModeRepairError("RESOLVE_FAILED", result.error.message ?? "session resolve failed");
  }
  const agent = result?.agent;
  const session = agent?.session;
  const header = session?.header;
  if (agent === undefined || session === undefined || header === undefined) {
    throw new SessionModeRepairError("RESOLVE_FAILED", "the resolved session has no header");
  }
  const presets = this.service<AgentPresetServiceView>("agentPresets");
  const recordedRaw = presets?.presetForSession?.(session);
  const recorded = typeof recordedRaw === "string" ? recordedRaw : header.agentPreset ?? presets?.defaultId;
  if (recorded === undefined) throw new SessionModeRepairError("REPAIR_FAILED", "the session records no preset");
  const { access } = this.access();
  const decision = classifySessionMode({ cwd: header.cwd, currentPreset: recorded, access });
  if (!decision.repairNeeded) return { repaired: true, type: decision.type };
  if (decision.repairTarget === undefined || !this.targetAvailable(decision.repairTarget, this.bundleAvailable())) {
    throw new SessionModeRepairError("TARGET_UNAVAILABLE", "the target preset is unavailable");
  }
  const boundary = this.service<AgentRegistryView>("agents")?.turnBoundaryOf?.(session);
  if (boundary !== undefined && boundary.openTurnStartSeq !== null) {
    throw new SessionModeRepairError("RUNNING", "the session has an active turn");
  }
  throw new SessionModeRepairError("REPAIR_FAILED", "the session could not be repaired");
}

dispose(): void {
  this.installed = false;
  for (const dispose of this.seamDisposers.splice(0)) {
    try { dispose(); } catch { /* the row may already be torn down */ }
  }
  publishSessionModeSeam("inactive", "the session-modes row was disposed");
}
```

在 class 外追加错误类：

```ts
export type SessionModeRepairErrorCode =
  | "AUTO_REPAIR_DISABLED" | "POLICY_UNAVAILABLE" | "SEAM_UNAVAILABLE"
  | "SESSION_NOT_FOUND" | "RESOLVE_FAILED" | "RUNNING" | "TARGET_UNAVAILABLE" | "REPAIR_FAILED";

export class SessionModeRepairError extends Error {
  readonly code: SessionModeRepairErrorCode;
  constructor(code: SessionModeRepairErrorCode, message: string) {
    super(message);
    this.name = "SessionModeRepairError";
    this.code = code;
  }
}
```

并把 Task 4 的同步 `apply` 替换为：

```ts
export async function apply(ctx: Context, config: SessionModesConfig): Promise<void> {
  const service = new SessionModesService(ctx, config);
  ctx.provide("sessionModes", service);
  await service.prepare();
  ctx.effect(() => () => service.dispose(), "wsl-session-modes");
}
```

- [ ] **Step 5: 在路由中注册 repair POST**

`src/session-modes-route.ts` 的 `createSessionModesHandlers` 仍返回 `get`，新增 `repair`。引入 `SessionModeRepairError` 和下面的 body/error 映射：

```ts
import { SessionModeRepairError, type SessionModesRouteService } from "./session-modes.js";

const jsonBody = async (request: Request): Promise<Record<string, unknown> | undefined> => {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return undefined;
  const body = await request.json().catch(() => undefined);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
};

// 在返回对象中追加：
async repair(request: Request): Promise<Response> {
  const service = lookup();
  if (service === undefined) {
    return json({ ok: false, error: "session mode repair is unavailable" }, 404);
  }
  const body = await jsonBody(request);
  if (body === undefined || typeof body.sessionId !== "string" || body.sessionId.length === 0) {
    return json({ ok: false, error: "POST requires a JSON object body with a sessionId" }, 400);
  }
  if (typeof service.repairSession !== "function") {
    return json({ ok: false, error: "session mode repair is unavailable" }, 503);
  }
  try {
    return json({ ok: true, ...await service.repairSession(body.sessionId) });
  } catch (error) {
    if (error instanceof SessionModeRepairError) {
      const status = error.code === "SESSION_NOT_FOUND" ? 404 : error.code === "RUNNING" ? 409 : 503;
      return json({ ok: false, code: error.code, error: error.message }, status);
    }
    return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
  }
}
```

`apply` 中额外注册：

```ts
const disposeRepair = connection.fetch.register({
  path: "/api/wsl-env/session-modes/repair",
  methods: ["POST"],
  requestBody: "buffered",
  fetch: (request) => handlers.repair(request),
});
scope.effect?.(() => () => { void dispose(); void disposeRepair(); }, "wsl-session-modes-route");
```

并把 Task 4 的 GET registration 的 cleanup 改成同时 dispose 两个 route；Task 4 的 route 测试需要更新为同时期待两个 path。

- [ ] **Step 6: 运行测试确认通过**

Run: `pnpm run build && node --test test/session-modes.test.mjs test/session-modes-route.test.mjs test/auto-preset.test.mjs test/cordis-wrap-172.test.mjs`
Expected: PASS.

- [ ] **Step 7: 提交**

```bash
git add src/facade-method-stack.ts src/session-mode-coordination.ts src/session-mode-seam.ts src/session-modes.ts src/session-modes-route.ts src/auto-preset.ts test/session-modes.test.mjs test/session-modes-route.test.mjs test/auto-preset.test.mjs
git commit -m "feat: repair legacy session presets at activation"
```

---

### Task 6: 真实 Host probe 与 seam 诊断

**Files:**
- Create: `test/probe/session-mode-probe.mjs`
- Create: `test/probe/session-mode-probe.yml`
- Create: `test/probe/session-mode.sh`
- Modify: `src/session-modes.ts`（`repairSeam()` getter）
- Modify: `src/doctor-live.ts`、`src/doctor-report.ts`、`src/status.ts`、`src/wsl-doctor-command.ts`（seam 诊断行）
- Modify: `package.json`（`probe:session-mode` 脚本）
- Test: `test/session-mode-seam.test.mjs`

**Interfaces:**
- Consumes: Task 5 的 `sessionModeSeam`/`publishSessionModeSeam`、`SessionModesService.prepare()`、`agents.presetForObservation` seam。
- Produces: 真实 Host probe 命令 `pnpm run probe:session-mode`（需要 Windows Desktop + WSL；不是 `pnpm test` 的默认步骤）；doctor 行 `session.mode-seam`；service getter `repairSeam()`。

- [ ] **Step 1: 写 seam/doctor 单元失败测试**

`test/session-mode-seam.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mergeSessionModeSeam } from "../lib/doctor-live.js";
import {
  publishSessionModeSeam,
  sessionModeSeam,
} from "../lib/session-mode-seam.js";

const report = () => ({ checks: [], summary: {} });

test("seam state is published and merged as a doctor check", () => {
  publishSessionModeSeam("active", "wrapped", "presetForObservation");
  assert.deepEqual(sessionModeSeam(), {
    state: "active", method: "presetForObservation", reason: "wrapped", at: sessionModeSeam().at,
  });
  const merged = mergeSessionModeSeam(report());
  assert.equal(merged.checks.at(-1).id, "session.mode-seam");
  assert.equal(merged.checks.at(-1).status, "ok");
  assert.equal(merged.summary.ok, 1);
});

test("inactive and unknown seams are reported without blocking", () => {
  publishSessionModeSeam("inactive", "the host exposes no resolution seam");
  const inactive = mergeSessionModeSeam(report());
  assert.equal(inactive.checks.at(-1).status, "warn");
  assert.match(inactive.checks.at(-1).remedy, /update/i);

  publishSessionModeSeam("unknown", "not mounted");
  const unknown = mergeSessionModeSeam(report());
  assert.equal(unknown.checks.at(-1).status, "info");
  assert.equal(unknown.checks.at(-1).remedy, undefined);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm run build && node --test test/session-mode-seam.test.mjs`
Expected: FAIL — `mergeSessionModeSeam` and `session-mode-seam` not yet exported.

- [ ] **Step 3: 添加 service getter 与 doctor seam**

在 `src/session-modes.ts` 的 `SessionModesService` 内加：

```ts
repairSeam(): { readonly state: string; readonly reason: string } {
  const seam = sessionModeSeam();
  return { state: seam.state, reason: seam.reason };
}
```

在 `src/doctor-live.ts` 顶部导入 `sessionModeSeam`，并加（与 `mergeAutoPresetSeam` 相同的 report 合并方式）：

```ts
export function mergeSessionModeSeam<T extends SeamMergeReport>(report: T): T {
  const seam = sessionModeSeam();
  const status = seam.state === "active" ? "ok" : seam.state === "inactive" ? "warn" : "info";
  const detail = seam.state === "active"
    ? `the session-mode resolution seam is active (${seam.method ?? "agents.presetForObservation"})`
    : seam.state === "inactive"
      ? `the session-mode resolution seam is inactive: ${seam.reason}; legacy sessions remain labeled but cannot be repaired automatically`
      : `the session-modes row has not initialized in this process (${seam.reason})`;
  const check = {
    id: "session.mode-seam",
    status,
    title: "Legacy session repair",
    detail,
    ...(status === "warn"
      ? { remedy: "update the plugin (or the host) so the session controller exposes agents.presetForObservation(), then restart DSH — see docs/DIAGNOSTICS.md" }
      : {}),
  };
  const checks = [...(report.checks ?? []), check];
  const summary: Record<string, number> = { ...report.summary };
  summary[status] = (summary[status] ?? 0) + 1;
  return { ...report, checks, summary };
}
```

把该合并函数接入现有报告链（保持先 live 状态、auto-preset、mode-seam 的顺序即可，测试按 id 查找）：

```ts
// src/doctor-report.ts
return mergeSessionModeSeam(mergeAutoPresetSeam(mergeLiveResidentStatus(report, status, nativeNote === undefined ? {} : { nativeNote })));

// src/status.ts
const live = mergeTakeoverReport(mergeSessionModeSeam(mergeAutoPresetSeam(report)), options.providers?.() ?? []);

// src/wsl-doctor-command.ts
const live = mergeTakeoverReport(mergeSessionModeSeam(mergeAutoPresetSeam(report)), providers);
```

在各文件顶部补导入。已有 doctor/status 测试如果断言 check 数量，需要改为包含新 id 的集合断言，不改变既有 `session.preset-seam` 的行为。

- [ ] **Step 4: 添加真实 Host probe**

`test/probe/session-mode-probe.yml`：

```yaml
# Overlay on the throwaway wslfs profile, applied after the plugin's own patch.
# Disable auto-preset so the probe can create a historical standard session.
- id: wsl-fs
  disabled: true

- id: auto-preset
  disabled: true

- insert:
    - id: session-mode-probe
      name: '@PROBE_UNC@'
      config:
        workspaceCwd: '@WORKSPACE_UNC@'
        report: '@REPORT_UNC@'
```

`test/probe/session-mode-probe.mjs`：

```js
/**
 * Probe: a historical standard session on a WSL UNC workspace is repaired to
 * `wsl` through the real DSH 0.4 session-controller seam.
 *
 * The plugin's auto-preset row is disabled by the overlay; the probe creates
 * the session itself with `agentPreset: "standard"`, disposes the live Agent,
 * and opens it through `resolveAgent`. It then checks the durable projection,
 * the composed preset, and that the frozen header still says standard.
 */
import { writeFileSync } from "node:fs";

export const name = "session-mode-probe";
export const inject = ["sessionModes", "sessionController", "agentPresets", "sessionQuery"];

export async function apply(ctx, config) {
  const lines = [];
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const finish = (status) => {
    writeFileSync(config.report, `${lines.join("\n")}\n`);
    process.exit(status);
  };

  // The auto-preset row is disabled, so this probe supplies the shared
  // access-policy service the session-modes row reads. Empty lists mean the
  // WSL UNC workspace has no Windows-access/consent exception.
  ctx.provide("wslAccessPolicy", {
    windowsWorkspaces: () => [],
    wslWindowsWorkspaces: () => [],
    wslPresetId: () => "wsl",
    hostPresetId: () => "standard",
  });

  const facade = ctx.get("sessionController")?.agents;
  const presets = ctx.get("agentPresets");
  const modes = ctx.get("sessionModes");
  if (facade === undefined || typeof facade.createSession !== "function" || typeof facade.resolveAgent !== "function") {
    lines.push("SESSIONMODE FAIL sessionController exposes no createSession/resolveAgent");
    finish(1);
    return;
  }
  if (presets === undefined || modes === undefined) {
    lines.push("SESSIONMODE FAIL agentPresets/sessionModes service is unavailable");
    finish(1);
    return;
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (modes.repairSeam?.().state === "active") break;
    await sleep(50);
  }
  lines.push(`SESSIONMODE seam=${JSON.stringify(modes.repairSeam?.() ?? null)} cwd=${JSON.stringify(config.workspaceCwd)}`);
  if (modes.repairSeam?.().state !== "active") {
    lines.push("SESSIONMODE FAIL resolution seam is not active");
    finish(1);
    return;
  }

  let created;
  let creationError = null;
  try {
    created = await facade.createSession({ cwd: config.workspaceCwd, agentPreset: "standard", reusable: () => false });
  } catch (error) {
    creationError = error?.message ?? String(error);
  }
  const agent = created?.agent;
  const sessionId = agent?.session?.header?.id ?? agent?.id;
  lines.push(`SESSIONMODE created=${JSON.stringify(sessionId ?? null)} header=${JSON.stringify(agent?.session?.header?.agentPreset ?? null)} preset=${JSON.stringify(created?.agentPreset ?? null)} error=${JSON.stringify(creationError)}`);
  if (sessionId === undefined || agent === undefined) {
    lines.push("SESSIONMODE FAIL no legacy session was created");
    finish(1);
    return;
  }
  await agent.dispose?.();
  await sleep(25);

  let reopened;
  let resolutionError = null;
  try {
    reopened = await facade.resolveAgent(sessionId);
  } catch (error) {
    resolutionError = error?.message ?? String(error);
  }
  const resolved = reopened?.agent;
  const header = resolved?.session?.header?.agentPreset ?? null;
  const recorded = resolved === undefined ? null : (presets.presetForSession?.(resolved.session) ?? null);
  const composed = resolved === undefined ? null : (presets.composedPreset?.(resolved.ctx) ?? null);
  lines.push(`SESSIONMODE reopened=${JSON.stringify(resolved !== undefined)} header=${JSON.stringify(header)} recorded=${JSON.stringify(recorded)} composed=${JSON.stringify(composed)} error=${JSON.stringify(resolutionError)}`);
  if (resolved !== undefined) await resolved.dispose?.();
  if (header === "standard" && recorded === "wsl" && composed === "wsl") {
    lines.push("SESSIONMODE OK target=wsl header=standard");
    finish(0);
    return;
  }
  lines.push("SESSIONMODE FAIL expected target=wsl header=standard");
  finish(1);
}
```

`test/probe/session-mode.sh` 使用现有 `env.sh`/`write_overlay`/`sync-to-windows.sh` 模式，区别只有报告名、overlay 和输出标记：

```bash
#!/usr/bin/env bash
set -uo pipefail
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/env.sh"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPORT="$HERE/session-mode-report.txt"
LOG="$(mktemp)"
rm -f "$REPORT"
trap 'rm -f "$LOG"' EXIT
OVERLAY="$(write_overlay session-mode-probe.yml .generated-session-mode-probe.yml \
  WORKSPACE_UNC "$UNC" \
  PROBE_UNC "$UNC\\test\\probe\\session-mode-probe.mjs" \
  REPORT_UNC "$UNC\\test\\probe\\session-mode-report.txt")"
PLUGIN_PATCH="$UNC\\cordis.patch.yml"
"$HERE/sync-to-windows.sh"
set +e
env -u DSH_HOME -u DSH_PROFILE -u DSH_PROFILE_DIR -u DSH_SESSION_ID \
    -u DSH_SHELL -u DSH_WEB_URL -u DSH_WSL_DISTRO -u DSH_WSL_HOME -u DSH_WSL_SHELL \
    ELECTRON_RUN_AS_NODE=1 \
    "$APP/DeepSeek Harness.exe" --expose-internals "$CLI" \
    --profile wslfs --patch "$PLUGIN_PATCH" --patch "$OVERLAY" --no-open --port 0 >"$LOG" 2>&1
STATUS=$?
set -e
mkdir -p "$HERE/.scratch"
if [ ! -f "$REPORT" ]; then
  cp "$LOG" "$HERE/.scratch/session-mode-boot.log" 2>/dev/null || true
  echo "no session-mode report was written; boot log: $HERE/.scratch/session-mode-boot.log" >&2
  exit 1
fi
cat "$REPORT"
if grep -q "SESSIONMODE FAIL" "$REPORT"; then
  cp "$LOG" "$HERE/.scratch/session-mode-boot.log" 2>/dev/null || true
  exit 1
fi
if [ "$STATUS" -ne 0 ]; then exit "$STATUS"; fi
echo "session-mode probe passed"
```

在 `package.json` 的 scripts 加 `"probe:session-mode": "bash test/probe/session-mode.sh"`。

- [ ] **Step 5: 运行 seam 单元测试**

Run: `pnpm run build && node --test test/session-mode-seam.test.mjs`
Expected: PASS。更新受 doctor 检查数量断言影响的测试后，相关 doctor/status 用例也应 PASS。

- [ ] **Step 6: 在 Windows Desktop 运行真实 probe**

Run: `pnpm run probe:session-mode`
Expected: report contains `SESSIONMODE seam={"state":"active",...}` and `SESSIONMODE OK target=wsl header=standard`.
如果失败，先保存 `.scratch/session-mode-boot.log` 和报告，停止后续 Client 实现，修复/调整 seam 后再继续。记录结果到 `docs/superpowers/probe-runs/`。

- [ ] **Step 7: 提交**

```bash
git add test/probe/session-mode-probe.mjs test/probe/session-mode-probe.yml test/probe/session-mode.sh src/session-modes.ts src/doctor-live.ts src/doctor-report.ts src/status.ts src/wsl-doctor-command.ts package.json test/session-mode-seam.test.mjs
git commit -m "test: add real session mode repair probe and seam diagnostics"
```

---

### Task 7: Client 模式 store

**Files:**
- Modify: `client/shared.js`（route 常量）
- Create: `client/session-modes.js`
- Modify: `client/types.d.ts`（`remote.$on` 可选项）
- Test: `test/client-session-modes.test.mjs`

**Interfaces:**
- Consumes: `GET /api/wsl-env/session-modes`、`POST .../repair`、`sessions.list.subscribe`、`workspaces.list.subscribe`、`remote.$on("settings/document-updated", …)`。
- Produces: `createSessionModes(react)`，返回 `{ attach(ctx), getSnapshot(), subscribe(listener), load(), repair(sessionId), watch(scope), watchSettings(remote), useSnapshot(), useAutoRepair(sessionId, active) }`。

- [ ] **Step 1: 写失败测试**

`test/client-session-modes.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createSessionModes } from "../client/session-modes.js";

const react = {
  useState: (value) => [typeof value === "function" ? value() : value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
};

const snapshot = {
  ok: true, autoRepair: true, policyAvailable: true,
  repairSeam: { state: "active", reason: "wrapped" },
  workspaces: [],
  sessions: [{
    sessionId: "s1", type: "legacy-wsl-b", preset: "standard", mismatch: false,
    repair: { needed: true, target: "wsl-b", targetAvailable: true, state: "pending", from: "standard" },
  }],
};

const withFetch = (body, handler) => {
  const previous = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body });
    if (handler !== undefined) return handler(String(url), init);
    const route = String(url).endsWith("/repair") ? { ok: true, repaired: true, type: "wsl-b" } : body;
    return new Response(JSON.stringify(route), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, restore: () => { globalThis.fetch = previous; } };
};

test("the store loads the snapshot and repairs a pending session once", async () => {
  const fetch = withFetch(snapshot);
  try {
    const store = createSessionModes(react);
    store.attach({ get: () => undefined });
    await store.load();
    assert.equal(store.getSnapshot().phase, "ready");
    assert.equal(store.getSnapshot().data.sessions[0].repair.needed, true);

    const first = store.repair("s1");
    const second = store.repair("s1");
    await Promise.all([first, second]);
    assert.equal(fetch.calls.filter((call) => call.url.endsWith("/repair")).length, 1);
    assert.equal(fetch.calls.filter((call) => call.url === "/api/wsl-env/session-modes").length, 2);
    const post = fetch.calls.find((call) => call.url.endsWith("/repair"));
    assert.equal(post.method, "POST");
    assert.deepEqual(JSON.parse(post.body), { sessionId: "s1" });
  } finally {
    fetch.restore();
  }
});

test("a target-unavailable or auto-repair-disabled snapshot does not post", async () => {
  const unavailable = { ...snapshot, sessions: [{ ...snapshot.sessions[0], repair: { ...snapshot.sessions[0].repair, targetAvailable: false } }] };
  const fetch = withFetch(unavailable);
  try {
    const store = createSessionModes(react);
    store.attach({ get: () => undefined });
    await store.load();
    await store.repair("s1");
    assert.equal(fetch.calls.filter((call) => call.url.endsWith("/repair")).length, 0);
  } finally {
    fetch.restore();
  }
});

test("a normal repair response leaves no error and clears the repairing mark", async () => {
  const fetch = withFetch(snapshot);
  try {
    const store = createSessionModes(react);
    store.attach({ get: () => undefined });
    await store.load();
    const request = store.repair("s1");
    await request;
    assert.equal(store.getSnapshot().repairErrors.s1, undefined);
    assert.equal(store.getSnapshot().repairing.size, 0);
  } finally {
    fetch.restore();
  }
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/client-session-modes.test.mjs`
Expected: FAIL — `client/session-modes.js` missing.

- [ ] **Step 3: 加 route 常量并实现 store**

`client/shared.js`：

```js
/** Workspace/session mode snapshot route. */
export const SESSION_MODES_PATH = "/api/wsl-env/session-modes";
/** Current-session repair route; body is `{ sessionId }`. */
export const SESSION_MODES_REPAIR_PATH = `${SESSION_MODES_PATH}/repair`;
```

`client/session-modes.js`：

```js
/**
 * Shared client mode snapshot and current-session repair trigger.
 *
 * The Host is the only source of mode/type truth. Components call the hooks
 * below; sidebar rows and workspace marks use `useSnapshot` only and never
 * call `repair`.
 */
import {
  AUTO_PRESET_ENTRY,
  SESSION_MODES_PATH,
  SESSION_MODES_REPAIR_PATH,
  messageOf,
  service,
} from "./shared.js";

/**
 * @typedef {import("../lib/session-modes.js").SessionModesSnapshot & { ok?: boolean, error?: string }} ModeReply
 * @typedef {{ phase: "idle" | "loading" | "ready" | "refreshing" | "error", data: ModeReply | null, error?: string, revision?: string, repairing: Set<string>, repairErrors: Record<string, string | undefined> }} ModeState
 */

/**
 * Create a mode store bound to the plugin's React runtime.
 * @param {ReactApi} react - the harness React API.
 */
export function createSessionModes(react) {
  const { useState, useEffect, useRef } = react;
  const listeners = new Set();
  let context;
  let timer;
  let currentLoad;
  let dirty = false;
  let seq = 0;
  /** @type {ModeState} */
  let state = {
    phase: "idle", data: null, error: undefined, revision: undefined,
    repairing: new Set(), repairErrors: {},
  };

  const getSnapshot = () => state;
  const subscribe = (listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  const emit = (patch) => {
    state = { ...state, ...patch };
    for (const listener of [...listeners]) listener();
  };

  function scheduleRefresh() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void load();
    }, 150);
  }

  function load() {
    if (currentLoad !== undefined) {
      dirty = true;
      return currentLoad;
    }
    if (context === undefined) return Promise.resolve();
    const requestSeq = ++seq;
    emit({ phase: state.data === null ? "loading" : "refreshing", error: undefined });
    currentLoad = (async () => {
      try {
        const response = await fetch(SESSION_MODES_PATH);
        const body = /** @type {ModeReply | undefined} */ (await response.json().catch(() => undefined));
        if (!response.ok || body?.ok !== true) {
          throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
        }
        if (requestSeq !== seq) return;
        emit({ phase: "ready", data: body, revision: typeof body.revision === "string" ? body.revision : undefined, error: undefined });
      } catch (error) {
        if (requestSeq === seq) emit({ phase: "error", error: messageOf(error) });
      } finally {
        currentLoad = undefined;
        if (dirty) {
          dirty = false;
          scheduleRefresh();
        }
      }
    })();
    return currentLoad;
  }

  /**
   * Persist the selected target for one legacy session. The store refuses to
   * POST unless the snapshot says auto repair, policy, seam and target are all
   * available; the Host remains the enforcement point.
   * @param {string} sessionId - the current session.
   * @returns {Promise<void>} resolution after the POST and refresh.
   */
  function repair(sessionId) {
    const data = state.data;
    const entry = data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    if (data === null || data === undefined) return Promise.resolve();
    if (data.autoRepair !== true || data.policyAvailable !== true || data.repairSeam?.state !== "active") return Promise.resolve();
    if (entry?.repair?.needed !== true || entry.repair.targetAvailable !== true) return Promise.resolve();
    if (state.repairing.has(sessionId)) return Promise.resolve();
    const repairing = new Set(state.repairing);
    repairing.add(sessionId);
    emit({ repairing, repairErrors: { ...state.repairErrors, [sessionId]: undefined } });
    return (async () => {
      try {
        const response = await fetch(SESSION_MODES_REPAIR_PATH, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId }),
        });
        const body = /** @type {{ ok?: boolean, error?: string } | undefined} */ (await response.json().catch(() => undefined));
        if (!response.ok || body?.ok !== true) {
          throw new Error(typeof body?.error === "string" ? body.error : `HTTP ${response.status}`);
        }
      } catch (error) {
        emit({ repairErrors: { ...state.repairErrors, [sessionId]: messageOf(error) } });
      } finally {
        const next = new Set(state.repairing);
        next.delete(sessionId);
        emit({ repairing: next });
        await load();
      }
    })();
  }

  const attach = (ctx) => { context = ctx; };

  const watch = (scope) => {
    const offs = [];
    const sessions = service(scope, "sessions");
    const workspaces = service(scope, "workspaces");
    if (typeof sessions?.list?.subscribe === "function") {
      offs.push(sessions.list.subscribe(() => { if (state.phase !== "idle") scheduleRefresh(); }));
    }
    if (typeof workspaces?.list?.subscribe === "function") {
      offs.push(workspaces.list.subscribe(() => { if (state.phase !== "idle") scheduleRefresh(); }));
    }
    return () => { for (const off of offs) { try { off(); } catch { /* gone */ } } };
  };

  const watchSettings = (remote) => {
    const off = remote?.$on?.("settings/document-updated", (ns) => {
      if (typeof ns === "string" && (ns === AUTO_PRESET_ENTRY || ns.endsWith(`/${AUTO_PRESET_ENTRY}`))) {
        if (state.phase !== "idle") scheduleRefresh();
      }
    });
    return typeof off === "function" ? off : () => {};
  };

  const useSnapshot = () => {
    const [, setVersion] = useState(0);
    useEffect(() => {
      const listener = () => setVersion((value) => value + 1);
      const off = subscribe(listener);
      if (state.phase === "idle") void load();
      return off;
    }, []);
    return state;
  };

  const useAutoRepair = (sessionId, active = true) => {
    const snapshot = useSnapshot();
    const attempted = useRef(false);
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    useEffect(() => { attempted.current = false; }, [sessionId]);
    useEffect(() => {
      if (!active || attempted.current) return;
      if (snapshot.data?.autoRepair !== true || snapshot.data?.policyAvailable !== true
        || snapshot.data?.repairSeam?.state !== "active") return;
      if (entry?.repair?.needed !== true || entry.repair.targetAvailable !== true) return;
      attempted.current = true;
      void repair(sessionId);
    }, [active, sessionId, snapshot.data, entry?.repair?.needed, entry?.repair?.targetAvailable]);
    return snapshot;
  };

  return { attach, getSnapshot, subscribe, load, repair, watch, watchSettings, useSnapshot, useAutoRepair };
}
```

`client/types.d.ts` 的 `ClientServiceMap.remote` 加可选事件总线：

```ts
  remote?: {
    desktopFiles?: unknown;
    $on?: (event: string, listener: (...args: unknown[]) => void) => (() => void) | void;
  };
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm run build && node --test test/client-session-modes.test.mjs && pnpm run lint:types`
Expected: PASS.

- [ ] **Step 5: 提交**

```bash
git add client/shared.js client/session-modes.js client/types.d.ts test/client-session-modes.test.mjs
git commit -m "feat: add shared client session mode store"
```

---

### Task 8: Client 类型徽标、行/工作区标记、模式 banner 与 access-mode 整合

**Files:**
- Create: `client/mode-ui.js`
- Modify: `client/ui.js`（mode chip 样式）
- Modify: `client/catalogs.js`（en/zh 文案）
- Modify: `client/access-mode.js`（注入 mode store；抑制旧 host-mode 警告；移除 AccessModeBadge）
- Modify: `client/index.js`（创建/注入 store，注册四个新插槽，替换旧 badge）
- Modify: `client/types.d.ts`（mode 组件 props）
- Modify: `test/client.test.mjs`（mode fetch shim、slot 断言和新增组件用例）
- Modify: `test/browser/harness.js`、`test/browser/e2e.test.mjs`（新插槽与模式场景）
- Modify: `test/upstream-contract.test.mjs`（新 slot 契约）
- Test: `test/client-mode-ui.test.mjs`（labels/type helpers）

**Interfaces:**
- Consumes: Task 7 的 `createSessionModes` 与 `useAutoRepair`/`useSnapshot`；Task 4/5/6 的快照 `type`、`workspaceMode`、`workspaceMigration`、`mismatch`、`repair`、`repairSeam`。
- Produces: `createModeUi(react, { useTranslate, Btn })` 返回 `{ SessionModeBadge, SessionRowMode, WorkspaceModeMark, SessionModeBanner }`；slot ids 固定为：
  - `wsl-env.session-mode-badge`（`conversation.session.header.utilities`，order 90）
  - `wsl-env.session-mode-row`（`sidebar.session.row.trailing`，order 20）
  - `wsl-env.workspace-mode`（`conversation.hero.workspace.mark`，order 80）
  - `wsl-env.session-mode-banner`（`conversation.input.dock`，order 91）
  - 保留 `wsl-env.access-mode`（`AccessModeBanner`，order 90）；不再注册 `wsl-env.access-mode-badge`。

Client JS 运行在 `checkJs` + `strict` 下。所有新增/修改的 helper、组件和 props 必须带 JSDoc 参数/返回/属性类型；新共享类型加到 `client/types.d.ts`（至少 `ClientModeStore`、mode session/workspace/snapshot 的客户端别名和组件 props）。本任务测试命令包含 `lint:types`；不能通过删类型或改用 `any` 绕过严格检查。

- [ ] **Step 1: 写 label 失败测试**

`test/client-mode-ui.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import {
  compactModeText,
  migrationStateText,
  sessionTypeText,
  targetModeText,
  workspaceModeText,
  workspaceTagsText,
} from "../client/mode-ui.js";

const t = (key, params) => `${key}${params === undefined ? "" : JSON.stringify(params)}`;

test("type, workspace, migration and compact labels cover every host key", () => {
  assert.equal(sessionTypeText(t, { type: "legacy-wsl-b", repair: { needed: true, state: "pending", target: "wsl-b" } }), "mode.type.legacyB");
  assert.equal(sessionTypeText(t, { type: "wsl-a", repair: { needed: false, state: "converted", target: "wsl-a" } }), "mode.type.wslAmode.convertedSuffix");
  assert.equal(workspaceModeText(t, "wsl-b"), "mode.workspace.wslB");
  assert.equal(workspaceModeText(t, "mixed"), "mode.workspace.mixed");
  assert.equal(migrationStateText(t, "migrated"), "mode.migration.migrated");
  assert.equal(migrationStateText(t, "pending"), "mode.migration.pending");
  assert.equal(targetModeText(t, "host"), "mode.target.host");
  assert.equal(workspaceTagsText(t, ["multi-directory", "bundle-unavailable"]), "mode.tag.multiDirectory · mode.tag.bundleUnavailable");
  assert.equal(compactModeText(t, { type: "windows-access" }), "mode.compact.windowsAccess");
  assert.equal(compactModeText(t, { type: "unknown" }), "mode.compact.unknown");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/client-mode-ui.test.mjs`
Expected: FAIL — module missing.

- [ ] **Step 3: 加文案和样式**

在 `client/catalogs.js` 的 `en`/`zh` 两个对象里按相同 key 加入（其余未列出的显示分支使用下面的 key 名）：

| key | 中文 | English |
| --- | --- | --- |
| `mode.type.loading` | 模式读取中 | Loading mode |
| `mode.type.unavailable` | 模式不可用 | Mode unavailable |
| `mode.type.wslA` | WSL 兼容（A） | WSL compatible (A) |
| `mode.type.wslB` | WSL 标准（B） | WSL standard (B) |
| `mode.type.legacyA` | 旧会话 → A（待转换） | Legacy → A (pending) |
| `mode.type.legacyB` | 旧会话 → B（待转换） | Legacy → B (pending) |
| `mode.type.invalid` | 模式需修复 | Mode needs repair |
| `mode.type.windowsAccess` | Windows 访问（9p） | Windows access (9p) |
| `mode.type.wslOnWindows` | WSL 兼容（Windows 路径） | WSL compatible (Windows path) |
| `mode.type.windows` | Windows 本地 | Windows local |
| `mode.type.other` | 其他预设 | Other preset |
| `mode.type.unknown` | 未归属/未知 | Unassigned / unknown |
| `mode.workspace.wslA` | WSL 兼容（A） | WSL compatible (A) |
| `mode.workspace.wslB` | WSL 标准（B） | WSL standard (B) |
| `mode.workspace.windows` | Windows 本地 | Windows local |
| `mode.workspace.mixed` | 混合目录 | Mixed folders |
| `mode.workspace.unknown` | 未知工作区 | Unknown workspace |
| `mode.migration.migrated` | 已迁移 | Migrated |
| `mode.migration.skipped` | 迁移跳过 | Migration skipped |
| `mode.migration.failed` | 迁移失败 | Migration failed |
| `mode.migration.rolledBack` | 已回滚 | Rolled back |
| `mode.migration.pending` | 迁移待处理 | Migration pending |
| `mode.migration.notNeeded` | 默认 B（无需迁移） | Default B (no migration needed) |
| `mode.migration.noRecord` | A 兼容（无迁移记录） | A compatible (no migration record) |
| `mode.migration.notApplicable` | 不适用 | Not applicable |
| `mode.tag.multiDirectory` | 多目录 | Multiple folders |
| `mode.tag.windowsAccess` | Windows 访问 | Windows access |
| `mode.tag.wslOnWindows` | WSL-on-Windows 已批准 | WSL-on-Windows approved |
| `mode.tag.bundleUnavailable` | B 不可用 | B unavailable |
| `mode.target.wslA` | WSL 兼容（A） | WSL compatible (A) |
| `mode.target.wslB` | WSL 标准（B） | WSL standard (B) |
| `mode.target.host` | Windows 本地 | Windows local |
| `mode.repair.pending` | 等待转换 | Repair pending |
| `mode.repair.failed` | 转换失败 | Repair failed |
| `mode.repair.converted` | 旧会话已转换 | Legacy converted |
| `mode.repair.running` | 正在转换 | Repairing |
| `mode.compact.wslA` | A | A |
| `mode.compact.wslB` | B | B |
| `mode.compact.legacyA` | 旧A | old A |
| `mode.compact.legacyB` | 旧B | old B |
| `mode.compact.invalid` | ! | ! |
| `mode.compact.windowsAccess` | 访问 | access |
| `mode.compact.wslOnWindows` | WSL | WSL |
| `mode.compact.windows` | Win | Win |
| `mode.compact.other` | 其他 | other |
| `mode.compact.unknown` | ? | ? |
| `mode.convertedSuffix` | （旧会话已转） | (legacy converted) |
| `mode.mismatch.aInB` | A 会话 ≠ B 工作区 | A session ≠ B workspace |
| `mode.mismatch.bInA` | B 会话 ≠ A 工作区 | B session ≠ A workspace |
| `mode.banner.title` | 会话模式 | Session mode |
| `mode.banner.pending` | 旧会话将在打开时自动转换到 {target}。 | This legacy session will be converted to {target} when opened. |
| `mode.banner.failed` | 旧会话自动转换失败；可重试转换。 | Legacy session repair failed; you can retry the conversion. |
| `mode.banner.autoDisabled` | 自动转换已关闭；旧会话保持当前模式。 | Automatic repair is off; legacy sessions keep their current mode. |
| `mode.banner.policyUnavailable` | 访问策略不可用；不会自动转换旧会话。 | Access policy is unavailable; legacy sessions will not be repaired automatically. |
| `mode.banner.seamUnavailable` | 当前 Host 不提供会话修复 seam；旧会话无法自动转换。 | This host exposes no session-repair seam; legacy sessions cannot be repaired automatically. |
| `mode.banner.bundleUnavailable` | B 不可用：官方 Execution Host bundle 未启用。 | B is unavailable: the official Execution Host bundle is not enabled. |
| `mode.banner.mismatchA` | 此会话使用 WSL 兼容（A），当前工作区为 B；新会话使用 B。 | This session uses A while its workspace is B; new sessions use B. |
| `mode.banner.mismatchB` | 此会话使用 WSL 标准（B），当前工作区为 A；新会话使用 A。 | This session uses B while its workspace is A; new sessions use A. |
| `mode.banner.migrationFailed` | 工作区迁移失败；请查看 WSL 环境面板。 | The workspace migration failed; see the WSL Environment panel. |
| `mode.banner.migrationPending` | 工作区迁移待处理。 | Workspace migration is pending. |
| `mode.banner.converted` | 此旧会话已自动转换为 {target}，历史已保留。 | This legacy session was converted to {target}; history is preserved. |
| `mode.banner.retry` | 重试转换 | Retry conversion |
| `mode.banner.collapse` | 收起 | Collapse |

`client/ui.js` 的 `styles` 加这些 token：

```js
modeBadge: { display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" },
modeChip: { display: "inline-flex", alignItems: "center", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(128,128,128,.35)", fontSize: 11, lineHeight: "18px", fontWeight: 600 },
modeChipMuted: { display: "inline-flex", alignItems: "center", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(128,128,128,.25)", fontSize: 10.5, lineHeight: "17px", opacity: .8 },
modeChipWarning: { display: "inline-flex", alignItems: "center", padding: "0 6px", borderRadius: 999, border: "1px solid rgba(224,176,74,.55)", background: "rgba(224,176,74,.12)", fontSize: 10.5, lineHeight: "17px" },
modeToneA: { borderColor: "rgba(224,176,74,.6)", background: "rgba(224,176,74,.14)" },
modeToneB: { borderColor: "rgba(93,160,255,.6)", background: "rgba(93,160,255,.14)" },
modeToneLegacy: { borderColor: "rgba(255,120,90,.65)", background: "rgba(255,120,90,.12)" },
modeToneWindows: { borderColor: "rgba(150,150,150,.45)", background: "rgba(150,150,150,.10)" },
modeToneAccess: { borderColor: "rgba(180,130,255,.6)", background: "rgba(180,130,255,.12)" },
modeRowMark: { display: "inline-flex", alignItems: "center", padding: "0 4px", borderRadius: 4, border: "1px solid rgba(128,128,128,.35)", fontSize: 10, lineHeight: "15px", flexShrink: 0 },
modeWorkspaceMark: { display: "inline-flex", alignItems: "center", marginRight: 6, padding: "0 5px", borderRadius: 4, border: "1px solid rgba(128,128,128,.3)", fontSize: 11, lineHeight: "18px", flex: "0 1000 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
```

- [ ] **Step 4: 实现 mode UI 与 label helpers**

`client/mode-ui.js`：

```js
import { styles } from "./ui.js";

const TYPE_KEYS = {
  "wsl-a": "mode.type.wslA",
  "wsl-b": "mode.type.wslB",
  "legacy-wsl-a": "mode.type.legacyA",
  "legacy-wsl-b": "mode.type.legacyB",
  invalid: "mode.type.invalid",
  "windows-access": "mode.type.windowsAccess",
  "wsl-on-windows": "mode.type.wslOnWindows",
  windows: "mode.type.windows",
  other: "mode.type.other",
  unknown: "mode.type.unknown",
};
const WORKSPACE_KEYS = {
  "wsl-a": "mode.workspace.wslA", "wsl-b": "mode.workspace.wslB",
  windows: "mode.workspace.windows", mixed: "mode.workspace.mixed", unknown: "mode.workspace.unknown",
};
const MIGRATION_KEYS = {
  migrated: "mode.migration.migrated", skipped: "mode.migration.skipped", failed: "mode.migration.failed",
  rolledBack: "mode.migration.rolledBack", pending: "mode.migration.pending",
  "not-needed": "mode.migration.notNeeded", "no-record": "mode.migration.noRecord", "not-applicable": "mode.migration.notApplicable",
};
const TAG_KEYS = {
  "multi-directory": "mode.tag.multiDirectory", "windows-access": "mode.tag.windowsAccess",
  "wsl-on-windows": "mode.tag.wslOnWindows", "bundle-unavailable": "mode.tag.bundleUnavailable",
};
const COMPACT_KEYS = {
  "wsl-a": "mode.compact.wslA", "wsl-b": "mode.compact.wslB",
  "legacy-wsl-a": "mode.compact.legacyA", "legacy-wsl-b": "mode.compact.legacyB",
  invalid: "mode.compact.invalid", "windows-access": "mode.compact.windowsAccess",
  "wsl-on-windows": "mode.compact.wslOnWindows", windows: "mode.compact.windows",
  other: "mode.compact.other", unknown: "mode.compact.unknown",
};
const TARGET_KEYS = { "wsl-a": "mode.target.wslA", "wsl-b": "mode.target.wslB", host: "mode.target.host" };
const TONE_KEYS = {
  "wsl-a": "modeToneA", "wsl-b": "modeToneB",
  "legacy-wsl-a": "modeToneLegacy", "legacy-wsl-b": "modeToneLegacy",
  invalid: "modeToneLegacy", "windows-access": "modeToneAccess",
  "wsl-on-windows": "modeToneA", windows: "modeToneWindows",
  other: "modeToneWindows", unknown: "modeToneWindows",
};

export const workspaceModeText = (t, mode) => t(WORKSPACE_KEYS[mode] ?? "mode.workspace.unknown");
export const migrationStateText = (t, state) => t(MIGRATION_KEYS[state] ?? "mode.migration.noRecord");
export const targetModeText = (t, target) => t(TARGET_KEYS[target] ?? "mode.target.host");
export const workspaceTagsText = (t, tags) => (tags ?? []).map((tag) => t(TAG_KEYS[tag] ?? "mode.tag.multiDirectory")).join(" · ");
export const compactModeText = (t, entry) => t(COMPACT_KEYS[entry.type] ?? "mode.compact.unknown");
export const sessionTypeText = (t, entry) => {
  let text = t(TYPE_KEYS[entry.type] ?? "mode.type.unknown");
  if (entry.type === "invalid" && entry.repair?.target !== undefined) text += ` → ${targetModeText(t, entry.repair.target)}`;
  if (entry.repair?.state === "converted") text += t("mode.convertedSuffix");
  return text;
};
export const mismatchText = (t, entry) => t(entry.type === "wsl-a" ? "mode.mismatch.aInB" : "mode.mismatch.bInA");

export function createModeUi(react, { useTranslate, Btn }) {
  const h = react.createElement;
  const { useState } = react;
  const titleOf = (t, entry) => [
    sessionTypeText(t, entry),
    entry.workspaceMode === undefined ? null : workspaceModeText(t, entry.workspaceMode),
    entry.workspaceMigration === undefined ? null : migrationStateText(t, entry.workspaceMigration.state),
    entry.mismatch === true ? mismatchText(t, entry) : null,
  ].filter((part) => part !== null).join(" · ");

  function SessionModeBadge({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useAutoRepair(sessionId, true);
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    if (entry === undefined) {
      const loading = snapshot.phase !== "error" && snapshot.phase !== "ready";
      return h("span", { style: { ...styles.modeChip, ...styles.modeChipMuted }, title: t(loading ? "mode.type.loading" : "mode.type.unavailable") },
        t(loading ? "mode.type.loading" : "mode.type.unavailable"));
    }
    const title = titleOf(t, entry);
    return h("span", { style: styles.modeBadge, title, "aria-label": title },
      h("span", { style: { ...styles.modeChip, ...(styles[TONE_KEYS[entry.type] ?? "modeToneWindows"] ?? {}) } }, sessionTypeText(t, entry)),
      entry.workspaceMode === undefined ? null : h("span", { style: styles.modeChipMuted }, workspaceModeText(t, entry.workspaceMode)),
      entry.mismatch === true ? h("span", { style: styles.modeChipWarning }, mismatchText(t, entry)) : null,
      entry.workspaceMigration === undefined ? null : h("span", { style: styles.modeChipMuted }, migrationStateText(t, entry.workspaceMigration.state)),
    );
  }

  function SessionRowMode({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useSnapshot();
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    if (entry === undefined) return null;
    const title = titleOf(t, entry);
    return h("span", {
      style: { ...styles.modeRowMark, ...(styles[TONE_KEYS[entry.type] ?? "modeToneWindows"] ?? {}) },
      title, "aria-label": title,
    }, compactModeText(t, entry));
  }

  function WorkspaceModeMark({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useSnapshot();
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    const workspace = entry?.workspaceId === undefined
      ? undefined
      : snapshot.data?.workspaces?.find((candidate) => candidate.workspaceId === entry.workspaceId);
    if (workspace === undefined) return null;
    const tags = workspaceTagsText(t, workspace.tags);
    const text = [workspaceModeText(t, workspace.mode), migrationStateText(t, workspace.migration.state), tags]
      .filter((part) => part.length > 0).join(" · ");
    const title = [workspace.title, text].filter((part) => typeof part === "string" && part.length > 0).join(" — ");
    return h("span", { style: styles.modeWorkspaceMark, title }, text);
  }

  function SessionModeBanner({ ctx, sessionId, modeStore }) {
    const t = useTranslate(ctx);
    const snapshot = modeStore.useAutoRepair(sessionId, true);
    const [dismissed, setDismissed] = useState(false);
    if (dismissed) return null;
    const entry = snapshot.data?.sessions?.find((candidate) => candidate.sessionId === sessionId);
    const data = snapshot.data;
    let text = null;
    let retry = false;
    if (data !== null) {
      if (data.policyAvailable !== true) text = t("mode.banner.policyUnavailable");
      else if (entry?.repair?.needed === true && data.repairSeam?.state === "inactive") text = t("mode.banner.seamUnavailable");
      else if (entry?.repair?.needed === true && data.autoRepair !== true) text = t("mode.banner.autoDisabled");
      else if (data.officialBundleAvailable === false && (entry?.workspaceMode === "wsl-b" || entry?.type === "wsl-b" || entry?.type === "legacy-wsl-b")) {
        text = t("mode.banner.bundleUnavailable");
      } else if (snapshot.repairing?.has(sessionId) === true) text = t("mode.repair.running");
      else if (entry?.repair?.state === "failed") {
        text = t("mode.banner.failed");
        retry = entry.repair.targetAvailable === true && data.autoRepair === true && data.policyAvailable === true;
      } else if (entry?.repair?.needed === true) {
        text = t("mode.banner.pending", { target: targetModeText(t, entry.repair.target) });
      } else if (entry?.mismatch === true) text = mismatchText(t, entry);
      else if (entry?.repair?.state === "converted") {
        text = t("mode.banner.converted", { target: targetModeText(t, entry.repair.target) });
      } else if (entry?.workspaceMigration?.state === "failed") text = t("mode.banner.migrationFailed");
      else if (entry?.workspaceMigration?.state === "pending") text = t("mode.banner.migrationPending");
    }
    if (text === null) return null;
    return h("div", { role: "status", style: styles.accessBanner },
      h("div", { style: styles.accessBannerBody },
        h("div", { style: styles.accessBannerTitle }, t("mode.banner.title")),
        h("div", { style: styles.accessBannerText }, text),
      ),
      h("div", { style: styles.accessBannerActions },
        retry ? h(Btn, { label: t("mode.banner.retry"), small: true, disabled: snapshot.repairing?.has(sessionId) === true, onClick: () => { void modeStore.repair(sessionId); } }) : null,
        h(Btn, { label: t("mode.banner.collapse"), small: true, onClick: () => setDismissed(true) }),
      ),
    );
  }

  return { SessionModeBadge, SessionRowMode, WorkspaceModeMark, SessionModeBanner };
}
```

- [ ] **Step 5: 接入 AccessModeBanner 与 slots**

`client/access-mode.js`：

- 引入 mode store 的 prop；在 `AccessModeBanner` 顶部调用 `const modeSnapshot = modeStore.useSnapshot();`。
- 计算 `modeEntry`；在现有 `if (state === null || dismissed) return null;` 之前（所有 hooks 之后）返回 null 当 `modeEntry?.repair?.needed === true`。这样旧 host-mode 警告不再与旧会话修复/模式 banner 重复；`windows-access` 仍是合法 host 模式，继续显示原有访问操作。
- 不再导出/渲染 `AccessModeBadge`；把返回改为 `{ AccessModeBanner }`（或保留未用函数但移除导出，二者择一；slot 必须移除）。

`client/index.js` 关键修改：

```js
import { createModeUi } from "./mode-ui.js";
import { createSessionModes } from "./session-modes.js";

// factory 内：
const { AccessModeBanner } = createAccessMode(react, { useTranslate, Btn });
const { SessionModeBadge, SessionRowMode, WorkspaceModeMark, SessionModeBanner } = createModeUi(react, { useTranslate, Btn });

// apply(ctx) 内：
const modeStore = createSessionModes(react);
modeStore.attach(ctx);
ctx.inject(["workspaces"], (scope) => {
  scope.effect(() => modeStore.watch(scope), "wsl-env: mode subscriptions");
});
ctx.inject(["remote"], (scope) => {
  scope.effect(() => modeStore.watchSettings(scope.remote ?? scope.get?.("remote")), "wsl-env: mode settings");
});
```

注册替换：

```js
ctx.slots.inject("conversation.session.header.utilities", function* () {
  yield ctx.slots.register(
    { name: "conversation.session.header.utilities", id: "wsl-env.session-mode-badge", order: 90 },
    (props) => h(SessionModeBadge, Object.assign({}, props, { ctx, modeStore })),
  );
});
ctx.slots.inject("sidebar.session.row.trailing", function* () {
  yield ctx.slots.register(
    { name: "sidebar.session.row.trailing", id: "wsl-env.session-mode-row", order: 20 },
    (props) => h(SessionRowMode, Object.assign({}, props, { ctx, modeStore })),
  );
});
ctx.slots.inject("conversation.hero.workspace.mark", function* () {
  yield ctx.slots.register(
    { name: "conversation.hero.workspace.mark", id: "wsl-env.workspace-mode", order: 80 },
    (props) => h(WorkspaceModeMark, Object.assign({}, props, { ctx, modeStore })),
  );
});
```

`conversation.input.dock` 保留 `AccessModeBanner` 的 id/order，并额外注册：

```js
ctx.slots.inject("conversation.input.dock", function* () {
  yield ctx.slots.register(
    { name: "conversation.input.dock", id: "wsl-env.access-mode", order: 90 },
    (props) => h(AccessModeBanner, Object.assign({}, props, { ctx, modeStore })),
  );
  yield ctx.slots.register(
    { name: "conversation.input.dock", id: "wsl-env.session-mode-banner", order: 91 },
    (props) => h(SessionModeBanner, Object.assign({}, props, { ctx, modeStore })),
  );
});
```

`client/types.d.ts` 加 mode store 类型别名：

```ts
type ClientModeStore = ReturnType<typeof import("./session-modes.js").createSessionModes>;
```

并把新组件的 props 写在其 JSDoc 上（例如 `@param {ClientReminderProps & { modeStore: ClientModeStore }}`；row/workspace 用 `{ sessionId: string, ctx: ClientContext, modeStore: ClientModeStore }`）。`client/ui.js` 的 `styles` 已在上一步添加。

- [ ] **Step 6: 更新测试 harness 与 slot 契约**

Node `test/client.test.mjs` 的 `loadClient` 加一个仅测试用的 fetch 包装：拦截 `/api/wsl-env/session-modes`（默认空快照，避免所有旧用例多出真实请求），`/repair` 返回成功；其他 URL 继续交给测试设置的 fetch。默认快照：

```js
let modeSnapshot = { ok: true, autoRepair: true, policyAvailable: true, repairSeam: { state: "active", reason: "test" }, workspaces: [], sessions: [] };
let testFetch = async () => { throw new Error("no request expected"); };
Object.defineProperty(sandbox, "fetch", {
  configurable: true,
  get: () => async (url, init) => {
    const path = String(url);
    if (path === "/api/wsl-env/session-modes") return new Response(JSON.stringify(modeSnapshot), { status: 200, headers: { "content-type": "application/json" } });
    if (path === "/api/wsl-env/session-modes/repair") return new Response(JSON.stringify({ ok: true, repaired: true }), { status: 200, headers: { "content-type": "application/json" } });
    return testFetch(url, init);
  },
  set: (next) => { testFetch = next; },
});
```

让 `loadClient` 返回的 harness 可设置 `modeSnapshot`（供新增模式用例使用），并在自动 repair 用例中通过它提供带 `sessions` 的快照。现有注册断言更新为包含两个额外 sidebar/hero slots、`wsl-env.session-mode-badge`，并断言旧的 `wsl-env.access-mode-badge` 不再注册。Node 新组件用例覆盖：type/workspace/mismatch 文案；只有 badge 触发 repair；row/workspace 不触发；banner 的 pending/failed/auto-off/bundle/seam/迁移分支。

Browser `test/browser/harness.js` 加：

- `SLOTS`：`row: "sidebar.session.row.trailing"`、`workspaceMark: "conversation.hero.workspace.mark"`、`modeBanner: { name: "conversation.input.dock", id: "wsl-env.session-mode-banner" }`；`render` 的对象形式额外按 `id` 选择 registration（现有 `key` 逻辑保留）。
- `window.fetch` 的 mode 分支（放在通用 `records.fetches.push` 之前），由 `config.modeSnapshot` 驱动；mode 请求不写入旧的 `records.fetches`，另用 `records.modeFetches`（`clear` 时清空）。默认空快照保证旧场景行为不变；mode 注册/`repair` 返回 `{ ok: true, repaired: true }`。
- `SLOTS` 渲染 props 沿用现有 `props`（sessionId/useSessions/useProjection）；组件从 `client/index.js` 的 render 闭包取得 `modeStore`。

Node `test/client.test.mjs` 的新组件用例通过 `registrations.find((entry) => entry.spec.id === "wsl-env.session-mode-banner")` 精确挂载新模式 banner（现有 `slotOf(name)` 仍返回第一个同名 registration，不能用于区分两个 dock banner）。

Browser `e2e` 增加场景：至少一个带 workspace/session 的 mode 快照挂载 badge/row/workspace mark/modeBanner，断言 type、workspace、迁移和 mismatch 文本；一个 legacy pending 场景断言只产生一次 repair POST（浏览器 harness 的 `records.modeFetches`），并断言 row/workspace 挂载本身不产生 POST；另覆盖坏快照/无 option 时的“模式不可用”状态。更新旧 badge/access-mode 相关断言到新槽位或新的 caption。`test/browser/coverage.mjs` 的客户端覆盖率门槛必须保持，新 `client/session-modes.js` 与 `client/mode-ui.js` 需由这些场景覆盖到各行/函数门槛。

`test/upstream-contract.test.mjs`：

- 在 fixture 的 `slotCatalog` 加 `sidebar.session.row.trailing`、`conversation.hero.workspace.mark`。
- 在 `extractClientContracts` 的期望结果加这两个 slot；旧 AccessModeBadge 只改变 header slot 的 id，不在 slot-name 列表中，slot-name 列表的其他项保持不变。

- [ ] **Step 7: 运行测试确认通过**

Run: `pnpm run build && node --test test/client-mode-ui.test.mjs test/client.test.mjs test/upstream-contract.test.mjs && pnpm run lint:types`
Expected: PASS。
Run: `pnpm run test:browser`
Expected: 功能用例通过；新文件满足既有覆盖率门槛（不降低 floor）。

- [ ] **Step 8: 提交**

```bash
git add client/mode-ui.js client/ui.js client/catalogs.js client/access-mode.js client/index.js client/types.d.ts test/client-mode-ui.test.mjs test/client.test.mjs test/browser/harness.js test/browser/e2e.test.mjs test/upstream-contract.test.mjs
git commit -m "feat: show session and workspace mode indicators"
```

---

### Task 9: WSL 环境面板模式总览

**Files:**
- Modify: `client/panel.js`（在现有迁移卡片内加模式总览）
- Modify: `client/index.js`（把 modeStore 传给 WslPanel）
- Modify: `client/catalogs.js`（panel 文案）
- Modify: `client/types.d.ts`（panel props）
- Modify: `test/client.test.mjs`、`test/browser/e2e.test.mjs`（面板模式断言）

**Interfaces:**
- Consumes: Task 7/8 的 mode store 与 label helpers；现有 `countState`/迁移 `actMigration`。
- Produces: WSL 环境面板显示所有可见工作区、类型/标签/迁移状态、会话类型计数；现有迁移 retry/rollback 保持不变。

Panel 的新 props/mode 数据同样需要 JSDoc 类型；本任务结束前运行 `pnpm run lint:types`。

- [ ] **Step 1: 写失败断言**

在 `test/client-mode-ui.test.mjs` 加一个纯 helper 用例（如果面板把计数抽成可导出的 `countSessionTypes`；否则用浏览器断言替代）：

```js
import { countSessionTypes } from "../client/mode-ui.js";

test("session type counts include every host type", () => {
  assert.deepEqual([...countSessionTypes([
    { type: "wsl-b" }, { type: "wsl-b" }, { type: "legacy-wsl-a" }, { type: "windows" },
  ]).entries()], [["wsl-b", 2], ["legacy-wsl-a", 1], ["windows", 1]]);
});
```

如果实现不导出 `countSessionTypes`，在 `client/mode-ui.js` 导出这个纯函数并在面板使用；不要用“仅测试的重复实现”。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/client-mode-ui.test.mjs`
Expected: FAIL — `countSessionTypes` missing / panel mode section missing in browser test.

- [ ] **Step 3: 实现面板模式段**

在 `client/panel.js` 顶部导入 label helpers：

```js
import {
  countSessionTypes,
  migrationStateText,
  sessionTypeText,
  workspaceModeText,
  workspaceTagsText,
} from "./mode-ui.js";
```

`createWslPanel` 内部的 `WslPanel({ ctx, modeStore })` 在现有 hooks 之后调用：

```js
const modeSnapshot = modeStore.useSnapshot();
```

在现有迁移 `Card` 的 children 开头（迁移数据条件分支之前）插入模式段：

```js
const modeData = modeSnapshot.data;
const modeRows = modeData === null
  ? h("div", { style: styles.hint }, modeSnapshot.phase === "error" ? t("mode.panel.error") : t("mode.panel.loading"))
  : modeData.workspaces.length === 0
    ? h("div", { style: styles.hint }, t("mode.panel.noWorkspaces"))
    : modeData.workspaces.map((workspace) => h("div", { key: workspace.workspaceId, style: styles.detail },
      `${workspace.title} — ${workspaceModeText(t, workspace.mode)} · ${migrationStateText(t, workspace.migration.state)}${workspace.tags.length === 0 ? "" : ` · ${workspaceTagsText(t, workspace.tags)}`}`,
    ));
const sessionRows = modeData === null
  ? null
  : [...countSessionTypes(modeData.sessions).entries()].map(([type, count]) => {
    const label = sessionTypeText(t, { type, repair: { needed: false, state: "none" } });
    return h("span", { key: type, style: styles.modeChipMuted }, `${count} × ${label}`);
  });
const modeSection = h("div", { style: { ...styles.detail, gap: 6 } },
  h("div", { style: styles.cardTitle }, t("mode.panel.title")),
  modeData === null ? modeRows : h("div", null,
    h("div", { style: styles.hint }, t("mode.panel.workspaces")),
    ...modeRows,
    h("div", { style: { ...styles.hint, marginTop: 6 } }, t("mode.panel.sessions")),
    h("div", { style: { display: "flex", gap: 4, flexWrap: "wrap" } }, ...sessionRows),
  ),
  h("div", { style: styles.hint },
    modeData?.policyAvailable === false ? t("mode.banner.policyUnavailable") : "",
    modeData?.repairSeam?.state === "inactive" ? t("mode.banner.seamUnavailable") : "",
  ),
  modeSnapshot.phase === "error"
    ? h(Btn, { label: t("mode.panel.retry"), small: true, onClick: () => { void modeStore.load(); } })
    : null,
);
```

把它作为 `Card` 的第一个 child（紧随 `h(Card, { title: t("card.migration") },` 之后），随后保留现有迁移数据分支、journal entries 和 retry/rollback 操作。这样即使迁移路由失败，模式总览仍可显示；失败/待处理原因在迁移区和 tooltip 中保留。

`client/index.js` 的 main 注册改为：

```js
() => h(WslPanel, { ctx, modeStore }),
```

`client/mode-ui.js` 导出：

```js
export function countSessionTypes(sessions) {
  const counts = new Map();
  for (const session of sessions) counts.set(session.type, (counts.get(session.type) ?? 0) + 1);
  return counts;
}
```

`client/catalogs.js` 加：

| key | 中文 | English |
| --- | --- | --- |
| `mode.panel.title` | 工作区与会话模式 | Workspace and session modes |
| `mode.panel.loading` | 模式读取中… | Loading modes… |
| `mode.panel.error` | 模式不可用 | Modes unavailable |
| `mode.panel.retry` | 重试 | Retry |
| `mode.panel.workspaces` | 工作区 | Workspaces |
| `mode.panel.sessions` | 会话类型 | Session types |
| `mode.panel.noWorkspaces` | 未发现工作区 | No workspaces |

`client/types.d.ts` 给 panel props 增加 `modeStore?: ClientModeStore`（实现中 index 会传入）；保持现有 `ClientPanelProps` 兼容。

- [ ] **Step 4: 运行测试**

Run: `pnpm run build && node --test test/client-mode-ui.test.mjs test/client.test.mjs && pnpm run lint:types`
Expected: PASS；现有面板断言若因卡片增多而不同，更新为保留旧迁移操作并新增模式断言。
Run: `pnpm run test:browser`
Expected: 面板场景断言所有工作区类型、迁移状态、会话类型计数和 retry 操作均可见；新 `client/mode-ui.js` 的计数函数被覆盖；不降低覆盖率 floor。

- [ ] **Step 5: 提交**

```bash
git add client/panel.js client/index.js client/catalogs.js client/types.d.ts client/mode-ui.js test/client-mode-ui.test.mjs test/client.test.mjs test/browser/e2e.test.mjs
git commit -m "feat: show mode overview in the WSL environment panel"
```

---

### Task 10: 真实桌面验证、双语文档与最终验收

**Files:**
- Modify: `docs/LIMITATIONS.md`、`docs/LIMITATIONS.zh.md`
- Modify: `docs/MIGRATION.md`、`docs/MIGRATION.zh.md`
- Modify: `docs/CONFIGURATION.md`、`docs/CONFIGURATION.zh.md`
- Modify: `docs/API.md`、`docs/API.zh.md`
- Modify: `docs/ARCHITECTURE.md`、`docs/ARCHITECTURE.zh.md`
- Modify: `docs/DIAGNOSTICS.md`、`docs/DIAGNOSTICS.zh.md`
- Modify: `README.md` 的相关说明，并同步 `docs/README.zh.md`
- Modify: `CHANGELOG.md`
- Create: `docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md`（probe/真实机器记录）

**Interfaces:**
- Consumes: Task 1–9 的最终实现与运行结果。
- Produces: 与实现一致的文档、probe 记录和完整验收证据。

- [ ] **Step 1: 先改中文文档，再对齐英文**

必须替换而不是追加矛盾说明：

- `docs/LIMITATIONS.md` 的“Pre-WSL-preset `standard` sessions stay as they are…”段和 `docs/MIGRATION.md` 的 “Pre-WSL-preset `standard` sessions”段：改为旧会话在打开/解析时按 cwd 自动修复到 A（或 B 占位目标），保留 header/ID/标题/历史；说明运行中 turn、目标缺失、自定义 preset、批准 Windows 访问/WSL-on-Windows 例外仍不自动改写。
- `docs/CONFIGURATION.md` / `.zh.md`：`wsl-session-modes` row 的 `repairLegacySessions`（默认 true）。
- `docs/API.md` / `.zh.md`：`GET /api/wsl-env/session-modes` 的快照字段（特别 `repair.targetAvailable`、`repairSeam`）、`POST /api/wsl-env/session-modes/repair` 的 `{sessionId}` 和错误 code（`AUTO_REPAIR_DISABLED`、`POLICY_UNAVAILABLE`、`SEAM_UNAVAILABLE`、`SESSION_NOT_FOUND`、`RUNNING`、`TARGET_UNAVAILABLE`、`RESOLVE_FAILED`、`REPAIR_FAILED`）。
- `docs/ARCHITECTURE.md` / `.zh.md`：新增 `session-mode-policy.ts`、`session-modes-state.ts`、`session-modes.ts`、`session-modes-route.ts`、`facade-method-stack.ts`、`session-mode-coordination.ts`、`session-mode-seam.ts`；列出 `sessionModes` 服务、`wslAccessPolicy` 服务与两个新路由；更新 R7/module inventory。
- `docs/DIAGNOSTICS.md` / `.zh.md`：说明转换审计路径、`session.mode-seam` doctor 行、`repairSeam` 快照字段和常见失败（bundle 缺失、seam 不活跃、policy 缺失、running）。
- 用户 README：加入“旧会话会自动修复、保留历史”“类型标记在哪看”“默认 B / 批准例外不变”的简短说明，中文与英文同步。
- `CHANGELOG.md`：记录自动修复、类型标记、repair/kill switch、doctor/probe。
- 若新增 route/export 影响 preset/peer/package 文档，按仓库既有 parity 文档更新。

文档规则：先中文后英文，保持 `enforcement: "partial"` 和 `FS_IO_ERROR` 契约；运行 `pnpm run lint:docs && pnpm run lint:links && pnpm run lint:requirements`。

- [ ] **Step 2: 记录真实 Host probe**

在 Windows Desktop 上运行 `pnpm run probe:session-mode`，将报告、命令、日期、plugin/DSH 版本和任何失败修复记录写入 `docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md`。至少包含：

- `SESSIONMODE seam=...` 的 seam 状态；
- 初始 session header `standard`、最终 `recorded=wsl`、`composed=wsl`；
- probe 退出码与报告路径；
- 如果失败，保存的 `.scratch/session-mode-boot.log` 与原因。

- [ ] **Step 3: 真实桌面验收（备份后做）**

Windows Desktop 验收前：

1. 备份所选旧会话的持久化目录/文件（不要动其他会话）、`storages/workspace.json`、`data/dsh-plugin-wsl-env/workspace-migration.json` 和 `session-mode-conversions.json`（如果存在）。记录备份路径。
2. 运行 `pnpm run sync:windows` 并重启 DSH；确认加载的是候选版本。
3. 只打开所选样本会话；验证后记录结果。不要为了测试批量打开 119 个旧会话。

样本与验收点：

- **`standard` + WSL UNC 旧会话**（如 dsh-wsl-test 的旧会话）：打开即转换为 `wsl`，历史/标题/ID/cwd 保留，header 仍为 `standard`，可以继续发消息/使用工具；头 badge 显示“旧会话已转”来源；如工作区为 B，显示 A/B 不匹配。
- **`standard` + B 占位旧会话**：目标为 `wsl-exec-host`；事件追加一次；B bundle 可用；UI 显示旧会话已转 B。
- **Windows 本地 / 批准 WSL-on-Windows**：Windows 本地会话不被自动改；`wslWindowsWorkspaces` 批准路径上的 A 会话不被自动改，显示 WSL-on-Windows 类型。
- **Windows 访问**：若现有样本可验证，host 会话保留且类型显示 Windows 访问；不触发旧会话修复。
- **新会话**：B 工作区新会话仍为 B，A 工作区/批准路径新会话行为不变；`preset-consent`/access-mode 操作仍可用。
- **所有 UI 位置**：会话头 badge、侧栏行 mark、新建会话 workspace mark、WSL 面板工作区列表/迁移状态/会话类型计数、当前会话 banner 均可见且用本地化文案；旧 host-mode 警告不再和旧会话修复重复。
- **A/B 不匹配**：A 会话在 B 工作区、B 会话在 A 工作区都有标记；有效会话不被转换。
- **迁移状态/异常**：已迁移、跳过、失败、已回滚、待处理、默认 B、无记录、不适用在面板/工作区 mark 中可见；失败/待处理 banner 可显示。
- **只打开当前会话触发修复**：仅浏览侧栏/面板不产生修复；当前会话打开后才出现 selection event 和审计（注意：如果 UI 打开路径已触发 resolve，仍应只有一次）。
- **运行中会话**：若可安全构造，运行 turn 时不被切换；界面显示忙碌/待处理。
- **kill switch**：临时将 `repairLegacySessions: false`，重启后旧会话只显示待修复/自动关闭提示，不追加事件；恢复 `true` 并重启。
- **性能**：约 480 个会话的 `GET /api/wsl-env/session-modes` 请求耗时/载荷可接受，不读取每个会话日志。
- **诊断**：面板/doctor 显示 `session.mode-seam` 状态；`session.preset-seam` 仍正常。

若真实验收发现旧会话转换后的工具/历史/标题异常，先停止，不合并；保留备份与 audit，修复并重新验证。

- [ ] **Step 4: 全量验证**

Run:

```bash
pnpm run build && pnpm test
pnpm run test:browser
pnpm run check:preset-release
pnpm run check:upstream
```

Expected:

- `build` 不产生 lib/client.js 漂移；
- `test` 全绿（文档/link/style/types/单测）；
- `test:browser` 功能用例通过且新 Client 文件满足覆盖率 floor，不降低任何 floor；
- `check:preset-release`/`check:upstream` 通过（如新 slot 契约需要维护，先修正测试 fixture 与实际契约）；
- 真实 Desktop 验收表和 probe 记录已写入文档。

- [ ] **Step 5: 最终审阅与提交**

审阅最终 diff：确认没有手改 `lib/`/`client.js`，没有新增未记录依赖，旧 `repairLegacySessions`/audit 文档与代码一致；确认之前的 LIMITATIONS/MIGRATION 旧“旧会话不改写”说法已经移除。提交：

```bash
git add docs README.md CHANGELOG.md docs/superpowers/probe-runs/2026-12-24-session-mode-repair.md
git commit -m "docs: document session mode repair and validation"
```

如创建了分支/工作树，按仓库的 finishing-a-development-branch 流程汇总；推送前确认 `git status` 没有未提交变更，推送后用 `git ls-remote` 确认。

---
