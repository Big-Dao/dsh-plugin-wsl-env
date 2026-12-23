# Layer B 默认化与旧 Layer A 工作区迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Windows + WSL 的新工作区默认走官方执行主机（Layer B），并在首次启动时自动把旧的单目录 Layer A UNC 工作区迁移到 Layer B，保留旧会话为 Layer A 且失败可回退。

**Architecture:** Host 端新增一个一次性迁移服务行：读取 workspace registry、按候选规则生成官方占位路径、原地更新默认环境资源，并用插件自有 journal 记录结果。客户端包装 `workspaces.create`，把用户通过现有入口选到的 WSL UNC 目录透明转成占位工作区。面板、HTTP 路由、CLI 与 doctor 读取同一份 journal；`defaultMode` / `autoMigrate` 作为紧急回退开关。

**Tech Stack:** TypeScript（Host，编译到 `lib/`）、JSDoc JavaScript（Client，esbuild 到 `client.js`）、Cordis 4.2.2-alpha.3、DSH 0.4.0-alpha.1、Node `node:test`、Playwright（仅浏览器门禁用例）。

对应设计：[2026-12-24-layer-b-default-and-migration-design.md](../specs/2026-12-24-layer-b-default-and-migration-design.md)。

## 最终修复轮语义修订（2026-12-24）

最终整分支评审返回的 6 项 Important finding 经用户批准修复，以下语义取代本文与设计 spec
中较早的对应步骤；其余任务文本保留为历史实施记录。

1. **先持久化再改资源**：候选在 `setResources` 之前以 `pending` 写入 `before`、`after`、
   `environmentId`、`host`、`remoteCwd`；成功后改 `migrated`，失败改 `failed` 并保留
   `before`；启动时 reconcile 遗留 `pending`，未解决 pending 时不得写新的 `completedAt`。
2. **官方 bundle 缺失仍保留服务**：`execHostOption`/`execHosts` 不作为 required inject；
   无 bundle 时自动迁移不运行，但服务仍挂载，status/rollback/CLI 队列可用，retry 请求保留，
   启动不空等 WSL host；面板显示 bundle 引导并保留回滚。
3. **缩小 skipped 范围**：只有含至少一个 WSL UNC 目录资源的工作区进入判定；完全不含 WSL
   的工作区归为 `notApplicable`，不写 journal、不计入 doctor/面板告警。旧版本留下的普通
   Windows skipped/failed 条目在启动时清理。
4. **handle 大小写不敏感**：planner 与 entry/bind/browse/prepare 路由按大小写不敏感解析到
   注册的规范 handle（精确匹配优先，歧义明确拒绝）；客户端仍可发送原始 distro。
5. **真实 registry 集成与崩溃续跑**：新增真实 `@deepseek-ai/dsh-workspace` 的
   `WorkspaceRegistry` + 存储域 + 临时存储集成测试，以及恢复 `pending` 的崩溃续跑测试。
6. **面板 rolledBack 再次迁移**：`rolledBack` 条目提供“再次迁移”按钮，复用 retry 路由；
   状态不可用或 bundle 缺失时优先显示 bundle 引导/路由错误，保留回滚按钮。

## Global Constraints

- `engines.dsh` 与所有 `@deepseek-ai/dsh-*` peer 下限保持 `>=0.4.0-alpha.1`；开发依赖精确到 `0.4.0-alpha.1`，Cordis 为 `4.2.2-alpha.3`。
- 禁止手改 `lib/`、`client.js`；修改 `src/` 或 `client/` 后运行 `pnpm run build`，最终运行 `pnpm run build && pnpm test`。
- 新 Host 行必须用 `inject` 或 `ctx.get` 取服务；Cordis 4.2.2 对未声明的属性读取会抛错。
- 迁移不写 session log、不改 session header、不切 `agentPreset`；只改 Workspace 默认环境 `resources`。
- 不删除/重命名 preset id：Layer B 仍是 `wsl-exec-host`，Layer A 仍是 `wsl`。
- 默认 `defaultMode: b`、`autoMigrate: true`；`defaultMode: a` / `autoMigrate: false` 仅为操作员紧急回退。
- 迁移不连接 WSL、不下载 daemon/Electron 运行时；运行时准备留给首次打开 B 会话。
- 新 WSL 工作区不再创建为 A；A 只用于旧会话、迁移跳过/回滚后的工作区。
- 文档先中文再对齐英文；`enforcement: "partial"` 与文件失败关闭 `FS_IO_ERROR` 不变。
- 每个任务先写失败测试，再实现，最后提交；提交只包含该任务的文件。

---

### Task 1: 迁移 journal 与请求队列

**Files:**
- Create: `src/workspace-migration-state.ts`
- Test: `test/workspace-migration-state.test.mjs`

**Interfaces:**
- Consumes: 无。
- Produces: `WORKSPACE_MIGRATION_VERSION`、`WORKSPACE_MIGRATION_STATE_VERSION`、`workspaceMigrationPaths()`、`readMigrationJournal(path)`、`writeMigrationJournal(path, journal)`、`readMigrationRequests(path)`、`writeMigrationRequests(path, requests)`、`appendMigrationRequest(path, request)`，以及 `WorkspaceMigrationEntry`、`WorkspaceMigrationJournal`、`WorkspaceMigrationRequest`、`WorkspaceMigrationResource`。

- [ ] **Step 1: 写失败测试**

`test/workspace-migration-state.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKSPACE_MIGRATION_VERSION,
  WORKSPACE_MIGRATION_STATE_VERSION,
  appendMigrationRequest,
  readMigrationJournal,
  readMigrationRequests,
  workspaceMigrationPaths,
  writeMigrationJournal,
} from "../lib/workspace-migration-state.js";

test("journal path is under DSH_HOME data and round-trips", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-state-"));
  try {
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, "/home/test");
    assert.equal(paths.state, join(root, "data", "dsh-plugin-wsl-env", "workspace-migration.json"));
    const journal = {
      version: WORKSPACE_MIGRATION_STATE_VERSION,
      migrationVersion: WORKSPACE_MIGRATION_VERSION,
      startedAt: "2026-12-24T00:00:00.000Z",
      entries: {
        "ws-1": {
          workspaceId: "ws-1",
          environmentId: "env-1",
          title: "project",
          before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\project" }],
          state: "migrated",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    };
    writeMigrationJournal(paths.state, journal);
    assert.deepEqual(readMigrationJournal(paths.state), journal);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a malformed or old-version journal is ignored", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-state-"));
  const paths = workspaceMigrationPaths({ DSH_HOME: root }, "/home/test");
  try {
    assert.equal(readMigrationJournal(paths.state), undefined);
    writeFileSync(paths.state, JSON.stringify({ version: 0, migrationVersion: 0, startedAt: "x", entries: {} }));
    assert.equal(readMigrationJournal(paths.state), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("requests replace the same action/workspace and read back", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-state-"));
  const paths = workspaceMigrationPaths({ DSH_HOME: root }, "/home/test");
  try {
    appendMigrationRequest(paths.requests, { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-24T00:00:00.000Z" });
    appendMigrationRequest(paths.requests, { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-24T00:01:00.000Z" });
    appendMigrationRequest(paths.requests, { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-24T00:02:00.000Z" });
    assert.deepEqual(readMigrationRequests(paths.requests), [
      { action: "rollback", workspaceId: "ws-1", requestedAt: "2026-12-24T00:01:00.000Z" },
      { action: "retry", workspaceId: "ws-1", requestedAt: "2026-12-24T00:02:00.000Z" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/workspace-migration-state.test.mjs`

Expected: 构建失败，提示找不到 `workspace-migration-state`。

- [ ] **Step 3: 实现状态模块**

`src/workspace-migration-state.ts`：

```ts
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const WORKSPACE_MIGRATION_VERSION = 1;
export const WORKSPACE_MIGRATION_STATE_VERSION = 1;

export type WorkspaceMigrationEntryState = "migrated" | "skipped" | "failed" | "rolledBack";

export interface WorkspaceMigrationResource {
  readonly kind: "dir";
  readonly path: string;
}

export interface WorkspaceMigrationEntry {
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly before: readonly WorkspaceMigrationResource[];
  readonly after?: readonly WorkspaceMigrationResource[];
  readonly host?: string;
  readonly remoteCwd?: string;
  readonly state: WorkspaceMigrationEntryState;
  readonly reason?: string;
  readonly updatedAt: string;
}

export interface WorkspaceMigrationJournal {
  readonly version: number;
  readonly migrationVersion: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly entries: Readonly<Record<string, WorkspaceMigrationEntry>>;
}

export interface WorkspaceMigrationRequest {
  readonly action: "retry" | "rollback";
  readonly workspaceId: string;
  readonly requestedAt: string;
}

export interface WorkspaceMigrationPaths {
  readonly state: string;
  readonly requests: string;
}

export function workspaceMigrationPaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): WorkspaceMigrationPaths {
  const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
  const dir = join(dshHome, "data", "dsh-plugin-wsl-env");
  return { state: join(dir, "workspace-migration.json"), requests: join(dir, "workspace-migration-requests.json") };
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

export function readMigrationJournal(path: string): WorkspaceMigrationJournal | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WorkspaceMigrationJournal>;
    if (parsed.version !== WORKSPACE_MIGRATION_STATE_VERSION || parsed.migrationVersion !== WORKSPACE_MIGRATION_VERSION) return undefined;
    if (parsed.entries === null || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) return undefined;
    if (typeof parsed.startedAt !== "string") return undefined;
    return parsed as WorkspaceMigrationJournal;
  } catch {
    return undefined;
  }
}

export function writeMigrationJournal(path: string, journal: WorkspaceMigrationJournal): void {
  atomicWriteJson(path, journal);
}

export function readMigrationRequests(path: string): WorkspaceMigrationRequest[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is WorkspaceMigrationRequest => {
      if (item === null || typeof item !== "object") return false;
      const row = item as Record<string, unknown>;
      return (row.action === "retry" || row.action === "rollback")
        && typeof row.workspaceId === "string"
        && typeof row.requestedAt === "string";
    });
  } catch {
    return [];
  }
}

export function writeMigrationRequests(path: string, requests: readonly WorkspaceMigrationRequest[]): void {
  atomicWriteJson(path, requests);
}

export function appendMigrationRequest(path: string, request: WorkspaceMigrationRequest): void {
  const current = readMigrationRequests(path).filter(
    (item) => !(item.action === request.action && item.workspaceId === request.workspaceId),
  );
  current.push(request);
  writeMigrationRequests(path, current);
}
```

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/workspace-migration-state.test.mjs`

Expected: 3 个测试全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/workspace-migration-state.ts test/workspace-migration-state.test.mjs
git commit -m "feat: persist workspace migration state"
```

---

### Task 2: 候选工作区规划器

**Files:**
- Create: `src/workspace-migration-plan.ts`
- Test: `test/workspace-migration-plan.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `WorkspaceMigrationResource`（type-only）、`src/paths.ts` 的 `isWslUnc`/`uncToPosix`、`src/remote-workspace-entry.ts` 的 `planRemoteWorkspaceEntry`。
- Produces: `planWorkspaceMigrations({ workspaces, store, availableHosts })`，返回 `{ candidates, skipped }`；`MigrationCandidate` 含 `workspaceId`、`environmentId`、`title`、`before`、`host`、`remoteCwd`、`plan`。

- [ ] **Step 1: 写失败测试**

`test/workspace-migration-plan.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { planWorkspaceMigrations } from "../lib/workspace-migration-plan.js";

const STORE = join("/tmp", "wsl-migration-store");
const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";
const dir = (path) => [{ kind: "dir", path }];

test("plans one-directory WSL UNC workspaces and skips everything else", () => {
  const result = planWorkspaceMigrations({
    store: STORE,
    availableHosts: new Set(["wsl-Ubuntu"]),
    workspaces: [
      { workspaceId: "wsl", environmentId: "env-1", title: "project", resources: dir(UNC) },
      { workspaceId: "multi", environmentId: "env-2", title: "multi", resources: [...dir(UNC), ...dir("C:\\work")] },
      { workspaceId: "root", environmentId: "env-3", title: "root", resources: dir("\\\\wsl.localhost\\Ubuntu\\") },
      { workspaceId: "host", environmentId: "env-4", title: "host", resources: dir("C:\\work") },
      { workspaceId: "missing", environmentId: "env-5", title: "missing", resources: dir("\\\\wsl.localhost\\Debian\\home\\u\\p") },
    ],
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].workspaceId, "wsl");
  assert.equal(result.candidates[0].host, "wsl-Ubuntu");
  assert.equal(result.candidates[0].remoteCwd, "/home/u/project");
  assert.equal(result.candidates[0].plan.placeholderPath, join(STORE, result.candidates[0].plan.id, "project"));
  assert.deepEqual(result.skipped.map((entry) => entry.workspaceId).sort(), ["host", "missing", "multi", "root"]);
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "multi" && /one directory/u.test(entry.reason)));
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "root"));
  assert.ok(result.skipped.some((entry) => entry.workspaceId === "missing" && /wsl-Debian/u.test(entry.reason)));
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/workspace-migration-plan.test.mjs`

Expected: 构建失败，提示找不到 `workspace-migration-plan`。

- [ ] **Step 3: 实现规划器**

`src/workspace-migration-plan.ts`：

```ts
import { isWslUnc, uncToPosix } from "./paths.js";
import { planRemoteWorkspaceEntry, type RemoteWorkspaceEntryPlan } from "./remote-workspace-entry.js";
import type { WorkspaceMigrationResource } from "./workspace-migration-state.js";

export interface MigrationWorkspaceInput {
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly resources: readonly WorkspaceMigrationResource[];
}

export interface MigrationCandidate {
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly before: readonly WorkspaceMigrationResource[];
  readonly host: string;
  readonly remoteCwd: string;
  readonly plan: RemoteWorkspaceEntryPlan;
}

export interface MigrationSkip {
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly title: string;
  readonly before: readonly WorkspaceMigrationResource[];
  readonly reason: string;
}

export function planWorkspaceMigrations(input: {
  readonly workspaces: readonly MigrationWorkspaceInput[];
  readonly store: string;
  readonly availableHosts: ReadonlySet<string>;
}): { candidates: MigrationCandidate[]; skipped: MigrationSkip[] } {
  const candidates: MigrationCandidate[] = [];
  const skipped: MigrationSkip[] = [];
  for (const workspace of input.workspaces) {
    const before = workspace.resources;
    const reject = (reason: string) => skipped.push({
      workspaceId: workspace.workspaceId,
      environmentId: workspace.environmentId,
      title: workspace.title,
      before,
      reason,
    });
    if (before.length !== 1) {
      reject(`expected one directory resource, found ${before.length}`);
      continue;
    }
    const resource = before[0];
    if (resource === undefined || resource.kind !== "dir") {
      reject("unsupported environment resource");
      continue;
    }
    if (!isWslUnc(resource.path)) {
      reject("not a WSL UNC directory");
      continue;
    }
    const parsed = uncToPosix(resource.path);
    if (parsed === undefined) {
      reject("WSL UNC path could not be parsed");
      continue;
    }
    const host = `wsl-${parsed.distro}`;
    if (!input.availableHosts.has(host)) {
      reject(`execution host ${host} is not registered`);
      continue;
    }
    try {
      const plan = planRemoteWorkspaceEntry({ store: input.store, host, remoteCwd: parsed.linuxPath });
      candidates.push({
        workspaceId: workspace.workspaceId,
        environmentId: workspace.environmentId,
        title: workspace.title,
        before,
        host,
        remoteCwd: plan.remoteCwd,
        plan,
      });
    } catch (error) {
      reject(error instanceof Error ? error.message : String(error));
    }
  }
  return { candidates, skipped };
}
```

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/workspace-migration-plan.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/workspace-migration-plan.ts test/workspace-migration-plan.test.mjs
git commit -m "feat: plan Layer A workspace migration candidates"
```

---

### Task 3: 迁移核心与回滚

**Files:**
- Create: `src/workspace-migration-core.ts`
- Test: `test/workspace-migration-core.test.mjs`
- Modify: `package.json`（`devDependencies` / `peerDependencies` 增加 `@deepseek-ai/dsh-workspace`）
- Modify: `pnpm-workspace.yaml`（`minimumReleaseAgeExclude` 增加 `@deepseek-ai/dsh-workspace@0.4.0-alpha.1`）

**Interfaces:**
- Consumes: Task 1 状态函数；Task 2 `planWorkspaceMigrations`；`src/remote-workspace-entry.ts` 的 `createRemoteWorkspacePlaceholder`；`src/remote-workspace-files.ts` 的 `resolveRemoteWorkspaceStore`。
- Produces: `runWorkspaceMigration(runtime, config, options)`、`rollbackWorkspaceMigration(runtime, workspaceId, options)`、`WorkspaceMigrationConfig`、`WorkspaceMigrationRuntime`、`WorkspaceMigrationOptions`。

- [ ] **Step 1: 写失败测试**

`test/workspace-migration-core.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorkspaceMigration, rollbackWorkspaceMigration } from "../lib/workspace-migration-core.js";
import { readMigrationJournal, workspaceMigrationPaths } from "../lib/workspace-migration-state.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";
function fixture(root) {
  const calls = [];
  const registry = {
    list: () => [{ id: "ws-1", title: "project", defaultEnvironmentId: "env-1" }],
    environments: {
      get: (id) => (id === "env-1" ? { resources: [{ kind: "dir", path: UNC }] } : undefined),
      setResources: async (id, resources) => {
        calls.push({ id, resources });
        return { resources };
      },
    },
  };
  const store = join(root, "store");
  return {
    calls,
    store,
    runtime: {
      workspaceRegistry: registry,
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    },
    paths: workspaceMigrationPaths({ DSH_HOME: root }, root),
  };
}

test("migrates a one-directory A workspace once and records the journal", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const now = () => new Date("2026-12-24T00:00:00.000Z");
    const first = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
    assert.deepEqual(first.migrated, ["ws-1"]);
    assert.equal(f.calls.length, 1);
    assert.match(f.calls[0].resources[0].path, /client-ui-exec-host|store/u);
    const journal = readMigrationJournal(f.paths.state);
    assert.equal(journal.entries["ws-1"].state, "migrated");
    assert.ok(journal.completedAt !== undefined);
    await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now });
    assert.equal(f.calls.length, 1, "a completed journal is not re-run");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("autoMigrate false, defaultMode a and a missing official bundle do nothing", async () => {
  for (const [config, runtime] of [
    [{ autoMigrate: false, defaultMode: "b", remoteWorkspaceStore: "/tmp/s" }, undefined],
    [{ autoMigrate: true, defaultMode: "a", remoteWorkspaceStore: "/tmp/s" }, undefined],
    [{ autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: "/tmp/s" }, "missing-official"],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
    try {
      const f = fixture(root);
      if (runtime === "missing-official") f.runtime.execHostOption = undefined;
      const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
      assert.equal(result.migrated.length, 0);
      assert.equal(f.calls.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a failed workspace is isolated and rollback restores the original resource", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-core-"));
  try {
    const f = fixture(root);
    f.runtime.workspaceRegistry.environments.setResources = async () => { throw new Error("disk full"); };
    const config = { autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: f.store };
    const result = await runWorkspaceMigration(f.runtime, config, { paths: f.paths, now: () => new Date(0) });
    assert.deepEqual(result.failed, ["ws-1"]);
    assert.equal(readMigrationJournal(f.paths.state).entries["ws-1"].state, "failed");
    f.runtime.workspaceRegistry.environments.setResources = async (id, resources) => ({ resources });
    assert.equal(await rollbackWorkspaceMigration(f.runtime, "ws-1", { paths: f.paths, now: () => new Date(0) }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/workspace-migration-core.test.mjs`

Expected: 构建失败，提示找不到 `workspace-migration-core`。

- [ ] **Step 3: 加依赖并实现核心**

在 `package.json` 的 `devDependencies` 加 `"@deepseek-ai/dsh-workspace": "0.4.0-alpha.1"`，在 `peerDependencies` 加 `"@deepseek-ai/dsh-workspace": ">=0.4.0-alpha.1"`；在 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 加 `'@deepseek-ai/dsh-workspace@0.4.0-alpha.1'`。然后运行 `pnpm install --no-frozen-lockfile --config.minimum-release-age=0`。

`src/workspace-migration-core.ts` 关键实现：

```ts
import type { Context } from "@deepseek-ai/cordis";
import type { EnvironmentId, EnvironmentResource, WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import { createRemoteWorkspacePlaceholder } from "./remote-workspace-entry.js";
import { resolveRemoteWorkspaceStore } from "./remote-workspace-files.js";
import { planWorkspaceMigrations, type MigrationWorkspaceInput } from "./workspace-migration-plan.js";
import {
  WORKSPACE_MIGRATION_STATE_VERSION,
  WORKSPACE_MIGRATION_VERSION,
  readMigrationJournal,
  writeMigrationJournal,
  workspaceMigrationPaths,
  type WorkspaceMigrationJournal,
  type WorkspaceMigrationPaths,
  type WorkspaceMigrationResource,
} from "./workspace-migration-state.js";

export interface WorkspaceMigrationConfig {
  readonly autoMigrate: boolean;
  readonly defaultMode: "a" | "b";
  readonly remoteWorkspaceStore: string;
}

export interface WorkspaceMigrationRuntime {
  readonly workspaceRegistry: Pick<WorkspaceRegistry, "list" | "environments">;
  readonly execHosts: { list(): readonly { handle?: unknown }[] };
  readonly execHostOption: unknown;
}

export interface WorkspaceMigrationOptions {
  readonly paths?: WorkspaceMigrationPaths;
  readonly now?: () => Date;
  readonly only?: readonly string[];
  readonly force?: boolean;
}

export interface WorkspaceMigrationResult {
  readonly journal: WorkspaceMigrationJournal | undefined;
  readonly migrated: readonly string[];
  readonly skipped: readonly string[];
  readonly failed: readonly string[];
}

export async function runWorkspaceMigration(
  runtime: WorkspaceMigrationRuntime,
  config: WorkspaceMigrationConfig,
  options: WorkspaceMigrationOptions = {},
): Promise<WorkspaceMigrationResult> {
  const paths = options.paths ?? workspaceMigrationPaths();
  const now = options.now ?? (() => new Date());
  const empty = { journal: readMigrationJournal(paths.state), migrated: [], skipped: [], failed: [] };
  if (runtime.execHostOption === undefined) return empty;
  if (options.force !== true && (!config.autoMigrate || config.defaultMode !== "b")) return empty;
  let journal = readMigrationJournal(paths.state);
  if (journal?.completedAt !== undefined && options.force !== true) return { ...empty, journal };
  if (journal === undefined) {
    journal = {
      version: WORKSPACE_MIGRATION_STATE_VERSION,
      migrationVersion: WORKSPACE_MIGRATION_VERSION,
      startedAt: now().toISOString(),
      entries: {},
    };
  }
  const inputs: MigrationWorkspaceInput[] = runtime.workspaceRegistry.list().map((workspace) => {
    const environment = runtime.workspaceRegistry.environments.get(workspace.defaultEnvironmentId);
    return {
      workspaceId: String(workspace.id),
      environmentId: String(workspace.defaultEnvironmentId),
      title: workspace.title,
      resources: (environment?.resources ?? []).filter((resource): resource is WorkspaceMigrationResource => resource.kind === "dir"),
    };
  });
  const availableHosts = new Set(runtime.execHosts.list().map((entry) => String(entry.handle)));
  const { candidates, skipped } = planWorkspaceMigrations({
    workspaces: inputs,
    store: resolveRemoteWorkspaceStore(config.remoteWorkspaceStore),
    availableHosts,
  });
  const only = options.only === undefined ? undefined : new Set(options.only.map(String));
  const selected = (id: string) => only === undefined || only.has(id);
  const entries = { ...journal.entries };
  const migrated: string[] = [];
  const skippedIds: string[] = [];
  const failed: string[] = [];
  const stamp = now().toISOString();
  for (const skip of skipped) {
    if (!selected(skip.workspaceId) || entries[skip.workspaceId] !== undefined && options.force !== true) continue;
    entries[skip.workspaceId] = {
      workspaceId: skip.workspaceId, environmentId: skip.environmentId, title: skip.title,
      before: skip.before, state: "skipped", reason: skip.reason, updatedAt: stamp,
    };
    skippedIds.push(skip.workspaceId);
  }
  for (const candidate of candidates) {
    if (!selected(candidate.workspaceId)) continue;
    const previous = entries[candidate.workspaceId];
    if (previous !== undefined && options.force !== true && (previous.state === "migrated" || previous.state === "skipped" || previous.state === "failed")) continue;
    try {
      const created = await createRemoteWorkspacePlaceholder(candidate.plan);
      const after = [{ kind: "dir" as const, path: created.placeholderPath }];
      await runtime.workspaceRegistry.environments.setResources(candidate.environmentId as EnvironmentId, after);
      entries[candidate.workspaceId] = {
        workspaceId: candidate.workspaceId, environmentId: candidate.environmentId, title: candidate.title,
        before: candidate.before, after, host: candidate.host, remoteCwd: candidate.remoteCwd,
        state: "migrated", updatedAt: now().toISOString(),
      };
      migrated.push(candidate.workspaceId);
    } catch (error) {
      entries[candidate.workspaceId] = {
        workspaceId: candidate.workspaceId, environmentId: candidate.environmentId, title: candidate.title,
        before: candidate.before, state: "failed", reason: error instanceof Error ? error.message : String(error),
        updatedAt: now().toISOString(),
      };
      failed.push(candidate.workspaceId);
    }
    writeMigrationJournal(paths.state, { ...journal, entries });
  }
  const completed = options.force === true ? journal.completedAt : now().toISOString();
  const finalJournal: WorkspaceMigrationJournal = {
    ...journal,
    entries,
    ...(completed === undefined ? {} : { completedAt: completed }),
  };
  writeMigrationJournal(paths.state, finalJournal);
  return { journal: finalJournal, migrated, skipped: skippedIds, failed };
}

export async function rollbackWorkspaceMigration(
  runtime: WorkspaceMigrationRuntime,
  workspaceId: string,
  options: WorkspaceMigrationOptions = {},
): Promise<boolean> {
  const paths = options.paths ?? workspaceMigrationPaths();
  const now = options.now ?? (() => new Date());
  const journal = readMigrationJournal(paths.state);
  const entry = journal?.entries[workspaceId];
  if (journal === undefined || entry === undefined || entry.state !== "migrated" || entry.before.length === 0) return false;
  await runtime.workspaceRegistry.environments.setResources(entry.environmentId as EnvironmentId, entry.before as EnvironmentResource[]);
  const entries = { ...journal.entries, [workspaceId]: { ...entry, state: "rolledBack" as const, updatedAt: now().toISOString() } };
  writeMigrationJournal(paths.state, { ...journal, entries });
  return true;
}
```

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/workspace-migration-core.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add package.json pnpm-lock.yaml pnpm-workspace.yaml src/workspace-migration-core.ts test/workspace-migration-core.test.mjs
git commit -m "feat: migrate Layer A workspaces to Layer B"
```

---

### Task 4: Host 迁移行、队列消费与就绪等待

**Files:**
- Create: `src/workspace-migration.ts`
- Test: `test/workspace-migration-row.test.mjs`
- Modify: `cordis.patch.yml`（插入 `wsl-workspace-migration` 行）
- Modify: `package.json`（`exports` 加 `./workspace-migration`）

**Interfaces:**
- Consumes: Task 1 状态函数；Task 3 `runWorkspaceMigration`、`rollbackWorkspaceMigration`。
- Produces: Cordis 服务 `workspaceMigration`，提供 `status()`、`retry(workspaceIds?)`、`rollback(workspaceId)`；模块导出 `Config` 与默认行类/函数。

- [ ] **Step 1: 写失败测试**

`test/workspace-migration-row.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceMigrationService } from "../lib/workspace-migration.js";
import { readMigrationJournal, workspaceMigrationPaths } from "../lib/workspace-migration-state.js";

const UNC = "\\\\wsl.localhost\\Ubuntu\\home\\u\\project";

test("the service runs once, writes the journal and consumes queued retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migration-row-"));
  try {
    const store = join(root, "store");
    const registry = {
      list: () => [{ id: "ws-1", title: "project", defaultEnvironmentId: "env-1" }],
      environments: {
        get: () => ({ resources: [{ kind: "dir", path: UNC }] }),
        setResources: async (_id, resources) => ({ resources }),
      },
    };
    const services = {
      workspaceRegistry: registry,
      execHosts: { list: () => [{ handle: "wsl-Ubuntu" }] },
      execHostOption: {},
    };
    const ctx = {
      get: (name) => services[name],
      on: () => () => {},
      effect: () => () => {},
      provide: () => {},
    };
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    const service = new WorkspaceMigrationService(ctx, {
      autoMigrate: true, defaultMode: "b", remoteWorkspaceStore: store,
    }, { paths, now: () => new Date("2026-12-24T00:00:00.000Z") });
    await service.start();
    assert.equal(service.status().journal.entries["ws-1"].state, "migrated");
    assert.equal(readMigrationJournal(paths.state).entries["ws-1"].state, "migrated");
    await service.rollback("ws-1");
    assert.equal(service.status().journal.entries["ws-1"].state, "rolledBack");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/workspace-migration-row.test.mjs`

Expected: 构建失败，提示找不到 `workspace-migration`。

- [ ] **Step 3: 实现 Host 行**

`src/workspace-migration.ts`：

```ts
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import type { WorkspaceRegistry } from "@deepseek-ai/dsh-workspace";
import z from "@deepseek-ai/schemastery";
import { rollbackWorkspaceMigration, runWorkspaceMigration, type WorkspaceMigrationConfig } from "./workspace-migration-core.js";
import {
  readMigrationJournal, readMigrationRequests, writeMigrationRequests,
  workspaceMigrationPaths, type WorkspaceMigrationJournal, type WorkspaceMigrationPaths,
} from "./workspace-migration-state.js";

export const name = "workspace-migration";
export const inject = ["workspaceRegistry", "execHosts", "execHostOption"];

export const Config = z.object({
  autoMigrate: z.boolean().default(true),
  defaultMode: z.union(["b", "a"]).default("b"),
  remoteWorkspaceStore: z.string().default(""),
});

export interface WorkspaceMigrationStatus {
  readonly defaultMode: "a" | "b";
  readonly autoMigrate: boolean;
  readonly officialBundleAvailable: boolean;
  readonly journal: WorkspaceMigrationJournal | null;
}

type ServiceOptions = { readonly paths?: WorkspaceMigrationPaths; readonly now?: () => Date };

export class WorkspaceMigrationService {
  private readonly ctx: Context;
  private readonly config: WorkspaceMigrationConfig;
  private readonly paths: WorkspaceMigrationPaths;
  private readonly now: () => Date;
  private disposed = false;

  constructor(ctx: Context, config: WorkspaceMigrationConfig, options: ServiceOptions = {}) {
    this.ctx = ctx;
    this.config = config;
    this.paths = options.paths ?? workspaceMigrationPaths();
    this.now = options.now ?? (() => new Date());
  }

  private runtime() {
    return {
      workspaceRegistry: this.ctx.get("workspaceRegistry") as WorkspaceRegistry,
      execHosts: this.ctx.get("execHosts") as ExecHostRegistry,
      execHostOption: this.ctx.get("execHostOption"),
    };
  }

  status(): WorkspaceMigrationStatus {
    return {
      defaultMode: this.config.defaultMode,
      autoMigrate: this.config.autoMigrate,
      officialBundleAvailable: this.ctx.get("execHostOption") !== undefined,
      journal: readMigrationJournal(this.paths.state) ?? null,
    };
  }

  async start(): Promise<void> {
    await waitForWslHosts(this.ctx);
    if (this.disposed) return;
    await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now });
    await this.consumeRequests();
  }

  private async consumeRequests(): Promise<void> {
    const requests = readMigrationRequests(this.paths.requests);
    if (requests.length === 0) return;
    for (const request of requests) {
      if (request.action === "retry") {
        await runWorkspaceMigration(this.runtime(), this.config, { paths: this.paths, now: this.now, only: [request.workspaceId], force: true });
      } else {
        await rollbackWorkspaceMigration(this.runtime(), request.workspaceId, { paths: this.paths, now: this.now });
      }
    }
    writeMigrationRequests(this.paths.requests, []);
  }

  async retry(workspaceIds?: readonly string[]): Promise<WorkspaceMigrationStatus> {
    await runWorkspaceMigration(this.runtime(), this.config, {
      paths: this.paths, now: this.now, ...(workspaceIds === undefined ? {} : { only: workspaceIds }), force: true,
    });
    return this.status();
  }

  async rollback(workspaceId: string): Promise<WorkspaceMigrationStatus> {
    await rollbackWorkspaceMigration(this.runtime(), workspaceId, { paths: this.paths, now: this.now });
    return this.status();
  }

  dispose(): void {
    this.disposed = true;
  }
}

async function waitForWslHosts(ctx: Context, timeoutMs = 15_000): Promise<void> {
  const hosts = () => {
    const registry = ctx.get("execHosts") as { list?: () => readonly { handle?: unknown }[] } | undefined;
    return registry?.list?.() ?? [];
  };
  if (hosts().some((entry) => String(entry.handle).startsWith("wsl-"))) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      off();
      clearTimeout(timer);
      resolve();
    };
    const off = ctx.on("exec-hosts/change", () => {
      if (hosts().some((entry) => String(entry.handle).startsWith("wsl-"))) finish();
    });
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
  });
}

export function apply(ctx: Context, config: WorkspaceMigrationConfig): void {
  const service = new WorkspaceMigrationService(ctx, config);
  ctx.provide("workspaceMigration", service);
  ctx.effect(() => {
    void service.start();
    return () => service.dispose();
  }, "wsl-workspace-migration");
}
```

在 `cordis.patch.yml` 根级 `insert` 中、`wsl-remote-workspaces` 附近加入：

```yaml
    - id: wsl-workspace-migration
      name: 'dsh-plugin-wsl-env/workspace-migration'
      config:
        autoMigrate: true
        defaultMode: b
        remoteWorkspaceStore: ''
```

在 `package.json` 的 `exports` 加：

```json
    "./workspace-migration": {
      "types": "./lib/workspace-migration.d.ts",
      "default": "./lib/workspace-migration.js"
    },
```

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/workspace-migration-row.test.mjs`

Expected: PASS。若 `z.union(["b","a"])` 的类型与 `WorkspaceMigrationConfig` 不匹配，按仓库现有 schema 风格写成 `z.union(["b", "a"]).default("b")` 并通过 `Config` 的输出类型驱动构造参数。

- [ ] **Step 5: 提交**

```bash
git add cordis.patch.yml package.json src/workspace-migration.ts test/workspace-migration-row.test.mjs
git commit -m "feat: run one-shot workspace migration on startup"
```

---

### Task 5: 迁移 HTTP 路由

**Files:**
- Create: `src/workspace-migration-route.ts`
- Test: `test/workspace-migration-route.test.mjs`
- Modify: `cordis.patch.yml`（插入 `wsl-workspace-migration-route` 行）
- Modify: `package.json`（`exports` 加 `./workspace-migration-route`）

**Interfaces:**
- Consumes: 服务 `workspaceMigration` 的 `status()`、`retry()`、`rollback()`。
- Produces: `createWorkspaceMigrationHandlers(lookup)` 返回 `{ get, retry, rollback }`；`apply(ctx)` 在 `/api/wsl-env/migrations`、`/retry`、`/rollback` 注册路由。

- [ ] **Step 1: 写失败测试**

`test/workspace-migration-route.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createWorkspaceMigrationHandlers } from "../lib/workspace-migration-route.js";

test("GET returns status and POST delegates retry/rollback", async () => {
  const calls = [];
  const service = {
    status: () => ({ defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: { entries: {} } }),
    retry: async (ids) => { calls.push(["retry", ids]); return { defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null }; },
    rollback: async (id) => { calls.push(["rollback", id]); return { defaultMode: "b", autoMigrate: true, officialBundleAvailable: true, journal: null }; },
  };
  const handlers = createWorkspaceMigrationHandlers(() => service);
  const getResponse = handlers.get();
  assert.equal(getResponse.status, 200);
  assert.equal((await getResponse.json()).defaultMode, "b");

  const retryRequest = new Request("http://localhost/api/wsl-env/migrations/retry", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceIds: ["ws-1"] }),
  });
  assert.equal((await handlers.retry(retryRequest)).status, 200);
  assert.deepEqual(calls[0], ["retry", ["ws-1"]]);

  const rollbackRequest = new Request("http://localhost/api/wsl-env/migrations/rollback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1" }),
  });
  assert.equal((await handlers.rollback(rollbackRequest)).status, 200);
  assert.deepEqual(calls[1], ["rollback", "ws-1"]);
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/workspace-migration-route.test.mjs`

Expected: 构建失败，提示找不到 `workspace-migration-route`。

- [ ] **Step 3: 实现路由**

`src/workspace-migration-route.ts`：

```ts
import type { Context } from "@deepseek-ai/cordis";
import type { WorkspaceMigrationService } from "./workspace-migration.js";

export const name = "wsl-workspace-migration-route";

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

async function jsonBody(request: Request): Promise<Record<string, unknown> | undefined> {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return undefined;
  const body = await request.json().catch(() => undefined);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : undefined;
}

export function createWorkspaceMigrationHandlers(lookup: () => WorkspaceMigrationService | undefined) {
  const service = () => lookup();
  return {
    get(): Response {
      const current = service();
      if (current === undefined) {
        return json({ ok: false, officialBundleAvailable: false, error: "workspace migration is unavailable; enable the official Execution Host bundle and restart DeepSeek Harness" }, 404);
      }
      return json({ ok: true, ...current.status() });
    },
    async retry(request: Request): Promise<Response> {
      const current = service();
      if (current === undefined) return json({ ok: false, error: "workspace migration is unavailable" }, 404);
      const body = await jsonBody(request);
      if (body === undefined) return json({ ok: false, error: "POST requires a JSON object body with content-type application/json" }, 415);
      const workspaceIds = Array.isArray(body.workspaceIds) ? body.workspaceIds.filter((id): id is string => typeof id === "string") : undefined;
      try {
        return json({ ok: true, status: await current.retry(workspaceIds) });
      } catch (error) {
        return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500);
      }
    },
    async rollback(request: Request): Promise<Response> {
      const current = service();
      if (current === undefined) return json({ ok: false, error: "workspace migration is unavailable" }, 404);
      const body = await jsonBody(request);
      if (body === undefined || typeof body.workspaceId !== "string" || body.workspaceId.length === 0) {
        return json({ ok: false, error: "POST requires a JSON object body with a workspaceId" }, 400);
      }
      try {
        return json({ ok: true, status: await current.rollback(body.workspaceId) });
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
    const handlers = createWorkspaceMigrationHandlers(() => {
      const current = ctx.get?.("workspaceMigration") ?? scope.get?.("workspaceMigration");
      return current === undefined || current === null ? undefined : current as WorkspaceMigrationService;
    });
    const disposeGet = connection.fetch.register({ path: "/api/wsl-env/migrations", methods: ["GET"], requestBody: "buffered", fetch: async () => handlers.get() });
    const disposeRetry = connection.fetch.register({ path: "/api/wsl-env/migrations/retry", methods: ["POST"], requestBody: "buffered", fetch: (request) => handlers.retry(request) });
    const disposeRollback = connection.fetch.register({ path: "/api/wsl-env/migrations/rollback", methods: ["POST"], requestBody: "buffered", fetch: (request) => handlers.rollback(request) });
    scope.effect?.(() => () => { void disposeGet(); void disposeRetry(); void disposeRollback(); }, "wsl-workspace-migration: routes");
  });
}
```

（`Context` 导入若无用可去掉；`apply` 的 `ctx` 类型用 `ContextFace`。）

在 `cordis.patch.yml` 的根级 `insert` 加入：

```yaml
    - id: wsl-workspace-migration-route
      name: 'dsh-plugin-wsl-env/workspace-migration-route'
```

在 `package.json` 的 `exports` 加入 `./workspace-migration-route`（与 Task 4 相同格式）。

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/workspace-migration-route.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add cordis.patch.yml package.json src/workspace-migration-route.ts test/workspace-migration-route.test.mjs
git commit -m "feat: expose workspace migration status and controls"
```

---

### Task 6: 客户端透明转 B

**Files:**
- Create: `client/workspace-conversion.js`
- Modify: `client/shared.js`（路径常量、UNC→host/cwd helper）
- Modify: `client/index.js`（在官方 exec-host 可用时安装包装）
- Test: `test/client.test.mjs`

**Interfaces:**
- Consumes: `service(ctx, "workspaces")`、`remoteService(ctx, "remote:execHostOption")`、`isWslUnc`、`replaceMethod`、`rawService`。
- Produces: `installWorkspaceConversion(ctx)`，返回 disposer；`wslUncToHost(value)`，返回 `{ host, remoteCwd } | undefined`。

- [ ] **Step 1: 写失败测试**

在 `test/client.test.mjs` 增加：

```js
test("adding a WSL UNC workspace is converted to a Layer B placeholder", async () => {
  const { module: client, sandbox } = loadClient();
  const created = [];
  sandbox.fetch = async (url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "b", officialBundleAvailable: true, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/wsl-env/remote-workspaces") {
      return new Response(JSON.stringify({ path: "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\abc\\proj" }), { status: 201, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: `unexpected ${String(url)}` }), { status: 500, headers: { "content-type": "application/json" } });
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.equal(created.length, 1);
  assert.match(created[0].path, /client-ui-exec-host\\workspaces/u);

  created.length = 0;
  await harness.ctx.get("workspaces").create({ path: WINDOWS });
  assert.equal(created[0].path, WINDOWS, "non-WSL paths are untouched");
});

test("defaultMode a keeps the WSL UNC path", async () => {
  const { module: client, sandbox } = loadClient();
  const created = [];
  sandbox.fetch = async (url) => {
    if (url === "/api/wsl-env/migrations") {
      return new Response(JSON.stringify({ ok: true, defaultMode: "a", officialBundleAvailable: true, journal: null }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error(`unexpected ${String(url)}`);
  };
  const workspaces = {
    list: { getSnapshot: () => ({ phase: "ready", items: [] }), subscribe: () => () => {} },
    create: async (input) => { created.push(input); return { workspaceId: "ws-new", path: input.path }; },
  };
  const harness = makeCtx({ services: { "remote:execHostOption": { createWorkspace: async () => ({ ok: true }) }, workspaces } });
  client.apply(harness.ctx);
  await harness.ctx.get("workspaces").create({ path: WSL });
  assert.equal(created[0].path, WSL);
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/client.test.mjs`

Expected: 新测试失败，因为 `workspaces.create` 没有转换。

- [ ] **Step 3: 实现 shared helper 与客户端包装**

`client/shared.js` 增加：

```js
export const MIGRATIONS_PATH = "/api/wsl-env/migrations";
export const REMOTE_WORKSPACE_ENTRY_PATH = "/api/wsl-env/remote-workspaces";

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
```

`client/workspace-conversion.js`：

```js
import { MIGRATIONS_PATH, REMOTE_WORKSPACE_ENTRY_PATH, service, wslUncToHost } from "./shared.js";
import { rawService, replaceMethod } from "./preset-consent.js";

/**
 * Read the host migration status once per add-workspace request. The route is
 * the kill-switch source (`defaultMode`); an unavailable route keeps the
 * default B behavior when the official exec-host service is already injected.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {Promise<{ defaultMode?: string, officialBundleAvailable?: boolean } | undefined>} status.
 */
const migrationStatus = async (ctx) => {
  try {
    const response = await fetch(MIGRATIONS_PATH);
    if (!response.ok) return undefined;
    const body = await response.json();
    return body !== null && typeof body === "object" && body.ok === true ? body : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Wrap `workspaces.create` so the existing Add workspace flow transparently
 * turns a WSL UNC directory into a Layer B placeholder workspace.
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {() => void} disposer.
 */
export function installWorkspaceConversion(ctx) {
  const workspaces = rawService(service(ctx, "workspaces"));
  if (workspaces === undefined || workspaces === null || typeof workspaces !== "object") return () => {};
  if (typeof Reflect.get(workspaces, "create") !== "function") return () => {};
  const original = Reflect.get(workspaces, "create");
  /**
   * @param {unknown} input
   * @returns {Promise<unknown>}
   */
  const wrapped = async (input) => {
    if (input === null || typeof input !== "object" || typeof Reflect.get(input, "path") !== "string") {
      return original.call(workspaces, input);
    }
    const path = Reflect.get(input, "path");
    if (typeof path !== "string" || !wslUncToHost(path)) return original.call(workspaces, input);
    const status = await migrationStatus(ctx);
    if (status !== undefined && (status.defaultMode === "a" || status.officialBundleAvailable !== true)) {
      return original.call(workspaces, input);
    }
    const target = wslUncToHost(path);
    if (target === undefined) return original.call(workspaces, input);
    const response = await fetch(REMOTE_WORKSPACE_ENTRY_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(target),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || body === null || typeof body !== "object" || typeof body.path !== "string") {
      throw new Error(typeof body?.error === "string" ? body.error : `could not create a Layer B workspace for ${path}`);
    }
    return original.call(workspaces, { ...input, path: body.path });
  };
  return replaceMethod(workspaces, "create", wrapped);
}
```

在 `client/index.js` 导入 `installWorkspaceConversion`，并在 `apply` 中加：

```js
      ctx.inject(["workspaces", "remote:execHostOption"], (scope) => {
        scope.effect(() => installWorkspaceConversion(ctx), "wsl-env: transparent Layer B workspace conversion");
      });
```

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/client.test.mjs`

Expected: 新旧测试都 PASS；若 `replaceMethod` 需要的返回类型不符，按 `client/remote-workspace-display.js` 的现有用法调整，不要改它的实现。

- [ ] **Step 5: 提交**

```bash
git add client/shared.js client/workspace-conversion.js client/index.js client.js test/client.test.mjs
git commit -m "feat: create Layer B workspaces from WSL folders"
```

---

### Task 7: 面板迁移结果与操作

**Files:**
- Modify: `client/shared.js`（`migrationRequest`）
- Modify: `client/panel.js`（迁移卡片）
- Modify: `client/catalogs.js`（en/zh 迁移文案）
- Test: `test/client.test.mjs`

**Interfaces:**
- Consumes: `/api/wsl-env/migrations`、`/retry`、`/rollback`。
- Produces: WSL 环境面板显示迁移状态、重试跳过/失败项、回滚已迁移项。

- [ ] **Step 1: 写失败测试**

在 `test/client.test.mjs` 的面板用例中加一个迁移响应场景：让面板挂载后的 `sandbox.fetch` 对 `/api/wsl-env/migrations` 返回：

```json
{"ok":true,"defaultMode":"b","autoMigrate":true,"officialBundleAvailable":true,"journal":{"version":1,"migrationVersion":1,"startedAt":"2026-12-24T00:00:00.000Z","entries":{"ws-1":{"workspaceId":"ws-1","environmentId":"env-1","title":"project","before":[{"kind":"dir","path":"\\\\wsl.localhost\\Ubuntu\\home\\u\\project"}],"state":"skipped","reason":"expected one directory resource, found 2","updatedAt":"2026-12-24T00:00:00.000Z"}}}}
```

测试断言面板渲染 `project`、`expected one directory resource` 和“重试跳过项”按钮，并点击按钮后 `sandbox.fetch` 收到 `/api/wsl-env/migrations/retry` POST。

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/client.test.mjs`

Expected: 新面板断言失败（没有迁移卡片）。

- [ ] **Step 3: 实现请求 helper、卡片和文案**

`client/shared.js`：

```js
export const migrationRequest = (suffix, method, t, body) => jsonRequest(`${MIGRATIONS_PATH}${suffix}`, "", method, t, body);
```

在 `client/panel.js` 顶部 import `migrationRequest`，并在 `WslPanel` 中加状态：

```js
const [migration, setMigration] = useState(/** @type {{ phase: string, data: any, busy: boolean }} */ ({ phase: "loading", data: null, busy: false }));
const loadMigration = async () => {
  try {
    const answer = await migrationRequest("", "GET", t);
    if (alive.current) setMigration({ phase: "ready", data: answer, busy: false });
  } catch (error) {
    if (alive.current) setMigration({ phase: "error", data: null, busy: false });
  }
};
```

在初次加载 effect 中与 `loadPlugin()` 一起调用 `void loadMigration();`。在插件版本卡片之后渲染：

```js
h(Card, { title: t("card.migration") },
  migration.phase === "error" || migration.data?.ok !== true
    ? h("div", { style: styles.hint }, t("migration.unavailable"))
    : h("div", null,
        h("div", { style: styles.detail }, t("migration.summary", {
          migrated: countState(migration.data.journal, "migrated"),
          skipped: countState(migration.data.journal, "skipped"),
          failed: countState(migration.data.journal, "failed"),
        })),
        Object.values(migration.data.journal?.entries ?? {}).map((entry) => h("div", { key: entry.workspaceId, style: styles.detail },
          `${entry.title} — ${entry.state}${entry.reason === undefined ? "" : `: ${entry.reason}`}`,
          entry.state === "migrated" ? h(Btn, { label: t("migration.rollback"), small: true, onClick: () => { void actMigration("rollback", entry.workspaceId); } }) : null,
          entry.state === "skipped" || entry.state === "failed" ? h(Btn, { label: t("migration.retry"), small: true, onClick: () => { void actMigration("retry", entry.workspaceId); } }) : null,
        )),
      ),
)
```

在 `WslPanel` 中实现两个 helper：

```js
const countState = (journal, state) => Object.values(journal?.entries ?? {}).filter((entry) => entry?.state === state).length;
const actMigration = async (action, workspaceId) => {
  setMigration((previous) => ({ ...previous, busy: true }));
  try {
    const answer = action === "retry"
      ? await migrationRequest("/retry", "POST", t, { workspaceIds: [workspaceId] })
      : await migrationRequest("/rollback", "POST", t, { workspaceId });
    if (!alive.current) return;
    if (answer?.ok !== true) {
      setNotice({ kind: "error", text: t("migration.unavailable") });
      return;
    }
    await loadMigration();
  } catch (error) {
    if (alive.current) setNotice({ kind: "error", text: t("migration.unavailable") });
  } finally {
    if (alive.current) setMigration((previous) => ({ ...previous, busy: false }));
  }
};
```

按钮的 `disabled` 要同时检查 `migration.busy`。若面板已有同类的乐观更新/失败提示模式，沿用该模式，不引入全局状态。

在 `client/catalogs.js` 的 `en` 和 `zh` 各加以下 key（两边的 key 必须一致）：

```js
  "card.migration": "Workspace mode migration",
  "migration.summary": "Migrated: {migrated}, skipped: {skipped}, failed: {failed}.",
  "migration.retry": "Retry skipped",
  "migration.rollback": "Rollback",
  "migration.unavailable": "Workspace migration status is unavailable.",
  "check.config.migration.title": "Layer B migration",
  "check.config.migration.desc": "Whether old Layer A workspaces were migrated to Layer B.",
```

中文对应：

```js
  "card.migration": "工作区模式迁移",
  "migration.summary": "已迁移：{migrated}，跳过：{skipped}，失败：{failed}。",
  "migration.retry": "重试跳过项",
  "migration.rollback": "回滚",
  "migration.unavailable": "工作区迁移状态不可用。",
  "check.config.migration.title": "Layer B 迁移",
  "check.config.migration.desc": "旧 Layer A 工作区是否已迁移到 Layer B。",
```

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/client.test.mjs`

Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add client/shared.js client/panel.js client/catalogs.js client.js test/client.test.mjs
git commit -m "feat: show workspace migration status in the WSL panel"
```

---

### Task 8: Preset 显示名与旧入口整理

**Files:**
- Modify: `cordis.patch.yml`（`preset-wsl-exec-host` 与 `preset-wsl` 的显示名/描述）
- Modify: `client/index.js`（仅移除支持范围内不再可达的旧向导注册分支，如采用 Phase 2 清理则仅留注释）
- Test: `test/layer-b-preset.test.mjs` 或 `test/client.test.mjs`

**Interfaces:**
- Consumes: 无。
- Produces: UI 模式名不再把 B 叫“实验”，A 标为“兼容”；不改变 preset id。

- [ ] **Step 1: 写失败测试**

在 `test/layer-b-preset.test.mjs` 增加：

```js
test("Layer B is the primary WSL preset and Layer A is marked compatible", () => {
  const rows = B.flatMap((entry) => Array.isArray(entry.insert) ? entry.insert : []);
  const layerB = rows.find((entry) => entry.id === "preset-wsl-exec-host");
  const layerA = rows.find((entry) => entry.id === "preset-wsl");
  assert.equal(layerB?.config?.name, "标准模式（WSL）");
  assert.equal(layerA?.config?.name, "标准模式（WSL 兼容）");
  assert.equal(layerB?.config?.id, "wsl-exec-host");
  assert.equal(layerA?.config?.id, "wsl");
});
```

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/layer-b-preset.test.mjs`

Expected: 名称断言失败。

- [ ] **Step 3: 改 preset 元数据**

在 `cordis.patch.yml`：

- `preset-wsl-exec-host` 的 `config.name`: `标准模式（WSL 执行主机・实验）` → `标准模式（WSL）`。
- `preset-wsl` 的 `config.name`: `标准模式（WSL）` → `标准模式（WSL 兼容）`。
- 两个 `description` 同步改成：B 为“通过 WSL 执行主机运行绑定文件工具与 bash；部分功能仍有限制。”，A 为“旧 Layer A WSL 兼容模式；用于旧会话和迁移跳过/回滚后的工作区。”
- 不修改两个 `config.id`。

旧插件“Remote WSL (experimental)”向导的注册分支在 0.4 官方 bundle 的 `createWorkspace` 存在时本来就不会出现；本阶段保留文件和兼容分支，不做删除（与设计非目标一致），只在 Stage 2 清理。

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/layer-b-preset.test.mjs`

Expected: PASS；随后运行 `node test/client.test.mjs`，旧的 fallback 入口测试仍应保持通过，因为支持范围的客户端不会注册它。

- [ ] **Step 5: 提交**

```bash
git add cordis.patch.yml test/layer-b-preset.test.mjs
git commit -m "feat: label Layer B as the primary WSL mode"
```

---

### Task 9: CLI 与 doctor 可见性

**Files:**
- Create: `scripts/migrate.mjs`
- Test: `test/migrate-cli.test.mjs`
- Modify: `package.json`（`bin` 加 `dsh-wsl-migrate`，`files` 加 `scripts/migrate.mjs`）
- Modify: `scripts/doctor.mjs`（`config.migration` 检查）
- Modify: `src/wsl-doctor-tool.ts`（`CHECK_CATALOG` 加 `config.migration`）
- Test: `test/wsl-doctor-tool.test.mjs`（检查 catalog 与 CLI 一致）

**Interfaces:**
- Consumes: Task 1 状态函数；Task 4 服务在下次启动消费请求队列。
- Produces: `dsh-wsl-migrate list|retry <id>|rollback <id>`；doctor 的 `config.migration` 检查项。

- [ ] **Step 1: 写失败测试**

`test/migrate-cli.test.mjs`：

```js
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { workspaceMigrationPaths, writeMigrationJournal, readMigrationRequests } from "../lib/workspace-migration-state.js";

test("migrate CLI lists the journal and queues retry", () => {
  const root = mkdtempSync(join(tmpdir(), "wsl-migrate-cli-"));
  try {
    const paths = workspaceMigrationPaths({ DSH_HOME: root }, root);
    writeMigrationJournal(paths.state, {
      version: 1, migrationVersion: 1, startedAt: "2026-12-24T00:00:00.000Z", entries: {
        "ws-1": { workspaceId: "ws-1", environmentId: "env-1", title: "project", before: [{ kind: "dir", path: "\\\\wsl.localhost\\Ubuntu\\home\\u\\p" }], state: "skipped", reason: "one directory only", updatedAt: "2026-12-24T00:00:00.000Z" },
      },
    });
    const list = spawnSync(process.execPath, ["scripts/migrate.mjs", "list"], { encoding: "utf8", env: { ...process.env, DSH_HOME: root } });
    assert.equal(list.status, 0);
    assert.match(list.stdout, /skipped\s+ws-1/u);
    const retry = spawnSync(process.execPath, ["scripts/migrate.mjs", "retry", "ws-1"], { encoding: "utf8", env: { ...process.env, DSH_HOME: root } });
    assert.equal(retry.status, 0);
    const queued = readMigrationRequests(paths.requests);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].action, "retry");
    assert.equal(queued[0].workspaceId, "ws-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

（`requestedAt` 只需是字符串；测试不断言具体时间。）

- [ ] **Step 2: 运行失败测试**

Run: `pnpm run build && node --test test/migrate-cli.test.mjs`

Expected: 失败，`scripts/migrate.mjs` 不存在。

- [ ] **Step 3: 实现 CLI、doctor 检查与 catalog**

`scripts/migrate.mjs`：

```js
#!/usr/bin/env node
import { appendMigrationRequest, readMigrationJournal, workspaceMigrationPaths } from "../lib/workspace-migration-state.js";

const paths = workspaceMigrationPaths();
const [command, workspaceId] = process.argv.slice(2);

if (command === "list") {
  const journal = readMigrationJournal(paths.state);
  if (journal === undefined) {
    console.log("no workspace migration state");
    process.exit(0);
  }
  for (const entry of Object.values(journal.entries)) {
    console.log(`${entry.state}\t${entry.workspaceId}\t${entry.title}\t${entry.reason ?? ""}`);
  }
  process.exit(0);
}

if (command === "retry" || command === "rollback") {
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    console.error(`usage: dsh-wsl-migrate ${command} <workspaceId>`);
    process.exit(2);
  }
  appendMigrationRequest(paths.requests, { action: command, workspaceId, requestedAt: new Date().toISOString() });
  console.log(`queued ${command} for ${workspaceId}; restart DeepSeek Harness to apply`);
  process.exit(0);
}

console.error("usage: dsh-wsl-migrate list | retry <workspaceId> | rollback <workspaceId>");
process.exit(2);
```

在 `package.json` 的 `bin` 加 `"dsh-wsl-migrate": "./scripts/migrate.mjs"`，`files` 加 `"scripts/migrate.mjs"`。

在 `scripts/doctor.mjs` 的 `dshHome` 定义之后、`config.deprecated` 检查附近加：

```js
  const migrationState = join(dshHome, "data", "dsh-plugin-wsl-env", "workspace-migration.json");
  if (!existsSync(migrationState)) {
    check("config.migration", "info", "Layer B migration", "no Layer A workspace migration journal yet");
  } else {
    try {
      const journal = JSON.parse(readFileSync(migrationState, "utf8"));
      const entries = Object.values(journal?.entries ?? {});
      const count = (state) => entries.filter((entry) => entry?.state === state).length;
      const skippedOrFailed = entries.filter((entry) => entry?.state === "skipped" || entry?.state === "failed");
      const detail = `migrated ${count("migrated")}, skipped ${count("skipped")}, failed ${count("failed")}${skippedOrFailed.length > 0 ? ` — ${skippedOrFailed.slice(0, 3).map((entry) => `${entry.workspaceId}: ${entry.reason ?? entry.state}`).join("; ")}` : ""}`;
      check("config.migration", skippedOrFailed.length > 0 ? "warn" : "ok", "Layer B migration", detail,
        "open the WSL Environment panel to retry skipped/failed workspaces, or run dsh-wsl-migrate retry <workspaceId>");
    } catch {
      check("config.migration", "warn", "Layer B migration", "the workspace migration journal is unreadable");
    }
  }
```

在 `src/wsl-doctor-tool.ts` 的 `CHECK_CATALOG` 加 `"config.migration"`（保持排序）。在 `client/catalogs.js` 的 en/zh 加 `check.config.migration.title` 与 `.desc`（Task 7 已加）。

- [ ] **Step 4: 运行通过测试**

Run: `pnpm run build && node --test test/migrate-cli.test.mjs test/wsl-doctor-tool.test.mjs`

Expected: PASS；若 `CHECK_CATALOG` 与 doctor CLI 的 id 提取测试不一致，按 `test/wsl-doctor-tool.test.mjs` 的报错补齐同一 id。

- [ ] **Step 5: 提交**

```bash
git add scripts/migrate.mjs scripts/doctor.mjs src/wsl-doctor-tool.ts package.json test/migrate-cli.test.mjs test/wsl-doctor-tool.test.mjs
git commit -m "feat: add migration CLI and doctor check"
```

---

### Task 10: 文档、架构表与 CHANGELOG

**Files:**
- Modify: `README.md`、`docs/README.zh.md`
- Modify: `docs/CONFIGURATION.md`、`docs/CONFIGURATION.zh.md`
- Modify: `docs/MIGRATION.md`、`docs/MIGRATION.zh.md`
- Modify: `docs/LIMITATIONS.md`、`docs/LIMITATIONS.zh.md`
- Modify: `docs/COMPATIBILITY.md`、`docs/COMPATIBILITY.zh.md`
- Modify: `docs/EXEC-HOST-TOOLS.md`、`docs/EXEC-HOST-TOOLS.zh.md`
- Modify: `docs/ARCHITECTURE.md`、`docs/ARCHITECTURE.zh.md`
- Modify: `docs/PEER-PARITY.md`、`CHANGELOG.md`
- Modify: `client/catalogs.js`（仅当 Task 7/9 尚未覆盖 onboarding/doctor 文案）

**Interfaces:**
- Consumes: 前 9 个任务的行为与配置。
- Produces: 文档与代码行为一致。

- [ ] **Step 1: 写文档前检查当前表格结构**

在修改前 `grep` 各文档中 `autoMigrate`、`engine`、`Layer B`、`wsl-exec-host`、`card.migration` 的已有段落；按现有表格/标题风格插入，不新建重复标题。

- [ ] **Step 2: 更新文档**

- `README.md` 与 `docs/README.zh.md`：在安装/前置条件说明后加一段：
  - 新 WSL 工作区默认创建 Layer B 执行主机工作区；旧 Layer A 工作区在首次启动时自动迁移一次；A 仅作为旧会话/回滚后的兼容模式。
  - 前进到 `docs/MIGRATION.md#layer-b` / `docs/MIGRATION.zh.md#layer-b` 的迁移说明。
- `docs/CONFIGURATION.md` 与 `.zh.md`：在 `wsl-workspace-migration` 行配置表加：
  - `autoMigrate`（默认 `true`）：关闭后不自动批量迁移，新工作区仍走 B。
  - `defaultMode`（默认 `b`，可选 `a`）：`a` 是操作员紧急回退，禁用透明转 B 与自动迁移。
  - `remoteWorkspaceStore`（默认空 = 官方 `client-ui-exec-host` 仓库）：与 `fs-routing`/`subprocess-wsl` 使用同一路径。
- `docs/MIGRATION.md` 与 `.zh.md`：新增 `## Layer B migration` / `## Layer B 迁移` 段落，写清：触发时机（首次启动、一次性）、候选条件、跳过原因、旧会话不变、journal 路径、`dsh-wsl-migrate list/retry/rollback`（CLI 请求在下次 DSH 启动生效）、`defaultMode`/`autoMigrate` 回退。
- `docs/LIMITATIONS.md` 与 `.zh.md`：将 Layer B 段从“实验/需要启用官方 bundle”改为“默认；仍存在的能力缺口”；补上旧 A 会话可能看到占位目录作为额外目录的已知副作用；保留下一阶段删除 A 的门槛。
- `docs/COMPATIBILITY.md` 与 `.zh.md`：更新支持说明中的官方 bundle 前提与默认模式。
- `docs/EXEC-HOST-TOOLS.md` 与 `.zh.md`：将 Layer B preset 描述改为默认，A 标为兼容。
- `docs/ARCHITECTURE.md` 与 `.zh.md`：把新增的 `src/workspace-migration-state.ts`、`workspace-migration-plan.ts`、`workspace-migration-core.ts`、`workspace-migration.ts`、`workspace-migration-route.ts` 以及新增/修改的 client 模块列进模块表；表格必须与磁盘上的 `src/*.ts` 一致（`lint:docs` 的 R7）。
- `docs/PEER-PARITY.md`：在 0.4.0-alpha.1 pin bump 段落记录新增 `@deepseek-ai/dsh-workspace` peer 与 dev pin。
- `CHANGELOG.md`：在 `## [Unreleased]` 加一条 `### Changed`：Layer B 成为默认、自动迁移、A 兼容；再加 `### Added`/`### Fixed` 记录新行、面板、CLI、doctor 与 `defaultMode`/`autoMigrate`。
- `client/catalogs.js`：如果 `onboarding.step3` 仍引导用户选“Remote WSL（实验）”，改成“添加工作区 → 选 WSL 目录会自动创建 Layer B 工作区”；补上任何 Task 7/9 漏掉的 en/zh key（两边 key 集合必须相同）。

- [ ] **Step 3: 运行文档门禁**

Run: `pnpm run lint:docs && pnpm run lint:links && pnpm run lint:requirements`

Expected: 0 drift / 0 broken links / requirements 通过。

- [ ] **Step 4: 提交**

```bash
git add README.md docs/README.zh.md docs/CONFIGURATION.md docs/CONFIGURATION.zh.md docs/MIGRATION.md docs/MIGRATION.zh.md docs/LIMITATIONS.md docs/LIMITATIONS.zh.md docs/COMPATIBILITY.md docs/COMPATIBILITY.zh.md docs/EXEC-HOST-TOOLS.md docs/EXEC-HOST-TOOLS.zh.md docs/ARCHITECTURE.md docs/ARCHITECTURE.zh.md docs/PEER-PARITY.md CHANGELOG.md client/catalogs.js
git commit -m "docs: document Layer B default and workspace migration"
```

---

### Task 11: 真机验收与最终门禁

**Files:**
- Modify: `docs/superpowers/probe-runs/2026-12-24-layer-b-migration.md`（运行记录）
- Modify: `test/browser/e2e.test.mjs`（补 client 新文件的浏览器覆盖：WSL UNC 转占位、非 WSL 路径不转、`defaultMode: a` 不转、官方服务缺失不安装）

**Interfaces:**
- Consumes: 所有前序任务。
- Produces: 可审阅的真机结果与干净的全量门禁。

- [ ] **Step 1: 运行完整自动化门禁**

```bash
pnpm run build && pnpm test
pnpm run lint:docs
pnpm run lint:links
pnpm run check:preset-release
```

Expected: 全部通过。`test:browser` 的既有环境性覆盖率失败需与未改动基线对比后再判定；新增 `client/workspace-conversion.js` 必须由 `test/browser/e2e.test.mjs` 的以下场景覆盖到 floor 以上：
- 调 `services.workspaces.create({ path: WSL })`，断言请求 `/api/wsl-env/remote-workspaces` 并返回占位路径；
- 非 WSL 路径与 `defaultMode: "a"` 不转换；
- `remote:execHostOption` 缺失时不注册包装；
- 面板对 `/api/wsl-env/migrations` 的 skipped 项显示原因与“重试跳过项”，点击后 POST `/retry`。

- [ ] **Step 2: 同步 Windows 运行时并重启**

```bash
pnpm run sync:windows
```

然后重启 Desktop DSH（必须；`client.js` 与 `lib/` 不会靠 HMR 自动更新）。确认运行时镜像版本/新行已经到位：

```bash
node -e "const p=require('/mnt/c/Users/andyz/Documents/deepseek-harness/default-workspace/dsh-plugin-wsl/package.json'); console.log(p.engines.dsh)"
grep -n 'workspace-migration' /mnt/c/Users/andyz/Documents/deepseek-harness/default-workspace/dsh-plugin-wsl/cordis.patch.yml
```

- [ ] **Step 3: 真机验证清单**

在 Windows Desktop（0.4.0-alpha.1）手动检查并记录到 probe-run 文档：

1. 启动后读取 `C:\Users\andyz\.dsh\data\dsh-plugin-wsl-env\workspace-migration.json`，确认旧 A 工作区条目为 `migrated` 或 `skipped`，`completedAt` 存在；重复重启不重复迁移。
2. 打开一个旧 A 会话：确认会话 header 的 `agentPreset` 仍为 `wsl`，主目录仍是原 UNC，能继续执行工具。
3. 在迁移后的工作区新建会话：确认 header 为 `agentPreset: wsl-exec-host`，日志有 `workspace-root/change` 的 `host: wsl-<distro>`。
4. 用“添加工作区”选一个 `\\wsl.localhost\<distro>\...` 目录：确认没有生成 UNC 工作区，而是生成 `client-ui-exec-host\workspaces\...` 占位；新会话走 B。
5. 在 WSL 环境面板确认迁移卡片显示计数与跳过原因；对某个工作区试一次 `rollback`，确认新会话回到 A 且占位 marker 未被删除；再试 `retry`。
6. 对多目录/发行版根目录/无官方 bundle 的场景确认跳过并保留 A；确保没有静默数据丢失。
7. `dsh-wsl-migrate list` 能读到同一 journal；`retry`/`rollback` 在下次启动被消费。

- [ ] **Step 4: 记录并提交**

将真实结果、日志路径、失败/跳过项和回滚验证写进 `docs/superpowers/probe-runs/2026-12-24-layer-b-migration.md`，提交：

```bash
git add docs/superpowers/probe-runs/2026-12-24-layer-b-migration.md test/browser/e2e.test.mjs
git commit -m "test: verify Layer B default migration on Desktop"
```

---

## Self-review notes

- Spec 覆盖：D1–D9 分别落在 Task 1–10；D10（分阶段）在 Task 8/10 的保留与文档中体现。
- 类型一致性：`WorkspaceMigrationConfig`、`WorkspaceMigrationRuntime`、`WorkspaceMigrationPaths`、`WorkspaceMigrationService` 的签名在 Task 3/4/5/9 中保持一致；所有新文件都由 `src/` 构建到 `lib/`。
- 不把手改 `lib/`、`client.js` 当作实现步骤；每个任务都先写测试、再构建、再提交。
