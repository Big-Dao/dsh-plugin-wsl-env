# WSL 宿主注册表 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让每个 WSL 执行宿主 handle（含自定义 `handle:`，不论是否 confined）都登记 `handle → distro`，并用一组共享查询替换 src 里 4 份判定函数与 6 处裸 `wsl-` 正则，同时把无 `/mnt/<盘符>` 映射的宿主 skill 根变成会话可见的提示。

**Architecture:** `environment-watch.ts` 增加第二张 symbol 注册表（与现有 confined map 同一模式），`environment-wsl.ts` 注册时无条件写入；新建纯模块 `src/wsl-hosts.ts` 提供 `isWslHost` / `wslHostDistro` / `wslHostHandles`，注册表未挂载时回退到 `wsl-<distro>` 前缀约定；发行版解析统一走既有的 `resolveExecHostDistro`（注册表优先）。设计文档：[2026-12-30-wsl-host-registry-design.md](../specs/2026-12-30-wsl-host-registry-design.md)。

**Tech Stack:** TypeScript（tsc → `lib/`），node:test，cordis `@deepseek-ai/cordis`，`@deepseek-ai/dsh-exec-host`。

## Global Constraints

- 设计文档 §2 非目标：不改 `wsl-doctor-tool` 的 confined 语义；不改上游 `execHosts` 契约；不引入 cordis 服务。
- 设计文档 §4.1：注册表 key 为 `execHosts.register` 所用的原始 handle 字符串（`handleName`），引用计数，空 Map 自删。
- 设计文档 §7：注册表未挂载 / `ctx.get` 抛错 / 对象不可扩展 → 行为必须与今天逐一相同（`isWslHost` 退前缀、`wslHostDistro` 退 undefined、`wslHostHandles` 退 `[]`）。
- 设计文档 §6.1：无映射根「存在才报」；格式 `root (no-wsl-mount-mapping)`。
- 测试从 `../lib/*.js` 导入：每次改完 `src/` 先 `pnpm run build` 再跑测试；`pnpm test` 含 build-freshness 会拒绝漂移的 `lib/`。
- 新测试文件用 `import test from "node:test"`；需要平台跳过时用 `test(name, { skip: process.platform === "win32" }, fn)`（仓库已有「POSIX 语义在 Windows 上跳过」的先例）。现有 `check(name, fn)` 辅助不支持选项。
- `ExecHostRegistry` 是默认导入：`import ExecHostRegistry from "@deepseek-ai/dsh-exec-host"`。
- 不要 `git add -A`：只加任务里列出的文件。
- 提交信息用仓库的 conventional 风格（`feat(wsl-hosts): …` / `fix(skills): …` / `docs: …`）。

---

## 文件结构

| 文件 | 职责 | 任务 |
|---|---|---|
| `src/environment-watch.ts` | 两张 symbol 注册表的写入与释放（confined 既有；WSL hosts 新增 `registerWslHost` / `wslHostRegistry`） | 1 |
| `src/wsl-hosts.ts`（新） | 共享只读查询：`isWslHost` / `wslHostDistro` / `wslHostHandles` | 1 |
| `test/wsl-hosts.test.mjs`（新） | 注册表与查询的单元测试 | 1 |
| `src/environment-wsl.ts` | 唯一写入点 | 2 |
| `test/environment-wsl.test.mjs` | red-before：自定义 handle 被登记 | 2 |
| `src/provider-common.ts` | `resolveExecHostDistro` 注册表优先（7 处调用的发行版单一来源） | 3 |
| `src/wsl-host-handle.ts` | `resolveWslHostHandle` 接受已注册的自定义 handle | 3 |
| `test/provider-common.test.mjs`、`test/wsl-host-handle.test.mjs`（新） | 上述两者的测试 | 3 |
| `src/lsp-fs-wsl.ts`、`test/lsp-wsl.test.mjs` | 删本地谓词与解析链，改用共享查询 | 4 |
| `src/ptc-runtime-wsl.ts` | 删 `isWslHostId` | 4 |
| `src/run-code-guard.ts`、`test/run-code-guard.test.mjs` | `isWslHostHandle` 基于共享查询；删死代码 | 5 |
| `src/workspace-migration.ts`、`test/workspace-migration-row.test.mjs` | `hasWslHost` 用 `wslHostHandles` | 5 |
| `src/remote-workspace-entry-route.ts`、`test/remote-workspace-entry-route.test.mjs` | 筛选/解析/两处正则改共享查询 | 6 |
| `src/wsl-host-skills.ts`、`test/wsl-host-skills.test.mjs` | 共享谓词；`hostUserSkillRoots` / `hostSkillRootMappingProblems`；warn 一次 | 7 |
| `src/preflight.ts`、`test/preflight.test.mjs` | `hostSkillRootMappingAdvisory` + 会话接线 | 8 |
| `lib/**` | 任务 9 统一重建 | 9 |
| 文档 7 处 + CHANGELOG | 任务 10 | 10 |

---

### Task 1: 注册表写入与共享查询模块

**Files:**
- Modify: `src/environment-watch.ts`（在 `CONFINED_HANDLES_SYMBOL` 常量之后、`confinedHandleMap` 之前插入）
- Create: `src/wsl-hosts.ts`
- Test: `test/wsl-hosts.test.mjs`

**Interfaces:**
- Consumes: 既有 `unwrapCordisTarget`（`./facade-method-stack.js`）、`environmentSnapshot`（本文件）。
- Produces: `registerWslHost(execHosts: object, handle: string, distro: string): (() => void) | undefined`；`wslHostRegistry(execHosts: object): ReadonlyMap<string, WslHostRecord> | undefined`；`WslHostRecord { distro: string; refs: number }`；`WSL_HOSTS_SYMBOL`。`isWslHost(ctx: Context | ContextFace, handle: string): boolean`；`wslHostDistro(ctx: Context | ContextFace | undefined, handle: string): string | undefined`；`wslHostHandles(ctx: Context | ContextFace): string[]`——`ContextFace` 是结构类型 `{ get?: (name: string) => unknown }`，所以测试里的裸 `{ get }` 和 `provider-common` 的 `unknown` ctx 都能直接传入。

- [ ] **Step 1: 写失败测试** `test/wsl-hosts.test.mjs`

```js
/** @file Tests for the WSL execution-host registry and its shared queries. */
import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import ExecHostRegistry from "@deepseek-ai/dsh-exec-host";
import { isConfinedWslHandle, registerWslHost, WSL_HOSTS_SYMBOL } from "../lib/environment-watch.js";
import { unwrapCordisTarget } from "../lib/facade-method-stack.js";
import { isWslHost, wslHostDistro, wslHostHandles } from "../lib/wsl-hosts.js";

/** A bare `execHosts` object listing `handles`, as the route filters read it. */
function fakeExecHosts(handles = ["wsl-ubuntu", "local"]) {
  return { list: () => handles.map((handle) => ({ handle })) };
}
const faceOf = (execHosts) => ({ get: (name) => name === "execHosts" ? execHosts : undefined });

test("registerWslHost refcounts a handle and the record leaves with its last release", () => {
  const execHosts = fakeExecHosts();
  const releaseA = registerWslHost(execHosts, "my-distro", "ubuntu");
  const releaseB = registerWslHost(execHosts, "my-distro", "debian");
  assert.ok(releaseA && releaseB);
  const ctx = faceOf(execHosts);
  assert.equal(wslHostDistro(ctx, "my-distro"), "debian", "the later registration names the distro");
  releaseA();
  assert.equal(wslHostDistro(ctx, "my-distro"), "debian", "one release leaves the other registration");
  releaseB();
  assert.equal(wslHostDistro(ctx, "my-distro"), undefined, "the last release removes the record");
  assert.equal(WSL_HOSTS_SYMBOL in unwrapCordisTarget(execHosts), false, "an empty registry deletes itself");
});

test("registerWslHost answers undefined for an object that cannot carry the registry", () => {
  assert.equal(registerWslHost(Object.freeze(fakeExecHosts()), "my-distro", "ubuntu"), undefined);
});

test("isWslHost recognises a registered custom handle and keeps the wsl- convention and confined marks as fallbacks", () => {
  const execHosts = fakeExecHosts();
  const ctx = faceOf(execHosts);
  assert.equal(isWslHost(ctx, "wsl-ubuntu"), true, "convention spelling without a registry");
  assert.equal(isWslHost(ctx, "my-distro"), false, "an unregistered custom handle is foreign");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(isWslHost(ctx, "my-distro"), true, "a registered custom handle");
  assert.equal(isWslHost(ctx, "local"), false, "a non-WSL host stays foreign");
});

test("a broken or absent context degrades to the convention, never to a throw", () => {
  assert.equal(wslHostDistro(undefined, "wsl-ubuntu"), undefined);
  assert.equal(wslHostDistro({}, "wsl-ubuntu"), undefined);
  assert.equal(wslHostDistro({ get() { throw new Error("no ctx"); } }, "wsl-ubuntu"), undefined);
  assert.equal(isWslHost({ get() { throw new Error("no ctx"); } }, "wsl-ubuntu"), true, "the convention fallback survives a broken context");
  assert.equal(isWslHost({ get() { throw new Error("no ctx"); } }, "my-distro"), false);
});

test("wslHostHandles unions the registry with the wsl- entries of list()", () => {
  const execHosts = fakeExecHosts();
  const ctx = faceOf(execHosts);
  assert.deepEqual(wslHostHandles(ctx), ["wsl-ubuntu"], "a listed non-WSL host is not a WSL handle");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.deepEqual(wslHostHandles(ctx), ["my-distro", "wsl-ubuntu"]);
  assert.deepEqual(wslHostHandles({ get() { throw new Error("no ctx"); } }), []);
});

test("the registry works through a cordis-wrapped execHosts service", async () => {
  const ctx = new Context();
  ctx.plugin(ExecHostRegistry);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const release = registerWslHost(ctx.execHosts, "my-distro", "ubuntu");
  assert.ok(release);
  try {
    assert.equal(isConfinedWslHandle(ctx.execHosts, "my-distro"), false, "registration is not confinement");
    assert.equal(isWslHost(ctx, "my-distro"), true);
    assert.equal(wslHostDistro(ctx, "my-distro"), "ubuntu");
  } finally {
    release();
    await ctx.fiber.dispose();
  }
});
```

- [ ] **Step 2: 运行确认失败**：`pnpm run build && node --test test/wsl-hosts.test.mjs` — 预期 6 个用例全部因 `registerWslHost` / `wsl-hosts.js` 不存在而失败。

- [ ] **Step 3: 实现注册表** — 在 `src/environment-watch.ts` 的 `export const CONFINED_HANDLES_SYMBOL = …;` 之后插入：

```ts
/** Global symbol under which the handle→distro registry of every WSL environment lives on `execHosts`. */
export const WSL_HOSTS_SYMBOL = Symbol.for("dsh-plugin-wsl-env.wslHosts");

/** One WSL execution host as the registry records it: the distro it serves and how many rows registered it. */
export interface WslHostRecord {
  readonly distro: string;
  readonly refs: number;
}

function wslHostMap(execHosts: object, create: boolean): Map<string, WslHostRecord> | undefined {
  const target = unwrapCordisTarget(execHosts);
  const carrier = target as Record<symbol, Map<string, WslHostRecord> | undefined>;
  const existing = carrier[WSL_HOSTS_SYMBOL];
  if (existing !== undefined) return existing;
  if (!create) return undefined;
  const hosts = new Map<string, WslHostRecord>();
  try {
    Object.defineProperty(target, WSL_HOSTS_SYMBOL, {
      value: hosts,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    return hosts;
  } catch {
    return undefined;
  }
}

/**
 * Read the WSL host registry on `execHosts` without creating it.
 * @param execHosts - the unwrapped or cordis-wrapped `execHosts` service object.
 * @returns the registry, or undefined when no WSL environment registered a handle.
 */
export function wslHostRegistry(execHosts: object): ReadonlyMap<string, WslHostRecord> | undefined {
  return wslHostMap(execHosts, false);
}

/**
 * Record `handle` as a WSL execution host serving `distro`, confined or not,
 * `wsl-<distro>` or a custom `handle:`. Refcounted like
 * {@link addConfinedHandle}: the record leaves when the last registration of
 * the handle releases; two rows registering one handle keep the distro of the
 * later registration. The shared queries in `wsl-hosts.ts` read this record.
 * @param execHosts - the `execHosts` service `register` was called on.
 * @param handle - the handle string passed to `execHosts.register`.
 * @param distro - the distro it serves.
 * @returns a disposer, or undefined when the object cannot carry the registry.
 */
export function registerWslHost(execHosts: object, handle: string, distro: string): (() => void) | undefined {
  const hosts = wslHostMap(execHosts, true);
  if (hosts === undefined) return undefined;
  const previous = hosts.get(handle);
  hosts.set(handle, { distro, refs: (previous?.refs ?? 0) + 1 });
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const current = hosts.get(handle);
    if (current === undefined) return;
    if (current.refs <= 1) hosts.delete(handle);
    else hosts.set(handle, { distro: current.distro, refs: current.refs - 1 });
    if (hosts.size === 0) {
      const target = unwrapCordisTarget(execHosts);
      if ((target as Record<symbol, unknown>)[WSL_HOSTS_SYMBOL] === hosts) {
        try {
          delete (target as Record<symbol, unknown>)[WSL_HOSTS_SYMBOL];
        } catch {
          // An empty Map left on a non-configurable property is harmless.
        }
      }
    }
  };
}
```

- [ ] **Step 4: 新建 `src/wsl-hosts.ts`**

```ts
/**
 * WSL execution-host registry queries: "is this handle one of ours" and
 * "which distro does it serve". `environment-wsl` records every WSL handle it
 * registers — confined or not, `wsl-<distro>` or a custom `handle:` — and these
 * queries read that record. The confined mark and the `wsl-<distro>` handle
 * convention stay as fallbacks, so a composition without the registry answers
 * exactly as before it existed.
 *
 * @module dsh-plugin-wsl-env/wsl-hosts
 */

import type { Context } from "@deepseek-ai/cordis";
import { environmentSnapshot, wslHostRegistry } from "./environment-watch.js";

/** Shape of the `execHosts` service these queries read. */
interface ExecHostsFace {
  list?: () => Array<{ handle?: unknown }>;
}

/** The context slice read; structural so a bare `{ get }` works in tests. */
type ContextFace = { get?: (name: string) => unknown };

const WSL_HANDLE_PREFIX = /^wsl-/iu;

function execHostsOf(ctx: ContextFace | undefined): ExecHostsFace | undefined {
  try {
    const value = ctx?.get?.("execHosts");
    return typeof value === "object" && value !== null ? (value as ExecHostsFace) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The distro `handle` serves according to the registry.
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param handle - the execution-host handle.
 * @returns the distro, or undefined when no WSL environment registered this handle.
 */
export function wslHostDistro(ctx: Context | ContextFace | undefined, handle: string): string | undefined {
  const execHosts = execHostsOf(ctx);
  if (execHosts === undefined) return undefined;
  try {
    return wslHostRegistry(execHosts)?.get(handle)?.distro;
  } catch {
    return undefined;
  }
}

/**
 * Whether `handle` is one of this plugin's WSL execution hosts: registered by
 * `environment-wsl`, marked confined, or spelled by the `wsl-<distro>` convention.
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @param handle - the execution-host handle.
 * @returns true for a registered, confined, or `wsl-` handle.
 */
export function isWslHost(ctx: Context | ContextFace, handle: string): boolean {
  if (wslHostDistro(ctx, handle) !== undefined) return true;
  // Confined handles are WSL by construction; reading the mark keeps every
  // composition that predates the registry answering exactly as before.
  if (environmentSnapshot(ctx).confinedHandles?.includes(handle) === true) return true;
  return WSL_HANDLE_PREFIX.test(handle);
}

/**
 * Every WSL handle the composition lists: the registry's records plus the
 * `wsl-`-spelled entries of `execHosts.list()` (the convention fallback).
 * @param ctx - the composition context carrying the optional `execHosts` registry.
 * @returns the handles, registry order first.
 */
export function wslHostHandles(ctx: Context | ContextFace): string[] {
  const execHosts = execHostsOf(ctx);
  const handles = new Set<string>();
  if (execHosts === undefined) return [];
  try {
    for (const handle of wslHostRegistry(execHosts)?.keys() ?? []) handles.add(handle);
  } catch {
    // An unreadable registry leaves only the listed convention handles.
  }
  try {
    for (const entry of execHosts.list?.() ?? []) {
      const handle = String(entry.handle ?? "");
      if (WSL_HANDLE_PREFIX.test(handle)) handles.add(handle);
    }
  } catch {
    // An unlistable registry leaves the registry set as is.
  }
  return [...handles];
}
```

- [ ] **Step 5: 运行测试确认通过**：`pnpm run build && node --test test/wsl-hosts.test.mjs` — 预期 6/6 pass；再 `pnpm run lint:types` — 预期无错误。

- [ ] **Step 6: 提交**

```bash
git add src/environment-watch.ts src/wsl-hosts.ts test/wsl-hosts.test.mjs lib/environment-watch.js lib/environment-watch.d.ts lib/wsl-hosts.js lib/wsl-hosts.d.ts
git commit -m "feat(wsl-hosts): record every WSL handle with its distro behind shared queries"
```

---

### Task 2: `environment-wsl` 写入点

**Files:**
- Modify: `src/environment-wsl.ts:20`（import）、`:83-93`（`ctx.effect` 注册块）
- Test: `test/environment-wsl.test.mjs`（文件末尾追加）

**Interfaces:**
- Consumes: Task 1 的 `registerWslHost`、`isWslHost`、`wslHostDistro`。
- Produces: 每个 `environment-wsl` 行注册的 handle（含自定义）都进入注册表，随行释放。

- [ ] **Step 1: 写失败测试** — 在 `test/environment-wsl.test.mjs` 顶部 import 区追加 `import { isWslHost, wslHostDistro } from "../lib/wsl-hosts.js";`（该文件已有 `isConfinedWslHandle`、`Context`、`ExecHostRegistry`、`environmentWslPlugin` 的导入），并在文件末尾追加：

```js
check("environment-wsl records a custom handle with its distro even when unconfined", async () => {
  const ctx = new Context();
  ctx.plugin(ExecHostRegistry);
  await new Promise((r) => setTimeout(r, 20));
  ctx.plugin(environmentWslPlugin, { distro: "ubuntu", handle: "my-distro", sandboxMode: "danger-full-access" });
  await new Promise((r) => setTimeout(r, 20));
  const face = { get: (key) => key === "execHosts" ? ctx.execHosts : undefined };
  assert.equal(String(ctx.execHosts.list()[0]?.handle), "my-distro");
  assert.equal(isConfinedWslHandle(ctx.execHosts, "my-distro"), false, "danger-full-access is not confined");
  assert.equal(isWslHost(face, "my-distro"), true, "recognised through the registry, not the prefix");
  assert.equal(wslHostDistro(face, "my-distro"), "ubuntu");
  await ctx.fiber.dispose();
  assert.equal(isWslHost(face, "my-distro"), false, "the record leaves with the row");
});
```

- [ ] **Step 2: 运行确认失败**：`pnpm run build && node --test test/environment-wsl.test.mjs` — 预期新用例在 `isWslHost(face, "my-distro")` 处失败（实际 false）。

- [ ] **Step 3: 实现** — `src/environment-wsl.ts`：

import 行改为：
```ts
import { markConfinedWslEnvironment, registerWslHost } from "./environment-watch.js";
```

`apply` 内的 `ctx.effect` 块改为：
```ts
  ctx.effect(() => {
    const unregister = execHosts.register(
      { handle: execHosts.handle(handleName), displayName },
      transport,
    );
    // Every WSL handle is recorded with its distro, confined or not: the shared
    // queries in wsl-hosts.ts recognise a custom `handle:` through this record,
    // where the `wsl-<distro>` convention cannot.
    const unrecord = registerWslHost(execHosts, handleName, distro);
    if (unrecord === undefined) {
      ctx.logger?.warn?.(`environment-wsl: could not record ${JSON.stringify(handleName)} in the WSL host registry; other rows fall back to the wsl- handle convention for it`);
    }
    const unmark = confined ? markConfinedWslEnvironment(execHosts, handleName) : () => {};
    return () => {
      unmark();
      unrecord?.();
      unregister();
    };
  }, `environment-wsl:${handleName}`);
```

- [ ] **Step 4: 运行确认通过**：`pnpm run build && node --test test/environment-wsl.test.mjs` — 全部 pass。

- [ ] **Step 5: 提交**

```bash
git add src/environment-wsl.ts test/environment-wsl.test.mjs lib/environment-wsl.js lib/environment-wsl.d.ts
git commit -m "feat(environment-wsl): record custom handles in the WSL host registry"
```

---

### Task 3: 发行版解析单一来源与 handle 解析器接受自定义形状

**Files:**
- Modify: `src/provider-common.ts`（import 区；`resolveExecHostDistro` 约 :118-132）
- Modify: `src/wsl-host-handle.ts:39-51`（`resolveWslHostHandle` 开头）
- Test: `test/provider-common.test.mjs`（新）、`test/wsl-host-handle.test.mjs`（新）

**Interfaces:**
- Consumes: Task 1 的 `wslHostDistro`。
- Produces: `resolveExecHostDistro(ctx, hostId): string` 顺序变为 注册表 → displayName 启发式 → `distroFromWslHandle`；`resolveWslHostHandle(requested, registered)` 对已注册的任意形状 handle 返回 `{ ok: true, handle }`。

- [ ] **Step 1: 写失败测试** `test/provider-common.test.mjs`

```js
/** @file Tests for resolveExecHostDistro: the one distro resolver every provider shares. */
import assert from "node:assert/strict";
import test from "node:test";
import { registerWslHost } from "../lib/environment-watch.js";
import { resolveExecHostDistro } from "../lib/provider-common.js";

test("resolveExecHostDistro prefers the registry over displayName and the handle convention", () => {
  const execHosts = {
    list: () => [
      { handle: "my-distro", displayName: "UbuntuDev" },
      { handle: "wsl-debian", displayName: "Debian" },
      { handle: "wsl-arch" },
    ],
  };
  const ctx = { get: (name) => name === "execHosts" ? execHosts : undefined };
  assert.equal(resolveExecHostDistro(ctx, "my-distro"), "UbuntuDev", "without a registry the displayName heuristic stands in — a label, not a distro");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(resolveExecHostDistro(ctx, "my-distro"), "ubuntu", "the registry names the distro exactly");
  assert.equal(resolveExecHostDistro(ctx, "wsl-debian"), "Debian", "unregistered handles keep the displayName chain");
  assert.equal(resolveExecHostDistro(ctx, "wsl-arch"), "arch", "and the convention");
  assert.equal(resolveExecHostDistro({}, "local"), "", "a non-WSL host resolves to nothing");
});
```

`test/wsl-host-handle.test.mjs`：

```js
/** @file Tests for resolveWslHostHandle against registered handles of any shape. */
import assert from "node:assert/strict";
import test from "node:test";
import { resolveWslHostHandle } from "../lib/wsl-host-handle.js";

test("a registered custom handle resolves although it carries no wsl- prefix", () => {
  assert.deepEqual(resolveWslHostHandle("my-distro", ["wsl-ubuntu", "my-distro"]), { ok: true, handle: "my-distro" });
  assert.deepEqual(resolveWslHostHandle("My-Distro", ["my-distro"]), { ok: true, handle: "my-distro" }, "case-insensitive like the convention");
});

test("an unregistered name without the wsl- shape is still invalid", () => {
  const resolved = resolveWslHostHandle("local", ["wsl-ubuntu"]);
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.reason, "invalid");
});

test("an unregistered wsl- name is not-registered, never invalid", () => {
  const resolved = resolveWslHostHandle("wsl-debian", ["wsl-ubuntu"]);
  assert.equal(resolved.ok, false);
  if (!resolved.ok) assert.equal(resolved.reason, "not-registered");
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/provider-common.test.mjs test/wsl-host-handle.test.mjs` — 前者在 `"ubuntu"` 处得到 `"UbuntuDev"`；后者在 `my-distro` 处得到 `reason: "invalid"`。

- [ ] **Step 3: 实现** — `src/provider-common.ts` 加 import 并改函数开头：

```ts
import { wslHostDistro } from "./wsl-hosts.js";
```
```ts
export function resolveExecHostDistro(ctx: unknown, hostId: string): string {
  // The plugin's own registry names the distro exactly: a custom `handle:` has
  // no `wsl-<distro>` spelling to slice, and a custom `displayName` is a label,
  // not a distro. Only an unregistered handle falls back to the displayName
  // heuristic and then the handle convention.
  // `ctx` is `unknown` here; the structural `{ get }` is all the query reads.
  const recorded = wslHostDistro(ctx as { get?: (name: string) => unknown } | undefined, hostId);
  if (recorded !== undefined) return recorded;
  try {
    const registry = (ctx as { get?: (name: string) => unknown } | undefined)?.get?.("execHosts") as {
      get?: (handle: string) => { displayName?: unknown } | undefined;
      list?: () => Array<{ handle?: unknown; displayName?: unknown }>;
    } | undefined;
    const entry = registry?.get?.(hostId)
      ?? registry?.list?.().find((candidate) => String(candidate.handle) === hostId);
    const display = typeof entry?.displayName === "string" ? entry.displayName.trim() : "";
    if (display.length > 0 && !/\s/u.test(display)) return display;
  } catch {
    // Fall through to the default handle convention.
  }
  return distroFromWslHandle(hostId);
}
}
```

`src/wsl-host-handle.ts` 的 `resolveWslHostHandle` 开头（原 :39-51）改为：

```ts
export function resolveWslHostHandle(requested: string, registered: Iterable<unknown>): WslHostHandleResolution {
  const text = String(requested ?? "").trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const entry of registered) {
    const handle = String(entry);
    if (seen.has(handle)) continue;
    seen.add(handle);
    candidates.push(handle);
  }
  // A registered name resolves whatever its shape: the plugin's own registry
  // vouches for a custom `handle:` that carries no `wsl-` prefix. The shape
  // check applies only to names nobody registered.
  const wanted = text.toLowerCase();
  const matches = candidates.filter((handle) => handle.toLowerCase() === wanted);
  if (matches.length === 0 && !WSL_HANDLE_RE.test(text)) {
    return { ok: false, reason: "invalid", message: `execution host ${JSON.stringify(text)} is not a WSL handle` };
  }
  const exact = matches.find((handle) => handle === text);
  if (exact !== undefined) return { ok: true, handle: exact };
  if (matches.length === 1) {
    const only = matches[0];
    if (only !== undefined) return { ok: true, handle: only };
  }
  if (matches.length > 1) {
    const sorted = [...matches].sort((a, b) => a.localeCompare(b));
    return {
      ok: false,
      reason: "ambiguous",
      message: `execution host ${JSON.stringify(text)} matches more than one registered handle: ${sorted.join(", ")}`,
      matches: sorted,
    };
  }
  return { ok: false, reason: "not-registered", message: `execution host ${JSON.stringify(text)} is not registered` };
```

并把函数上方 JSDoc 的第一句改为 `Resolve a request's WSL handle against the registered handles case-insensitively — a registered name of any shape resolves; an unregistered one must carry the `wsl-` prefix — and return the canonical registered handle.`

- [ ] **Step 4: 运行确认通过**：`pnpm run build && node --test test/provider-common.test.mjs test/wsl-host-handle.test.mjs` — 全部 pass。

- [ ] **Step 5: 提交**

```bash
git add src/provider-common.ts src/wsl-host-handle.ts test/provider-common.test.mjs test/wsl-host-handle.test.mjs lib/provider-common.js lib/provider-common.d.ts lib/wsl-host-handle.js lib/wsl-host-handle.d.ts
git commit -m "fix(hosts): resolve a custom handle's distro from the registry and accept its shape"
```

---

### Task 4: 消费点切换 I — `lsp-fs-wsl` 与 `ptc-runtime-wsl`

**Files:**
- Modify: `src/lsp-fs-wsl.ts`（import 区；删 :69-76 `isWslHost`、:78-92 `resolveDistro`；:156 调用）
- Modify: `src/ptc-runtime-wsl.ts`（import 区；删 :213-216 `isWslHostId`；:304、:359 调用）
- Test: `test/lsp-wsl.test.mjs`（追加一个用例；该文件已有 `WslLspFileSystem`、`FsError`、`nodeFs`、`posix`、`mkdtempSync`、`join`、`tmpdir` 等导入）

**Interfaces:**
- Consumes: Task 1 的 `isWslHost`、Task 3 的 `resolveExecHostDistro`、Task 1 的 `registerWslHost`（测试用）。
- Produces: `WslLspFileSystem.registerRoot` 接受注册表里的自定义 handle；`ptc-runtime-wsl` 的宿主判定走共享查询。

- [ ] **Step 1: 写失败测试** — `test/lsp-wsl.test.mjs` 顶部追加 `import { registerWslHost } from "../lib/environment-watch.js";`（该行已 import `addConfinedHandle`，合并到同一行），并追加：

```js
test("a registered custom handle serves LSP roots; an unregistered one is refused", async () => {
  const root = mkdtempSync(join(tmpdir(), "lsp-wsl-custom-"));
  try {
    const store = join(root, "store");
    const repo = join(root, "repo");
    const placeholder = join(store, "0123456789abcdef", "repo");
    mkdirSync(repo, { recursive: true });
    mkdirSync(placeholder, { recursive: true });
    writeFileSync(join(repo, "a.ts"), "export const x = 1;\n");
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "my-distro", cwd: repo, directory: "repo" }));
    const fakeExecHosts = {
      handle: (name) => name,
      define: (fn) => async (_handle, args, options) => fn(args, {
        fs: nodeFs,
        path: posix,
        cwd: "/",
        signal: options?.signal ?? new AbortController().signal,
        files: {
          async resolve(p) { return { path: p }; },
          processPath: (t) => (typeof t === "string" ? t : String(t.path ?? "")),
          async stat() { return undefined; },
          async readBytes(t) { return new Uint8Array(await nodeFs.readFile(typeof t === "string" ? t : String(t.path ?? ""))); },
        },
      }),
    };
    const ctx = { get: (name) => name === "execHosts" ? fakeExecHosts : undefined };
    const refused = new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    await assert.rejects(() => refused.resolve(placeholder), (error) => error instanceof FsError, "no registry, no wsl- prefix: refused");
    const release = registerWslHost(fakeExecHosts, "my-distro", "ubuntu");
    try {
      const fs = new WslLspFileSystem(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
      assert.ok((await fs.resolve(placeholder)) !== undefined, "the registry vouches for the handle and names its distro");
    } finally {
      release();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/lsp-wsl.test.mjs` — 预期在 `assert.ok((await fs.resolve(placeholder)) …)` 处以 `FsError` 拒绝（旧代码对自定义 handle 推不出发行版）。

- [ ] **Step 3: 实现 `lsp-fs-wsl`** — 删除文件内 `function isWslHost(…)` 与 `function resolveDistro(…)` 两个函数；把 `import { environmentSnapshot } from "./environment-watch.js";` 替换为：

```ts
import { isWslHost } from "./wsl-hosts.js";
import { resolveExecHostDistro } from "./provider-common.js";
```

若 `distroFromWslHandle` 的 import 不再被使用则删除。`registerRoot` 内改为：

```ts
    const distro = resolveExecHostDistro(this.ctx, handle);
    if (distro.length === 0 || !isWslHost(this.ctx, handle)) {
```

- [ ] **Step 4: 实现 `ptc-runtime-wsl`** — 删除 `function isWslHostId(…)`；两处 `isWslHostId(ctx, …)` 改为 `isWslHost(ctx, …)`；加 `import { isWslHost } from "./wsl-hosts.js";`；若 `environmentSnapshot` 在该文件不再有其他使用则删除其 import（用 `grep -n environmentSnapshot src/ptc-runtime-wsl.ts` 确认）。

- [ ] **Step 5: 运行确认通过**：`pnpm run build && pnpm run lint:types && node --test test/lsp-wsl.test.mjs test/ptc-runtime-wsl.test.mjs` — 全部 pass。

- [ ] **Step 6: 提交**

```bash
git add src/lsp-fs-wsl.ts src/ptc-runtime-wsl.ts test/lsp-wsl.test.mjs lib/lsp-fs-wsl.js lib/lsp-fs-wsl.d.ts lib/ptc-runtime-wsl.js lib/ptc-runtime-wsl.d.ts
git commit -m "refactor(wsl): lsp-fs and ptc-runtime read the shared WSL host queries"
```

---

### Task 5: 消费点切换 II — `run-code-guard` 与 `workspace-migration`

**Files:**
- Modify: `src/run-code-guard.ts`（import 区；:274-279 `RemoteRunCodeDenialOptions`；:302-304 lambda；:328-334 显式 host 分支；:361-378 `isWslHostHandle`；删 :383 `resolveWslDistroForHost`，:448 改调 `resolveExecHostDistro`）
- Modify: `src/workspace-migration.ts`（import 区；:201-204 `hasWslHost`）
- Test: `test/run-code-guard.test.mjs`、`test/workspace-migration-row.test.mjs`（各追加一个用例）

**Interfaces:**
- Consumes: Task 1 的 `isWslHost`、`registerWslHost`。
- Produces: `isWslHostHandle(ctx, config, hostId, cwd, localPath)`（签名不变）接受注册表里的自定义 handle；`hasWslHost(ctx)` 改为 `export`。

- [ ] **Step 1: 写失败测试** — `test/run-code-guard.test.mjs` 顶部追加 `import { registerWslHost } from "../lib/environment-watch.js";` 与 `import { isWslHost } from "../lib/wsl-hosts.js";`，并追加：

```js
test("a registered custom host passes the run_code guard where the convention alone refuses it", () => {
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  const ctx = { get: (name) => name === "execHosts" ? execHosts : undefined };
  const config = /** @type {any} */ ({ remoteWorkspaceStore: "" });
  const host = { id: "my-distro", cwd: "/home/u/project" };
  assert.notEqual(remoteRunCodeDenial(config, "run_code", host.cwd, host), undefined, "the bare default knows only the wsl- convention");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(
    remoteRunCodeDenial(config, "run_code", host.cwd, host, { wslPtcActive: true, isWslHost: (hostId) => isWslHost(ctx, hostId) }),
    undefined,
    "with the registry behind the predicate the WSL ptc runtime may run it",
  );
  assert.match(
    remoteRunCodeDenial(config, "run_code", host.cwd, host, { isWslHost: (hostId) => isWslHost(ctx, hostId) }) ?? "",
    /execution host my-distro/u,
    "and without the ptc runtime it is denied by name",
  );
});
```

`test/workspace-migration-row.test.mjs`：若文件尚未从 `../lib/workspace-migration.js` 导入 `hasWslHost`，加入 `import { hasWslHost } from "../lib/workspace-migration.js";` 与 `import { registerWslHost } from "../lib/environment-watch.js";`，并追加：

```js
test("hasWslHost sees a registered custom handle", () => {
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  const ctx = { get: (name) => name === "execHosts" ? execHosts : undefined };
  assert.equal(hasWslHost(/** @type {any} */ (ctx)), false, "no wsl- spelling, no record");
  registerWslHost(execHosts, "my-distro", "ubuntu");
  assert.equal(hasWslHost(/** @type {any} */ (ctx)), true);
});
```

- [ ] **Step 2: 运行确认失败**：`pnpm run build && node --test test/run-code-guard.test.mjs test/workspace-migration-row.test.mjs` — 前者在 `undefined` 断言处得到拒绝原因；后者因 `hasWslHost` 未导出而失败。

- [ ] **Step 3: 实现 `run-code-guard`**

加 import：
```ts
import { isWslHost } from "./wsl-hosts.js";
```

`RemoteRunCodeDenialOptions.isWslHost` 的注释改为：`/** Optional host-handle predicate; callers that hold a ctx pass isWslHostHandle, which consults the WSL host registry. The bare default is the wsl-<distro> convention for callers without a context. */`

`remoteRunCodeDenial` 内 lambda 改名并替换两处调用：
```ts
  const hostIsWsl = (hostId: string): boolean => options?.isWslHost !== undefined
    ? options.isWslHost(hostId)
    : /^wsl-/iu.test(hostId);
```
（原 `isWslHost(` 的两处调用改为 `hostIsWsl(`。）

显式 host 分支（原 :328-334）删掉第二个 `if`，只保留：
```ts
    if (explicitHostId !== undefined && hostIsWsl(explicitHostId)) {
      if (allowWslPtc) return undefined;
      return denialReason(toolName, target, `execution host ${explicitHostId}`);
    }
```
（被删的 `if (explicitHostId !== undefined && /^wsl-/iu.test(explicitHostId))` 在谓词恒为前缀超集后不可达。）

`isWslHostHandle` 改为：
```ts
function isWslHostHandle(
  ctx: Context,
  config: RunCodeGuardConfig,
  hostId: string,
  cwd: string,
  localPath: string | undefined,
): boolean {
  if (isWslHost(ctx, hostId)) return true;
  // A placeholder marker naming this host vouches for it even when the registry
  // is not mounted (the `environment-wsl` row may be disabled).
  const store = resolveRemoteWorkspaceStore(config.remoteWorkspaceStore);
  for (const candidate of [cwd, localPath]) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    try {
      const mapped = mapRemoteWorkspaceLocalPathSync(store, candidate);
      if (mapped !== undefined && mapped.host === hostId && isWslHost(ctx, mapped.host)) return true;
    } catch {
      // Unreadable markers fail closed below.
    }
  }
  return false;
}
```
若 `environmentSnapshot` 在该文件不再有其他使用则删除其 import。

再删掉本文件第三份发行版解析链 `function resolveWslDistroForHost(…)`（原 :383 起，与 `resolveExecHostDistro` 同为 displayName → 前缀，但不含注册表）：加 `import { resolveExecHostDistro } from "./provider-common.js";`，把原 :448 的 `resolveWslDistroForHost(ctx, mapped.host)` 改为 `resolveExecHostDistro(ctx, mapped.host)`。

- [ ] **Step 4: 实现 `workspace-migration`**

```ts
import { wslHostHandles } from "./wsl-hosts.js";
```
```ts
/** Whether any WSL execution host is registered, by record or by the `wsl-` convention. */
export function hasWslHost(ctx: Context): boolean {
  return wslHostHandles(ctx).length > 0;
}
```
若 `ExecHostRegistry` 类型 import 不再有其他使用则删除。

- [ ] **Step 5: 运行确认通过**：`pnpm run build && pnpm run lint:types && node --test test/run-code-guard.test.mjs test/workspace-migration-row.test.mjs` — 全部 pass。

- [ ] **Step 6: 提交**

```bash
git add src/run-code-guard.ts src/workspace-migration.ts test/run-code-guard.test.mjs test/workspace-migration-row.test.mjs lib/run-code-guard.js lib/run-code-guard.d.ts lib/workspace-migration.js lib/workspace-migration.d.ts
git commit -m "fix(guard): run_code and workspace migration recognise registered custom WSL handles"
```

---

### Task 6: 消费点切换 III — `remote-workspace-entry-route`

**Files:**
- Modify: `src/remote-workspace-entry-route.ts`（import 区 :8-13；:75-78 `hostList`；:85-92 `distroOf`；:101、:105 两处正则）
- Test: `test/remote-workspace-entry-route.test.mjs`（追加两个用例；文件已有 `apply`、`REMOTE_WORKSPACE_RESOLVE_PATH`、`mkdirSync`、`writeFileSync`、`rmSync`、`join` 等导入）

**Interfaces:**
- Consumes: Task 1 的 `isWslHost` / `wslHostHandles` / `registerWslHost`；Task 3 的 `resolveExecHostDistro` 与 `resolveWslHostHandle` 新行为。
- Produces: 入口路由的允许宿主集合与 distro 解析对自定义 handle 生效。

- [ ] **Step 1: 写失败测试** — 顶部追加 `import { registerWslHost } from "../lib/environment-watch.js";`，并追加：

```js
test("the entry handler admits a configured custom handle", async () => {
  const root = mkdtempSync(join(tmpdir(), "entry-custom-"));
  try {
    const store = join(root, "store");
    mkdirSync(store, { recursive: true });
    const handler = createRemoteWorkspaceEntryHandler({ store, allowedHosts: ["wsl-ubuntu", "my-distro"] });
    const response = await handler(new Request("http://local/entry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ host: "my-distro", remoteCwd: "/home/u/proj" }),
    }));
    assert.notEqual(response.status, 403, "a registered custom handle is not refused as invalid");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the resolve route names a custom handle's distro from the registry", async () => {
  const root = mkdtempSync(join(tmpdir(), "entry-distro-"));
  try {
    const store = join(root, "store");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const placeholder = join(store, "0123456789abcdef", "repo");
    mkdirSync(join(placeholder, "feat"), { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "my-distro", cwd: repo, directory: "repo" }));
    const execHosts = { list: () => [{ handle: "my-distro" }] };
    registerWslHost(execHosts, "my-distro", "ubuntu");
    /** @type {Map<string, (req: Request) => Promise<Response>>} */
    const routes = new Map();
    const ctx = {
      inject: (_deps, cb) => cb({
        get: () => undefined,
        effect: () => {},
        connection: { fetch: { register: (spec) => { routes.set(spec.path, spec.fetch); return () => {}; } } },
      }),
      get: (name) => name === "execHosts" ? execHosts : undefined,
    };
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const resolveRoute = routes.get(REMOTE_WORKSPACE_RESOLVE_PATH);
    assert.ok(resolveRoute);
    const response = await resolveRoute(new Request(`http://local${REMOTE_WORKSPACE_RESOLVE_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "cold-custom", localPath: join(placeholder, "feat") }),
    }));
    assert.equal(response.status, 200);
    const payload = /** @type {any} */ (await response.json());
    assert.equal(payload.host, "my-distro");
    assert.equal(payload.distro, "ubuntu");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/remote-workspace-entry-route.test.mjs` — 第一例得到 403（`invalid`）；第二例 `payload.distro` 为 undefined 或请求被拒。

- [ ] **Step 3: 实现**

import 区：删 `import { distroFromWslHandle } from "./remote-terminal.js";`（若不再使用），加：
```ts
import { resolveExecHostDistro } from "./provider-common.js";
import { isWslHost, wslHostHandles } from "./wsl-hosts.js";
```

`hostList` 的默认分支：
```ts
    const hostList = configuredHosts.length > 0 ? configuredHosts : () => wslHostHandles(ctx);
```
（删掉原先读 `registry.list()` 做前缀过滤的那段。）

`distroOf`：
```ts
      /** Resolve the distro for a Host desktop handoff: the registry names it for a custom handle; displayName and the `wsl-<distro>` convention stand in for unregistered ones. */
      const distroOf = (host: string): string | undefined => resolveExecHostDistro(ctx, host) || undefined;
```

两处正则：`/^wsl-/iu.test(host.id)` → `isWslHost(ctx, host.id)`；`/^wsl-/iu.test(mapped.host)` → `isWslHost(ctx, mapped.host)`。

- [ ] **Step 4: 运行确认通过**：`pnpm run build && pnpm run lint:types && node --test test/remote-workspace-entry-route.test.mjs` — 全部 pass。

- [ ] **Step 5: 提交**

```bash
git add src/remote-workspace-entry-route.ts test/remote-workspace-entry-route.test.mjs lib/remote-workspace-entry-route.js lib/remote-workspace-entry-route.d.ts
git commit -m "fix(entry-route): admit custom WSL handles and resolve their distro from the registry"
```

---

### Task 7: `wsl-host-skills` — 共享谓词、根推导与无映射提示

**Files:**
- Modify: `src/wsl-host-skills.ts`（import 区；删 :147-154 `defaultIsWslHost`；:125-138 `HostUserSkillsOptions`；:240-248 根推导；:250-258 logger）
- Test: `test/wsl-host-skills.test.mjs`（追加三个用例；文件已有 `fakeContext`、`fixture`、`candidatesOf`、`HOST`、`skillFilesystem`、`control` 形状 `{ signal, invalidate }`）

**Interfaces:**
- Consumes: Task 1 的 `isWslHost`（作为默认谓词）、`registerWslHost`（测试用）；既有 `resolveDshHome`、`windowsToLinuxMount`。
- Produces: `hostUserSkillRoots(env, home, overrides?) → { dsh, agents }`；`hostSkillRootMappingProblems(env, home?, overrides?, exists?) → string[]`；`HostUserSkillsOptions.exists?: (path: string) => boolean`。

- [ ] **Step 1: 写失败测试** — 顶部追加 `import { registerWslHost } from "../lib/environment-watch.js";` 与 `import { hostSkillRootMappingProblems } from "../lib/wsl-host-skills.js";`，并追加：

```js
test("hostSkillRootMappingProblems names existing roots without a distro view and ignores absent or mapped ones", () => {
  const home = "/home/u";
  const env = { DSH_AGENTS_HOME: "/opt/agents" };
  const agentsRoot = join("/opt/agents", "skills");
  assert.deepEqual(
    hostSkillRootMappingProblems(env, home, {}, (p) => p === agentsRoot),
    [`${agentsRoot} (no-wsl-mount-mapping)`],
  );
  assert.deepEqual(hostSkillRootMappingProblems(env, home, {}, () => false), [], "an absent root is no skills, not a failure");
  assert.deepEqual(
    hostSkillRootMappingProblems({ DSH_HOME: "C:\\Users\\u\\.dsh", DSH_AGENTS_HOME: "C:\\Users\\u\\.agents" }, home, {}, () => true),
    [],
    "drive-letter roots map to /mnt/<drive>",
  );
});

test("the provider warns once per unmapped existing root and never per lookup", async () => {
  /** @type {string[]} */
  const warns = [];
  const provider = createWslHostSkillsProvider(
    fakeContext((message) => warns.push(message)),
    { signal: new AbortController().signal, invalidate: () => {} },
    skillFilesystem,
    { dshHome: "/no-mapping/.dsh", agentsHome: "/no-mapping/.agents", exists: () => true, toLinuxPath: () => undefined },
  );
  assert.equal(warns.length, 2, "one warning per root");
  assert.match(warns[0] ?? "", /no-wsl-mount-mapping/u);
  assert.match(warns[0] ?? "", /DSH_AGENTS_HOME/u, "the remedy is in the line");
  await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true });
  await provider.list({ cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true });
  assert.equal(warns.length, 2, "lookups do not repeat the warning");
});

test("the default predicate recognises a registered custom handle", async () => {
  const f = fixture();
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  registerWslHost(execHosts, "my-distro", "ubuntu");
  const provider = createWslHostSkillsProvider(
    { get: (name) => name === "execHosts" ? execHosts : undefined, logger: { warn() {} } },
    { signal: new AbortController().signal, invalidate: () => {} },
    skillFilesystem,
    { dshHome: f.dshHome, agentsHome: f.agentsHome, toLinuxPath: f.toLinuxPath, exists: () => false },
  );
  try {
    const candidates = candidatesOf(await provider.list({ cwd: "/home/andy/proj", host: "my-distro", hostIsOnlyMachine: true }));
    assert.equal(candidates.length, 2);
    for (const candidate of candidates) assert.equal(candidate.resourceBase?.host, "my-distro");
  } finally {
    rmSync(f.home, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/wsl-host-skills.test.mjs` — 第一例因导出不存在而失败；第二例 `warns.length` 为 0；第三例 `candidates.length` 为 0。

- [ ] **Step 3: 实现**

import 区：删 `import { environmentSnapshot } from "./environment-watch.js";`，加 `import { existsSync } from "node:fs";` 与 `import { isWslHost as defaultIsWslHost } from "./wsl-hosts.js";`；**删除**本地的 `function defaultIsWslHost(…)`。

`HostUserSkillsOptions` 追加字段：
```ts
  /** Existence probe for the unmapped-root warning; defaults to `existsSync`. */
  readonly exists?: (path: string) => boolean;
```

在 `createWslHostSkillsProvider` 之前新增两个导出：

```ts
/** Optional explicit roots; production leaves this empty and reads the environment. */
export interface HostUserSkillRootOverrides {
  readonly dshHome?: string | undefined;
  readonly agentsHome?: string | undefined;
}

/**
 * The Windows host user skill roots upstream would read: `$DSH_HOME/skills` and
 * `$DSH_AGENTS_HOME/skills`, each falling back to `<home>/.dsh` / `<home>/.agents`.
 * @param env - the environment the variables come from.
 * @param home - the host user home.
 * @param overrides - explicit roots for tests.
 * @returns the two skill directories.
 */
export function hostUserSkillRoots(
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  overrides: HostUserSkillRootOverrides = {},
): { readonly dsh: string; readonly agents: string } {
  const configuredAgents = env.DSH_AGENTS_HOME?.trim() ?? "";
  return {
    dsh: join(overrides.dshHome ?? resolveDshHome(env, home), "skills"),
    agents: join(overrides.agentsHome ?? (configuredAgents.length > 0 ? configuredAgents : join(home, ".agents")), "skills"),
  };
}

/**
 * Host user skill roots that exist but have no `/mnt/<drive>` view in the
 * distro, so `wsl-host-skills` skips them wholesale. An absent root is "no
 * skills", not a failure, and is not reported.
 * @param env - the environment the variables come from.
 * @param home - the host user home.
 * @param overrides - explicit roots for tests.
 * @param exists - existence probe; defaults to `existsSync`.
 * @returns `root (no-wsl-mount-mapping)` for every unmapped existing root.
 */
export function hostSkillRootMappingProblems(
  env: Readonly<Record<string, string | undefined>>,
  home: string = homedir(),
  overrides: HostUserSkillRootOverrides = {},
  exists: (path: string) => boolean = existsSync,
): string[] {
  const roots = hostUserSkillRoots(env, home, overrides);
  const problems: string[] = [];
  for (const root of [roots.dsh, roots.agents]) {
    if (windowsToLinuxMount(root) !== undefined) continue;
    if (!exists(root)) continue;
    problems.push(`${root} (no-wsl-mount-mapping)`);
  }
  return problems;
}
```

`createWslHostSkillsProvider` 内：把 `dshHome` / `configuredAgents` / `agentsHome` / `dshSkills` / `agentsSkills` 的五行推导替换为
```ts
  const roots = hostUserSkillRoots(env, home, { dshHome: options.dshHome, agentsHome: options.agentsHome });
  const dshSkills = roots.dsh;
  const agentsSkills = roots.agents;
```
（下方原有的 `const roots = { dsh: dshSkills, agents: agentsSkills };` 删除。）在 `const inner = new skillFilesystem.FileSystemSkillProvider(…)` 之后追加一次性的 warn：
```ts
  for (const problem of hostSkillRootMappingProblems(env, home, { dshHome: options.dshHome, agentsHome: options.agentsHome }, options.exists)) {
    logger.warn(`wsl-host-skills: skipping host user skill root ${problem}; the distro cannot see it, so put DSH_HOME / DSH_AGENTS_HOME on a Windows drive or use the default %USERPROFILE% roots`);
  }
```

- [ ] **Step 4: 运行确认通过**：`pnpm run build && pnpm run lint:types && node --test test/wsl-host-skills.test.mjs` — 11/11 pass。

- [ ] **Step 5: 提交**

```bash
git add src/wsl-host-skills.ts test/wsl-host-skills.test.mjs lib/wsl-host-skills.js lib/wsl-host-skills.d.ts
git commit -m "feat(skills): name the host skill roots the distro cannot see, once"
```

---

### Task 8: `preflight` 会话提示

**Files:**
- Modify: `src/preflight.ts`（import 区 :42；`skillRootProblems` 之后新增导出；`check` 内 :445 `fs` 门控之前接线）
- Test: `test/preflight.test.mjs`（顶部追加 `import test from "node:test";`、`import { hostSkillRootMappingAdvisory } from "../lib/preflight.js"`）

**Interfaces:**
- Consumes: Task 7 的 `hostSkillRootMappingProblems`；既有 `blocked`、`announce`、`isPosixAbsolute`。
- Produces: `hostSkillRootMappingAdvisory(cwd, env?, home?, exists?): string | undefined`；会话通知名 `wsl-preflight-skill-roots-mapping`。

- [ ] **Step 1: 写失败测试** — 追加：

```js
test("hostSkillRootMappingAdvisory reports only distro-native sessions and only unmapped existing roots", () => {
  const env = { DSH_AGENTS_HOME: "/opt/agents" };
  const agentsRoot = join("/opt/agents", "skills");
  assert.equal(hostSkillRootMappingAdvisory("C:\\Users\\u\\proj", env, "/home/u", (p) => p === agentsRoot), undefined, "a Host session reads host roots through the host fs; no mapping needed");
  assert.equal(hostSkillRootMappingAdvisory("/home/u/proj", env, "/home/u", () => false), undefined, "nothing unmapped exists");
  const advisory = hostSkillRootMappingAdvisory("/home/u/proj", env, "/home/u", (p) => p === agentsRoot);
  assert.match(advisory ?? "", /no-wsl-mount-mapping/u);
  assert.match(advisory ?? "", /DSH_AGENTS_HOME/u, "the remedy is in the advisory");
});

test("a distro-native session is told which host skill roots have no /mnt mapping", { skip: process.platform === "win32" }, async () => {
  const wslPath = await fakeWsl("wsl-preloadmap.exe", join(dir, "absent-map"));
  const f = fakeCtx();
  /** @type {Array<{name: string, order: number, text: () => string}>} */
  const contexts = [];
  const injectPrompt = (_names, install) => install({ systemPrompt: { context: (entry) => contexts.push(entry) } });
  const previous = process.env.DSH_AGENTS_HOME;
  process.env.DSH_AGENTS_HOME = dir; // exists, POSIX, no drive letter
  try {
    await apply(/** @type {never} */ (wireCtx(f)), { distro: "ubuntu", wslPath, sandbox: true });
    await f.fire({ agent: { id: "a-map", session: { header: { cwd: "/home/u/proj" } }, ctx: { inject: injectPrompt } } }, 250);
    const entry = contexts.find((candidate) => candidate.name === "wsl-preflight-skill-roots-mapping");
    assert.ok(entry, "the mapping notice landed in the session");
    assert.match(entry.text(), /no-wsl-mount-mapping/u);
  } finally {
    if (previous === undefined) delete process.env.DSH_AGENTS_HOME;
    else process.env.DSH_AGENTS_HOME = previous;
  }
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/preflight.test.mjs` — 导出不存在 / 通知未出现。

- [ ] **Step 3: 实现**

import 区：`import { isWslUnc } from "./paths.js";` 改为 `import { isPosixAbsolute, isWslUnc } from "./paths.js";`；加 `import { existsSync } from "node:fs";` 与 `import { hostSkillRootMappingProblems } from "./wsl-host-skills.js";`。

`skillRootProblems` 之后新增导出：

```ts
/**
 * The advisory for host user-skill roots the distro cannot see, or undefined
 * when there is nothing to report. Only a distro-native session (a POSIX cwd,
 * as the cwd rewrite leaves it) reads host roots through `wsl-host-skills`,
 * so only such a session is told.
 * @param cwd - the session's working directory.
 * @param env - the environment `DSH_HOME` / `DSH_AGENTS_HOME` come from.
 * @param home - the host user home.
 * @param exists - existence probe for the roots.
 * @returns the advisory, remedy included, or undefined.
 */
export function hostSkillRootMappingAdvisory(
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (!isPosixAbsolute(cwd)) return undefined;
  const unmapped = hostSkillRootMappingProblems(env, home, {}, exists);
  if (unmapped.length === 0) return undefined;
  return `wsl-preflight: host user skill roots have no /mnt/<drive> mapping — ${unmapped.join("; ")}. The wsl-host-skills provider skips them in this session; put DSH_HOME / DSH_AGENTS_HOME on a Windows drive, or rely on the default %USERPROFILE% roots.`;
}
```

`check` 内，在 `const fs = typeof ctx.get === "function" ? …` 这一行**之前**插入（映射检查是纯计算，不依赖 fs）：

```ts
    // Host user-skill roots the distro cannot see: `wsl-host-skills` skips a
    // root with no `/mnt/<drive>` view, and the session would otherwise only
    // see a catalog missing those skills. Pure computation, before the fs gate.
    const mappingAdvisory = hostSkillRootMappingAdvisory(cwd);
    if (mappingAdvisory !== undefined) {
      announce(agent, blocked(mappingAdvisory), "warn", "wsl-preflight-skill-roots-mapping");
    }
```

- [ ] **Step 4: 运行确认通过**：`pnpm run build && pnpm run lint:types && node --test test/preflight.test.mjs` — 全部 pass（Windows 上第二个用例按 `{ skip }` 跳过）。

- [ ] **Step 5: 提交**

```bash
git add src/preflight.ts test/preflight.test.mjs lib/preflight.js lib/preflight.d.ts
git commit -m "feat(preflight): tell a distro session which host skill roots have no /mnt mapping"
```

---

### Task 9: 全量构建与门禁

**Files:** `lib/**`（重建产物）

- [ ] **Step 1:** `pnpm run build` — 预期 exit 0。
- [ ] **Step 2:** `pnpm run lint:build && pnpm run lint:types && pnpm run test:syntax && pnpm run lint:style` — 全部 PASS。
- [ ] **Step 3:** `pnpm run test:unit` — 预期 0 fail。若有用例因旧谓词被替换而失败，按设计文档 §7 的回退表修正**测试夹具**（例如只 `addConfinedHandle` 的夹具现在也会被 `isWslHost` 认可，无需改动；只有期望「自定义 handle 被拒」的旧断言需要更新），不改生产代码的回退语义。
- [ ] **Step 4:** `pnpm run test:red-before` — 预期 PASS，并列出本分支新增的 catcher：`wsl-hosts.test.mjs`、`environment-wsl.test.mjs`、`provider-common.test.mjs`、`wsl-host-handle.test.mjs`、`lsp-wsl.test.mjs`、`run-code-guard.test.mjs`、`workspace-migration-row.test.mjs`、`remote-workspace-entry-route.test.mjs`、`wsl-host-skills.test.mjs`、`preflight.test.mjs`。
- [ ] **Step 5:** `pnpm run test:coverage` — 预期门槛全过（lines 85 / branches 84 / functions 70）。
- [ ] **Step 6:** 若 `lib/**` 有漂移：`git add lib && git commit -m "chore: rebuild lib for the WSL host registry"`。

---

### Task 10: 文档与 CHANGELOG

**Files:**
- Modify: `docs/ARCHITECTURE.md`、`docs/ARCHITECTURE.zh.md`（布局清单 `src/wsl-*.ts` 段；`environment-watch` 所在行）
- Modify: `docs/LIMITATIONS.md`、`docs/LIMITATIONS.zh.md`（「Bundled skills / 内置 skill」小节 `wsl-host-skills` 条目）
- Modify: `docs/CONFIGURATION.md`（`handle` 行）
- Modify: `docs/REQUIREMENTS.zh.md`（新增 R40）
- Modify: `CHANGELOG.md`（`[Unreleased]`）

- [ ] **Step 1: ARCHITECTURE** — 在两份文件的布局清单里 `src/wsl-filesystem.ts` 与 `src/wsl-host-skills.ts` 两行之间插入：

```text
src/wsl-hosts.ts           WSL host registry queries (isWslHost / wslHostDistro / wslHostHandles)
```
（中文版保持同一英文描述，与相邻行一致。）并把模块表中 `environment-watch` 一行的描述末尾追加一句：英文 `Also records every WSL handle with its distro (confined or not) for the shared queries in wsl-hosts.ts.`，中文 `并把每个 WSL handle 及其发行版（不论是否 confined）登记到注册表，供 wsl-hosts.ts 的共享查询读取。`

- [ ] **Step 2: LIMITATIONS** — 在 `wsl-host-skills` 条目末尾（两种语言）追加：英文 `A custom environment-wsl handle is recognised through the plugin's host registry, not only the wsl- prefix. A host user root with no /mnt/<drive> mapping is named in the session by wsl-preflight (no-wsl-mount-mapping) and logged once by the provider. Workspace migration from a UNC path still resolves the default wsl-<distro> handle; a custom handle is not discovered from a UNC path.`，中文 `自定义 environment-wsl handle 经插件宿主注册表识别，不再只依赖 wsl- 前缀。没有 /mnt/<盘符> 映射的宿主用户根会由 wsl-preflight 在会话里点名（no-wsl-mount-mapping），provider 另记一次日志。从 UNC 路径做工作区迁移仍解析默认的 wsl-<发行版> handle，自定义 handle 不会从 UNC 路径被发现。`

- [ ] **Step 3: CONFIGURATION** — `handle` 行改为：

```text
| `handle` | `''` | `environment-wsl` only: custom `execHosts` handle (empty defaults to `wsl-<distro>`). Fully supported: every plugin row resolves the handle's distro through the host registry. |
```

- [ ] **Step 4: REQUIREMENTS.zh.md** — 在 R39 行之后插入（测试列必须引用已存在的测试文件，`check-requirements` 会校验）：

```text
| R40 | WSL 宿主注册表：`environment-wsl` 把每个注册的 handle（含自定义 `handle:`，不论是否 confined）连同发行版登记到 `execHosts` 上的注册表；`wsl-hosts.ts` 提供共享查询 `isWslHost` / `wslHostDistro` / `wslHostHandles`，注册表未挂载时回退 confined 标记与 `wsl-<distro>` 前缀约定；`resolveExecHostDistro` 注册表优先于 `displayName`，`resolveWslHostHandle` 接受已注册的任意形状 handle；没有 `/mnt/<盘符>` 映射的宿主 skill 根由 preflight 以 `wsl-preflight-skill-roots-mapping` 在会话点名并由 provider 记一次 warn | ARCHITECTURE；LIMITATIONS「内置 skill」；CONFIGURATION `handle`；CHANGELOG | ①②③：注册表引用计数与释放、未挂载/抛错/不可扩展时逐一回退、注册表优先于 displayName、无映射根三态与 warn 一次、仅 POSIX cwd 的会话收到提示 | `wsl-hosts.test.mjs`、`environment-wsl.test.mjs`、`provider-common.test.mjs`、`wsl-host-handle.test.mjs`、`lsp-wsl.test.mjs`、`run-code-guard.test.mjs`、`workspace-migration-row.test.mjs`、`remote-workspace-entry-route.test.mjs`、`wsl-host-skills.test.mjs`、`preflight.test.mjs` | 从 UNC 路径迁移仍解析默认 `wsl-<发行版>` handle |
```

- [ ] **Step 5: CHANGELOG** — `## [Unreleased]` 下：新增 `### Added` 段放在现有 `### Fixed` 段**之前**；两条新 Fixed 追加到现有 `### Fixed` 段的 #195 条目**之后**。最终内容：

```markdown
### Added

- **Unmapped host skill roots are named in the session.** When `DSH_HOME` or `DSH_AGENTS_HOME` points off the Windows drives, `wsl-host-skills` used to skip the root silently; a distro-native session now gets a `wsl-preflight` notice (`no-wsl-mount-mapping`, remedy included) and the provider logs the skip once.

### Fixed

- **A custom `environment-wsl` `handle:` works everywhere.** The row now records every WSL handle with its distro in a registry the plugin's rows read through shared queries (`src/wsl-hosts.ts`), so LSP, run_code, the ptc runtime, workspace migration, the remote-workspace entry route and Layer B user skills recognise a custom handle without the `wsl-` prefix; the prefix stays as the fallback when the registry is not mounted.
- **A custom `displayName` no longer passes for a distro name.** `resolveExecHostDistro` reads the registry first; the display-name heuristic and the `wsl-<distro>` convention apply only to unregistered handles.
```

- [ ] **Step 6: 文档门禁** — `pnpm run lint:docs && pnpm run lint:requirements && pnpm run lint:links` — 全部 PASS（docs 一致性 0 drift；requirements 34/40 引用测试；links 0 broken）。

- [ ] **Step 7: 提交**

```bash
git add docs/ARCHITECTURE.md docs/ARCHITECTURE.zh.md docs/LIMITATIONS.md docs/LIMITATIONS.zh.md docs/CONFIGURATION.md docs/REQUIREMENTS.zh.md CHANGELOG.md
git commit -m "docs: describe the WSL host registry, custom handles and the unmapped-root notice"
```

- [ ] **Step 8: 推送并开 PR**

```bash
git push -u origin feat-wsl-host-registry
gh workflow run ci.yml --ref feat-wsl-host-registry   # 让 Windows leg 在合并前真跑（fork 跳过条件只作用于 pull_request）
```

PR 标题：`feat(wsl-hosts): record every WSL handle and share the host queries`；正文引用设计文档，列出 Global Constraints 里的回退保证与 Task 9 各门禁结果。

---

## 已知边界（不在本计划内）

- 从 UNC 路径做工作区迁移（`workspace-migration-plan.ts`）按 `wsl-${distro}` 请求 handle，自定义 handle 不会从 UNC 路径被发现；已写入 LIMITATIONS。
- `run-code-guard.remoteRunCodeDenial` 的裸默认谓词仍是前缀约定（该函数没有 ctx）；生产调用方始终传入基于注册表的 `isWslHostHandle`。
