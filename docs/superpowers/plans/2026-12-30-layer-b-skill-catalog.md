# Layer B skill 目录 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Layer B 会话里同名的宿主 skill 胜过发行版副本（rank 399/499，显式可测），并让宿主 skill 目录的变更经上游 chokidar 监听在下一次目录收集时可见（`watch: true` + 转发 `dispose`）。

**Architecture:** 两处改动都在 `src/wsl-host-skills.ts`：`relabelCandidate` 的 rank 常量，以及 `createWslHostSkillsProvider` 构造内层 `FileSystemSkillProvider` 的 `watch` 与返回对象的 `dispose`。正确性由整数 rank 论证保证（只翻转宿主 vs 发行版同源配对）。设计文档：[2026-12-30-layer-b-skill-catalog-design.md](../specs/2026-12-30-layer-b-skill-catalog-design.md)。

**Tech Stack:** TypeScript（tsc → `lib/`），node:test，`@deepseek-ai/dsh-skill-filesystem`（上游 `FileSystemSkillProvider` / chokidar）。

## Global Constraints

- 设计文档 §2 非目标：不新增模块、配置键、cordis 行；不改 `get()`/`list()` 门控与候选改标；不 watch 发行版根。
- 设计文档 §4.1：`USER_DSH_RANK = 399`、`USER_AGENTS_RANK = 499`（原 400/500）——rank 为整数，唯一被翻转的配对是宿主 vs 发行版同源根。
- 设计文档 §4.2：`watch: true`；内层 provider 的 `control` 必须仍是 `registerProvider` 传入的同一对象（`invalidate` 才能到达注册表）。
- 设计文档 §4.4（准确版本）：注册表通过 `provider.dispose()` 关闭监听；上游内层 provider 另外把 `dispose()` 绑定到 `control.signal` 的 abort，两条路径任一即可。我们转发 `dispose` 是为了履行注册表契约而不依赖 signal。
- 测试从 `../lib/*.js` 导入：改完 `src/` 先 `node scripts/build.mjs`，再 `git checkout -- client.js`（重建产物只差沙箱路径注释，绝不提交），再跑测试；`lib/**` 与 `src/` 同步提交。
- 测试等待一律用条件轮询，不用固定延迟；仓库 tsconfig 对 `test/**/*.mjs` 开启 checkJs+strict，测试参数需 JSDoc 类型。
- 不要 `git add -A`；只加任务列出的文件。提交信息用仓库的 conventional 风格。

---

## 文件结构

| 文件 | 职责 | 任务 |
|---|---|---|
| `src/wsl-host-skills.ts` | rank 常量；`watch: true`；provider 暴露 `dispose` | 1 |
| `test/wsl-host-skills.test.mjs` | rank 断言更新 + 次序用例 + watch 用例 | 1 |
| `docs/LIMITATIONS.md` / `.zh.md` | 纠正"每次查找重读"；写明同名规则与三条边界 | 2 |
| `docs/ARCHITECTURE.md` / `.zh.md` | 模块表 wsl-host-skills 行补一句 | 2 |
| `docs/REQUIREMENTS.zh.md` | 新增 R41 | 2 |
| `CHANGELOG.md` | `[Unreleased]` 的 Changed + Fixed | 2 |
| `docs/superpowers/specs/2026-12-30-layer-b-skill-catalog-design.md` | §4.4 一行修正 | 2 |
| `lib/**` | 任务 3 统一校验 | 3 |

---

### Task 1: rank 微调、打开 watch、转发 dispose

**Files:**
- Modify: `src/wsl-host-skills.ts:41-42`（常量）、`:303`（`watch`）、返回对象（`name`/`list`/`get` 之后）
- Test: `test/wsl-host-skills.test.mjs`（`:114`、`:122` 的 rank 断言；文件末尾追加两个用例）

**Interfaces:**
- Consumes: 上游 `FileSystemSkillProvider` 的 `watch` 配置项与 `dispose()`；现有 `SkillProviderControl { signal, invalidate }`。
- Produces: `createWslHostSkillsProvider(...)` 返回的 provider 多一个 `dispose(): Promise<void>`（委托内层），`list`/`get` 签名不变。

- [ ] **Step 1: 写失败测试** — 先改 `:114` 为 `assert.equal(dsh?.rank, 399);`、`:122` 为 `assert.equal(agents?.rank, 499);`，再在文件末尾追加：

```js
it("host roots outrank the distro's same-source roots by one rank step", () => {
  // The registry keeps the first candidate per name within one layer, ordered by
  // rank, then provider registration order, then local order. Lower wins, and the
  // distro's home roots carry upstream's 400 / 500: one step below flips only the
  // host-vs-distro pair of the same source.
  assert.ok(399 < 400, "host ~/.dsh/skills beats the distro's");
  assert.ok(499 < 500, "host ~/.agents/skills beats the distro's");
  assert.ok(499 > 400, "and .dsh still outranks .agents across both sources");
});

it("a change under a host skill root invalidates the catalog through the provider control", async () => {
  const f = fixture();
  const controller = new AbortController();
  let invalidated = 0;
  const provider = createWslHostSkillsProvider(
    fakeContext(),
    { signal: controller.signal, invalidate: () => { invalidated += 1; } },
    skillFilesystem,
    { dshHome: f.dshHome, agentsHome: f.agentsHome, toLinuxPath: f.toLinuxPath, exists: () => false },
  );
  try {
    const lookup = { cwd: "/home/andy/proj", host: HOST, hostIsOnlyMachine: true };
    await provider.list(lookup); // the first list lets the inner provider observe (watch) the roots
    mkdirSync(join(f.agentsHome, "skills", "late-skill"), { recursive: true });
    writeFileSync(join(f.agentsHome, "skills", "late-skill", "SKILL.md"), SKILL("late-skill"));
    for (let attempt = 0; attempt < 250 && invalidated === 0; attempt += 1) {
      await new Promise((/** @type {(resolve: () => void) => void} */ resolve) => setTimeout(resolve, 20));
    }
    assert.ok(invalidated >= 1, "chokidar saw the new skill and the control invalidated");
    const names = candidatesOf(await provider.list(lookup)).map((/** @type {{ name: string }} */ c) => c.name);
    assert.ok(names.includes("late-skill"), "a re-list after invalidation sees the new skill");
  } finally {
    await provider.dispose();
    controller.abort();
    rmSync(f.home, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: 运行确认失败**：`node --test test/wsl-host-skills.test.mjs` — 预期 rank 用例红（实际 400/500），watch 用例在 `invalidated >= 1` 处红（`watch: false` 下恒为 0，5 s 后超时），且因 `provider.dispose` 尚不存在 `finally` 抛 TypeError——这正是要实现的两个点。

- [ ] **Step 3: 实现** — `src/wsl-host-skills.ts`：

```ts
const USER_DSH_RANK = 399;
const USER_AGENTS_RANK = 499;
```

构造内层 provider 处：
```ts
    watch: true,
```
（保留其余配置项不变。）

`SkillProvider` 接口（`readonly name; list(); get();`）追加：
```ts
  /** Close the wrapped provider's watchers; the registry calls it on dispose. */
  dispose(): Promise<void>;
```

返回对象追加（`get` 之后）：
```ts
    dispose: () => inner.dispose(),
```

`inner.dispose()` 的类型来自 `InnerSkillProvider`——给它也加上 `dispose(): Promise<void>;`。更新文件头注释里"not watched"相关措辞（若有）。

- [ ] **Step 4: 运行确认通过**：`node scripts/build.mjs && git checkout -- client.js && node --test test/wsl-host-skills.test.mjs && ./node_modules/.bin/tsc --noEmit` — 预期 13/13 pass（原 11 + 新 2），tsc 干净，测试进程正常退出（chokidar 已关闭）。

- [ ] **Step 5: 提交**

```bash
git add src/wsl-host-skills.ts test/wsl-host-skills.test.mjs lib/wsl-host-skills.js lib/wsl-host-skills.d.ts
git commit -m "feat(skills): let host roots outrank distro copies and watch them for changes"
```

---

### Task 2: 文档与 CHANGELOG

**Files:**
- Modify: `docs/LIMITATIONS.md:181`、`docs/LIMITATIONS.zh.md:74`（wsl-host-skills 条目）
- Modify: `docs/ARCHITECTURE.md:75`、`docs/ARCHITECTURE.zh.md`（wsl-host-skills 行）
- Modify: `docs/REQUIREMENTS.zh.md`（R40 之后）
- Modify: `CHANGELOG.md`（`[Unreleased]`）
- Modify: `docs/superpowers/specs/2026-12-30-layer-b-skill-catalog-design.md`（§4.4）

- [ ] **Step 1: LIMITATIONS** — 英文：把 `Host user skills are re-read on each lookup and are not watched in Layer B.` 替换为：

```text
Host user skill roots are watched through the upstream provider (chokidar on the Windows directories); a change shows up at the next catalog collection — the next turn's prompt or the next skill lookup — not in an already-open turn. When a host root and a distro root carry the same skill name, the host copy wins: it is relabelled one rank step below the distro's same-source root (399 vs 400, 499 vs 500), and the registry logs a warning for the dropped distro copy. Boundaries: distro roots are not watched (upstream never watches execution-host roots); a host root created after the first collection is picked up through the ancestor watch upstream opens for a missing root; `.dsh/skills` still outranks `.agents/skills` across both sources.
```
中文：把 `宿主用户 skill 每次查找重新读取，在 Layer B 中不做实时 watch。` 替换为：

```text
宿主用户 skill 根经上游 provider 监听（chokidar 监听 Windows 目录）；变更在下一次目录收集时生效——下一轮提示或下一次 skill 查找——而不是已打开的对话轮次。宿主根与发行版根同名时宿主副本胜出：它被改标为比发行版同源根低一档的 rank（399 对 400、499 对 500），注册表会为被淘汰的发行版副本记一条 warn。边界：发行版根不被监听（上游从不 watch 执行宿主上的根）；首次收集后才创建的宿主根会经上游为缺失根打开的祖先目录监听被发现；跨两个来源 `.dsh/skills` 仍优先于 `.agents/skills`。
```

- [ ] **Step 2: ARCHITECTURE** — 英文行末 `Standard, switchable and non-WSL lookups are untouched. |` → 在句前插入 `Host roots are watched and outrank same-source distro roots by one rank step. `；中文行（以 `wsl-host-skills` 定位）在"标准、可切换宿主与非 WSL 查找不受影响。"前插入 `宿主根被监听，并以低一档的 rank 胜过发行版同源根。`

- [ ] **Step 3: REQUIREMENTS.zh.md** — R40 行之后插入（测试列只引用已存在的文件）：

```text
| R41 | Layer B skill 目录的同名优先级与宿主 watch：`wsl-host-skills` 把宿主候选改标为 rank 399/499（比发行版同源根低一档，注册表按 rank → provider 注册顺序 → 本地顺序取首个），使宿主副本胜过发行版同名副本；内层上游 provider 以 `watch: true` 用 chokidar 监听宿主 skill 根，变更经 `control.invalidate` 使注册表缓存失效、在下一次目录收集生效；provider 转发 `dispose` 关闭监听 | ARCHITECTURE；LIMITATIONS「内置 skill」；CHANGELOG | ①②③：399 < 400 与 499 < 500 且 499 > 400、宿主根变更触发 invalidate 并在重新 list 后可见、dispose 关闭监听 | `wsl-host-skills.test.mjs` | 发行版根不 watch；首次收集后才创建的宿主根经祖先目录监听发现；生效时机为下一次收集 |
```

- [ ] **Step 4: CHANGELOG** — `## [Unreleased]` 下，在 `### Added` 段之后、`### Fixed` 段之前插入：

```markdown
### Changed

- **Same-name Layer B skills now resolve to the Windows-host copy.** `wsl-host-skills` relabels host candidates one rank step below the distro's same-source roots (399 vs 400, 499 vs 500); before, the distro copy won only because upstream's provider registers first, and nothing documented it. `.dsh/skills` still outranks `.agents/skills` across both sources.
```
并在 `### Fixed` 段末尾追加：
```markdown
- **Host user skill changes are visible without a restart.** The Layer B provider now watches the Windows host skill roots through the upstream provider (chokidar) and forwards `dispose`; a change invalidates the catalog and shows up at the next collection instead of only after a restart. Added the watch and rank cases to `test/wsl-host-skills.test.mjs`.
```

- [ ] **Step 5: spec §4.4** — 把该节正文替换为：

```text
注册表通过 `provider.dispose()` 关闭监听；上游内层 provider 另外把 `dispose()` 绑定到 `control.signal` 的 abort，两条路径任一即可。我们转发 `dispose` 是为了履行注册表契约而不依赖 signal。
```

- [ ] **Step 6: 门禁** — `node scripts/check-doc-consistency.mjs && node scripts/check-requirements.mjs && node scripts/check-links.mjs && node test/style.mjs && node --test test/doc-consistency.test.mjs test/lint-rules.test.mjs` — 全部 PASS（Markdown 以换行结尾）。

- [ ] **Step 7: 提交**

```bash
git add docs/LIMITATIONS.md docs/LIMITATIONS.zh.md docs/ARCHITECTURE.md docs/ARCHITECTURE.zh.md docs/REQUIREMENTS.zh.md CHANGELOG.md docs/superpowers/specs/2026-12-30-layer-b-skill-catalog-design.md
git commit -m "docs: state the Layer B skill precedence rule and the host-root watch"
```

---

### Task 3: 全量门禁

- [ ] **Step 1:** `node scripts/build.mjs && git checkout -- client.js && node test/build-freshness.mjs && ./node_modules/.bin/tsc --noEmit && node test/syntax.mjs && node test/style.mjs` — 全部 PASS（`build-freshness` 只允许 `client.js` 因沙箱路径注释显示 stale）。
- [ ] **Step 2:** `node scripts/assert-red-before.mjs` — 预期 PASS，catcher 为 `wsl-host-skills.test.mjs`。
- [ ] **Step 3:** 覆盖率：取 `package.json` 的 `test:coverage` 脚本值原样执行（`node scripts/coverage-gate.mjs -- …`）— 预期门槛全过（85/84/70）。
- [ ] **Step 4:** 若 `lib/**` 有漂移则 `git add lib && git commit -m "chore: rebuild lib for the host-root watch"`；否则不提交。

---

## 已知边界（不在本计划内）

- 发行版根不 watch；首次收集后才创建的宿主根经祖先目录监听发现；生效时机是下一次收集（均已写入 LIMITATIONS / R41）。
- 注册表为被淘汰的发行版副本记 warn 是上游行为，本计划不改。
