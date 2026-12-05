# denyReads 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给插件一个默认关闭的 `denyReads` 设置——受限会话里，名单内的目录和文件对命令不可见，读文件、列目录、搜索工具明确拒绝。

**Architecture:** 沿用 bubblewrap 挂载遮蔽（目录 `--tmpfs` 加 `--remount-ro`，文件 `--ro-bind /dev/null`），经 `src/bwrap.ts` 这一个构建器进入会话运行时、受限写入常驻和一次性路径。名单由新的无 peer 模块 `src/deny-reads.ts` 在发行版内解析成物理路径并缓存。读文件工具和搜索在宿主侧用同一份解析结果，按物理路径拒绝。

**Tech Stack:** TypeScript（`src/` 编译到 `lib/`，`pnpm run build`）、bubblewrap、`node --test` 驱动的自运行断言文件（直接跑 `lib/*.js`）。

**Spec:** `docs/superpowers/specs/2026-12-03-deny-reads-design.md`

状态：**已执行；终审与终审修复完成，复审确认发现项全部处理，留有一条测试缺口**（2026-12-05）。
承接上述设计；本文是带日期的执行计划，不是现行行为或发布承诺。工作项 1–8 已执行并逐项通过审查
（2026-12-03 至 2026-12-04）；整分支终审（2026-12-04）的结论是「修完后可以」，终审修复波次
（2026-12-05，11 笔提交）已执行，范围受限复审（2026-12-05）确认终审的发现项全部处理。合并之后
仍待处理的事项列在「执行状态」表之后。

**执行状态**：

| 工作项 | 状态 | 提交 | 审查结论 |
|---|---|---|---|
| 1 名单解析器 | 完成 | `94f364b`、`65ecce3`（R5 失败关闭）、`2852464`（R6） | 审查发现 1 条 Important（探测输出残缺被当成功缓存），一轮修复后复审通过 |
| 2 profile 与约束链路 | 完成 | `20cdd27` | 通过 |
| 3 命令面 | 完成 | `9d8c3d8`、`2f52360`（三条路线测试）、`ec58d37`（R7 报错主体） | 审查发现 1 条 Important（两条生产路线没有测试），一轮修复后复审通过 |
| 4 文件工具面 | 完成 | `d6a0f27`、`010cc98`（R9 变更入口守卫）、`e6a42a9`（探测失败映射为 `FsError`） | 通过；1 条计划强制的 Important（读守卫的竞态窗口，R10）记录为已知边界 |
| 5 搜索面 | 完成 | `73ace61`、`e0a68ea`、`fc368d2` 的搜索守卫部分（R13，外部实现）、`7d31afe`（R13 的记录与探针 6d 段的扩展，属工作项 5 的 R13 这条线，也是工作项 6 的来源）、`d653147`（接线测试）、`104fba7`（listDir 过滤测试）、`2484cdb`（命令面跳过日志） | 两轮审查、两轮修复后通过 |
| 6 真机探针 | 完成 | `5ebdff0` | 通过；Ubuntu (host) 37/37 |
| 7 用户文档 | 完成 | `fe5ed1a`、`1aea4e3`（接手的实现者收尾）、`8d6d07e`（英文侧一处成因写窄的修正） | 审查发现 1 条 Important（DIAGNOSTICS 英文侧把探测输出不全的成因写窄成“行数少于条目数”），一轮修复后复审通过 |
| 8 治理文档 | 完成 | `b579b21`、`6af03a9`（设计 Status 的枚举） | 审查发现 1 条 Important（设计 Status 的枚举漏了 R13），一轮修复后复审通过 |
| 整分支终审 | 完成 | 范围 `f93efb5..6af03a9`，31 笔提交 | 结论「修完后可以」：两条 Critical（C1 默认配置下命令面可经 Windows interop 绕过；C2 大小写不敏感的挂载上换大小写绕过）、六条 Important、十三条 Minor；裁定 R19–R32 |
| 终审修复波次 | 完成 | `60b4e20`、`1860996`、`69543a3`、`d37fd83`、`38db042`、`3ea7ef4`、`eb97419`、`103a208`、`fb3c073`、`0c30cca`、`d5ff42a` | 范围受限复审：终审的发现项全部处理；修复 diff 新增一条 Important（测试缺口，R38）与四条 Minor（R39）未闭合 |

各步骤的 `- [ ]` 复选框不再逐个勾选；执行进度以上表为准。

**最终门禁**（`d5ff42a`，控制者独立运行，2026-12-05）：`pnpm test` 177/177、`lint:docs` 15 对
0 漂移、`lint:links` 891 条 0 失效；`pnpm run test:coverage` 行 97.47%、分支 88.63%、函数 91.23%，
70/70 模块；`bash test/probe/sandbox.sh` 37/37；`pnpm run sync:windows` 已同步并核对通过
（2026-12-05，新代码在重启 DSH 之后生效）。

**合并之后仍待处理**（维护者在 2026-12-05 决定带着第 1 条合并）：

1. **测试缺口（R38，复审新增的 Important，不改源码）。** `test/deny-reads.test.mjs` 里折叠核对的夹具
   钉不住两条分支：删掉 `src/deny-reads.ts` 里「全大写的段改试全小写」「候选路径带上其余部分」或
   自检的任一方向，21 条 check 仍然全绿，而真机探测会把 Windows 盘上的条目报成 `d`。补三条夹具：
   全大写的目录加只在改试小写时才答同一身份的 `stat` → `c`；不含字母的叶子加只折祖先的 `stat` →
   `c`；各只过一个方向的 `tr` → `u`。R39 的措辞可以在同一次里改。
2. **19 项闭合探针**（`test/probe/run-all-when-closed.sh --include-fs`），须在 Harness 关闭后由
   维护者运行；它覆盖会话运行时，不含 denyReads 的腿。
3. **在更老的 WSL 内核上确认 `/proc/<pid>/root`**（R23）：本机内核 6.18 上沙箱内读不到，旧内核
   未验证。
4. **留给维护者的决定**（设计文档「未决与后续」(g)）：名单非空而缺 `interopVisibility: masked` 与
   `socketIsolation: strict` 时，是继续只 warn 还是拒绝运行受限命令。

**已知阻塞（与本计划无关，2026-12-03 核对）**：`main` 的 HEAD（`f93efb5`）上 `pnpm test`
在 `lint:style` 就失败——「every tracked docs/*.md ships (or is a named exception)」点名
`docs/UPSTREAM-SESSION-STARTUP.md`：该提交新增了这份文档，但没有把它列进 `package.json` 的
`files`，也没有列进 `test/style.mjs` 的 `docsExceptions`。本计划要求每次提交前 `pnpm test`
通过，所以开工前要先在单独的一笔提交里修掉它（列进哪一边由维护者定），再开始工作项 1。

## Global Constraints

- 在 `main` 之外的新分支上执行（建议 `feat/deny-reads`）。`src/` 是源码，`lib/` 是提交进仓的
  构建产物，禁止手改 `lib/`；改过 `src/` 就跑 `pnpm run build`，`lib/` 随同一提交入库。
- 单测直接跑发布产物 `lib/*.js`，所以每轮“改 `src/` → 跑测试”之间都要先 `pnpm run build`。
- 新增测试文件必须同时列入 `package.json` 的 `test:unit` 和 `test:coverage` 两个脚本的文件
  列表（`lint:requirements` 会校验）。
- 代码风格：双引号、2 空格、LF；禁止 tab 和 BOM；禁止 `any` 和 `!` 非空断言；类型收窄用
  `assert.ok` 或带注释的 `as`。
- 图层门禁：`@deepseek-ai/*` 的运行时导入只允许在 provider/integration 模块。本计划新建和
  修改的 `deny-reads.ts`、`search-deny.ts`、`search-route.ts`、`search-exec.ts`、`bwrap.ts`、
  `sandbox-core.ts`、`fs-decisions.ts`、`paths.ts`、`writable-roots.ts`、`agent-confined.ts`、
  `session-runtime.ts` 必须保持无 peer（`import type` 允许）。
- `denyReads` 默认 `[]`。名单为空时：不探测、不加参数、不多一次往返、搜索路径逐字节不变。
- 只在受限模式生效：`sandbox: false`，或模式为 `undefined` / `danger-full-access` 时返回空遮蔽。
- `enforcement` 恒为 `partial`，不改。
- `FS_READ_DENIED` 的拒绝文案是固定的英文，不走本地化：`FS_*` 拒绝文案被工具层按字符串
  匹配（见 LIMITATIONS「消息本地化」）。
- bubblewrap 的事实（2026-12-03 在 bwrap 0.11.1 上实测，不要偏离）：没有 `--ro-tmpfs`；
  目录用 `--tmpfs D` 紧跟 `--remount-ro D`；文件用 `--ro-bind /dev/null F`；遮蔽排在可写绑定
  之后；目标不存在时 bwrap 报错，所以调用方只传已存在的路径；嵌套遮蔽会报错，所以只保留最
  外层条目。
- ripgrep 的事实（2026-12-03 在 rg 15.1.0 上实测，不要偏离）：后匹配的 `--glob` 胜出，排除
  参数必须紧贴 `--` 之前；glob 相对工作目录匹配，开头的 `/` 表示锚定在顶层；命令行上显式给出
  的符号链接会被跟随。
- 文档先落中文，再对齐英文。`lint:docs` 的 R5 要求一对文档的 `## ` 标题数相同；
  CONFIGURATION 一对文档的配置键行（首列）也必须相同。
- 每个工作项一次提交，只含一个逻辑变更。提交说明用英文祈使句标题，正文写明改动、原因和
  检查结果。提交前 `pnpm test` 必须通过。
- 提交时 `git add` 本工作项列出的源码、测试、文档，再加上整个 `lib/`。提交前看一眼
  `git status --short`：除了本工作项的文件和 `lib/` 下对应的构建产物，不应有别的改动。

## Review Focus

设计隐含、但最容易伤到使用者的几类输入。每条都已经在 owning 工作项里有测试钉住：

1. 模型先用命令在工作区里建一个指向 `~/.ssh` 的符号链接，再用读文件工具经它读取。受限命令
   里链接建得出来（实测），不受约束的读取 agent 会跟随它。读文件工具必须比对物理路径。
   → 工作项 4「a read under a denyReads path is refused with FS_READ_DENIED, by physical path」。
2. 搜索工具自带的 `--glob=` 包含规则如果排在排除规则之后，会把名单里的文件重新搜出来。
   排除参数必须插在工具的 glob 之后、`--` 之前。
   → 工作项 5「withSearchGlobs inserts the excludes after the tool's own globs, before `--`」。
3. 名单条目此刻不存在、稍后才出现。不能报错；60 秒后重新探测时纳入。
   → 工作项 1「resolveDenyMasks probes once per distro and list, and re-probes after the TTL」。
4. 嵌套或重复的条目（`~/.ssh` 和 `~/.ssh/id`）。bwrap 对嵌套挂载点报错，解析器必须只留最外层。
   → 工作项 1「nested and duplicate entries keep only the outermost mask」。
5. 搜索的显式目标是通往名单目录的符号链接。rg 会跟随它，所以必须按物理路径拒绝。
   → 工作项 5「the guard refuses a target that resolves into a denied path」。

另外三条同样有测试：agent 不在时，一次性回退必须跑带排除参数的 argv（工作项 5）；名单为空时
读文件不多一次往返（工作项 4）；探测失败时命令以 `SANDBOX_UNAVAILABLE` 失败关闭（工作项 3）。

---

### Task 1: 路径工具与名单解析器

**Files:**
- Modify: `src/paths.ts`（`isPosixAbsolute` 之后，约第 85 行起）
- Modify: `src/writable-roots.ts:82-102`（删除私有的 `normalizeLinux` 与 `contains`，改用
  `paths.js` 的导出；文件内其余调用点只改名字）
- Create: `src/deny-reads.ts`
- Create: `test/deny-reads.test.mjs`
- Modify: `test/paths.test.mjs`（文件末尾的汇总之前追加两条 check）
- Modify: `package.json`（`test:unit` 与 `test:coverage` 的文件列表各加
  `test/deny-reads.test.mjs`，放在 `test/writable-roots.test.mjs` 之后）

**Interfaces:**
- Consumes: 无（本任务是被后面所有任务依赖的底层）。
- Produces:

```ts
// lib/paths.js
export function normalizeLinuxPath(value: string): string; // "/a//b/./c/../d" → "/a/b/d"
export function linuxPathContains(path: string, parent: string): boolean; // parent === "/" 时恒为 true

// lib/deny-reads.ts —— 全部无 peer
export interface DenyMasks { readonly dirs: readonly string[]; readonly files: readonly string[] }
export interface DenySkipped { entry: string; reason: "missing" | "type" | "home" }
export interface DenyResolved { masks: DenyMasks; skipped: DenySkipped[] }
export const EMPTY_DENY_MASKS: DenyMasks; // 冻结的空数组
export class DenyReadError extends Error { readonly entry: string; readonly reason: string } // name "DenyReadError"
export class DenyReadsProbeError extends Error; // name "DenyReadsProbeError"
export function validateDenyReadsConfig(values: readonly string[] | undefined): void;
export function denyReadsProbeScript(): string;
export function denyReadsProbeArgv(wslPath: string, distro: string, entries: readonly string[]): string[];
export function parseDenyReadsFacts(text: string, entries: readonly string[]): DenyResolved;
export function isDeniedReadPath(linuxPath: string, masks: DenyMasks): boolean;
export function denyReadsConflict(masks: DenyMasks, roots: readonly string[]): string | undefined;
export const DENY_FACTS_TTL_MS = 60_000;
export function resetDenyReadsCache(): void;
export async function resolveDenyMasks(options: {
  entries: readonly string[];
  wslPath: string;
  distro: string;
  run: (argv: string[]) => Promise<string>;
  signal?: AbortSignal | undefined;
}): Promise<DenyResolved>;
```

- [ ] **Step 1: 写失败的测试 `test/deny-reads.test.mjs`**

文件头、`check`/`runCheck` 骨架照抄 `test/socket-isolation.test.mjs:1-45`，import 改成从
`../lib/deny-reads.js` 引入 Interfaces 里 `lib/deny-reads.ts` 的全部导出，然后是：

```js
const FACTS = "d /home/u/.ssh\nf /home/u/.git-credentials\nm 2\no 3\nh 4\n";
const ENTRIES = ["~/.ssh", "~/.git-credentials", "/absent", "/dev/tty", "~/later"];

await check("validateDenyReadsConfig accepts ~, ~/... and absolute Linux paths; refuses every other spelling", async () => {
  validateDenyReadsConfig(["~", "~/.ssh", "/etc/secret"]);
  validateDenyReadsConfig(undefined);
  for (const bad of ["relative/path", "C:\\Users", "\\\\wsl.localhost\\ubuntu\\etc", "~user/.ssh", "", "a\nb"]) {
    assert.throws(() => validateDenyReadsConfig([bad]), /denyReads: /, JSON.stringify(bad));
  }
});

await check("denyReadsProbeArgv runs the script in the distro with the entries as arguments", async () => {
  assert.deepEqual(denyReadsProbeArgv("wsl.exe", "ubuntu", ["~/.ssh", "/etc/x"]), ["wsl.exe", "-d", "ubuntu", "--exec", "sh", "-c", denyReadsProbeScript(), "wsl-deny-reads", "~/.ssh", "/etc/x"]);
  assert.deepEqual(denyReadsProbeArgv("wsl.exe", "", ["~"]).slice(0, 3), ["wsl.exe", "--exec", "sh"]);
});

await check("parseDenyReadsFacts splits directories, files and the skipped entries", async () => {
  assert.deepEqual(parseDenyReadsFacts(FACTS, ENTRIES), {
    masks: { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] },
    skipped: [
      { entry: "/absent", reason: "missing" },
      { entry: "/dev/tty", reason: "type" },
      { entry: "~/later", reason: "home" },
    ],
  });
});

await check("nested and duplicate entries keep only the outermost mask", async () => {
  const facts = "f /home/u/.ssh/id\nd /home/u/.ssh\nd /home/u\nf /home/u/.ssh/id\nf /home/u/creds\n";
  assert.deepEqual(parseDenyReadsFacts(facts, ["a", "b", "c", "d", "e"]).masks, { dirs: ["/home/u"], files: [] });
});

await check("isDeniedReadPath matches a directory's subtree and a file exactly", async () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/creds"] };
  for (const hidden of ["/home/u/.ssh", "/home/u/.ssh/id", "/home/u/creds"]) assert.equal(isDeniedReadPath(hidden, masks), true, hidden);
  for (const visible of ["/home/u/.sshx", "/home/u/creds/x", "/other", "/home"]) assert.equal(isDeniedReadPath(visible, masks), false, visible);
});

await check("denyReadsConflict names the first root equal to or under a denied path", async () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/creds"] };
  assert.equal(denyReadsConflict(masks, ["/home/u/proj", "/home/u/.ssh/work"]), "/home/u/.ssh/work");
  assert.equal(denyReadsConflict(masks, ["/home/u/creds"]), "/home/u/creds");
  assert.equal(denyReadsConflict(masks, ["/home/u/proj", "/home"]), undefined);
});

await check("resolveDenyMasks probes once per distro and list, and re-probes after the TTL", async () => {
  resetDenyReadsCache();
  let calls = 0;
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  try {
    const run = async () => { calls += 1; return FACTS; };
    const input = { entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run };
    assert.deepEqual((await resolveDenyMasks(input)).masks, { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] });
    await resolveDenyMasks(input);
    assert.equal(calls, 1, "the second call reused the cached facts");
    now += DENY_FACTS_TTL_MS;
    await resolveDenyMasks(input);
    assert.equal(calls, 2, "an entry created after the first probe is picked up once the facts expire");
    await resolveDenyMasks({ ...input, distro: "debian" });
    assert.equal(calls, 3, "another distro is another probe");
  } finally {
    Date.now = realNow;
  }
});

await check("an empty list is the empty masks, with no probe", async () => {
  resetDenyReadsCache();
  let called = 0;
  const resolved = await resolveDenyMasks({ entries: [], wslPath: "wsl.exe", distro: "ubuntu", run: async () => { called += 1; return ""; } });
  assert.deepEqual(resolved, { masks: EMPTY_DENY_MASKS, skipped: [] });
  assert.equal(called, 0);
});

await check("a failed probe throws DenyReadsProbeError and is retried", async () => {
  resetDenyReadsCache();
  let calls = 0;
  const flaky = async () => { calls += 1; if (calls === 1) throw new Error("boom"); return FACTS; };
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run: flaky }),
    (error) => error instanceof DenyReadsProbeError,
  );
  assert.equal((await resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run: flaky })).masks.dirs.length, 1);
  assert.equal(calls, 2, "a failure is not cached");
});

await check("an invalid entry throws DenyReadError naming it, before any probe", async () => {
  resetDenyReadsCache();
  let called = 0;
  await assert.rejects(
    () => resolveDenyMasks({ entries: ["~/.ssh", "relative"], wslPath: "wsl.exe", distro: "ubuntu", run: async () => { called += 1; return ""; } }),
    (error) => error instanceof DenyReadError && error.entry === "relative",
  );
  assert.equal(called, 0);
});
```

在 `test/paths.test.mjs` 末尾的汇总之前追加（该文件的 `check` 是同步的；import 里加上
`linuxPathContains` 与 `normalizeLinuxPath`）：

```js
check("normalizeLinuxPath folds separators, dot and dot-dot", () => {
  assert.equal(normalizeLinuxPath("/a//b/./c/../d"), "/a/b/d");
  assert.equal(normalizeLinuxPath("/"), "/");
  assert.equal(normalizeLinuxPath("/a/../../x"), "/x");
});

check("linuxPathContains treats the root as containing everything", () => {
  assert.equal(linuxPathContains("/a/b", "/a"), true);
  assert.equal(linuxPathContains("/a/b", "/a/b"), true);
  assert.equal(linuxPathContains("/ab", "/a"), false);
  assert.equal(linuxPathContains("/x", "/"), true);
});
```

把 `test/deny-reads.test.mjs` 加进 `package.json` 的两个测试列表。

- [ ] **Step 2: 跑测试，确认失败**

Run: `node test/deny-reads.test.mjs`
Expected: FAIL，报 `Cannot find module '.../lib/deny-reads.js'`

- [ ] **Step 3: 在 `src/paths.ts` 导出两个路径工具，让 `writable-roots.ts` 改用它们**

`normalizeLinuxPath` 是 `writable-roots.ts` 里 `normalizeLinux` 的原样搬移，
`linuxPathContains` 是 `contains` 的原样搬移；行为一字不改。`writable-roots.ts` 删掉这两个
私有函数，改为从 `./paths.js` 导入。

- [ ] **Step 4: 实现 `src/deny-reads.ts`**

模块头注释按仓库惯例写明“编辑本文件后跑 `pnpm run build`”和 `@module`。要点：

- 条目规则：非空字符串，不含 `\u0000`、`\n`、`\r`；`~`、`~/…` 或绝对 Linux 路径
  （`isPosixAbsolute`）；`~user` 明确拒绝。`validateDenyReadsConfig` 抛普通 `Error`，消息以
  `denyReads: ` 开头，写法仿 `validateWritableRootsConfig`。`resolveDenyMasks` 遇到非法条目
  抛 `DenyReadError`，消息 `Invalid denyReads entry <JSON>: <reason>`。
- 探测脚本 `denyReadsProbeScript()` 逐字如下（`~` 用发行版里的 `$HOME` 展开）：

```sh
i=0
for p in "$@"; do
  case "$p" in "~"|"~/"*) [ -n "${HOME:-}" ] || p="" ;; esac
  case "$p" in "~") p="${HOME:-}";; "~/"*) p="${HOME:-}/${p#\~/}";; esac
  if [ -z "$p" ]; then printf 'h %s\n' "$i"
  else
    t=$(readlink -f -- "$p" 2>/dev/null) || t="$p"
    if [ -d "$t" ]; then printf 'd %s\n' "$t"
    elif [ -f "$t" ]; then printf 'f %s\n' "$t"
    elif [ -e "$t" ]; then printf 'o %s\n' "$i"
    else printf 'm %s\n' "$i"
    fi
  fi
  i=$((i+1))
done
```

- `denyReadsProbeArgv` 返回
  `[wslPath, ...(distro 非空 ? ["-d", distro] : []), "--exec", "sh", "-c", 脚本, "wsl-deny-reads", ...entries]`。
- `parseDenyReadsFacts`：`d`/`f` 行取物理路径，`m`/`o`/`h` 行按序号取回原始条目作为
  `skipped`。然后去重并去掉嵌套：目录按长度升序，落在已保留目录之内的丢弃；文件落在已保留
  目录之内或与之相同的丢弃。两个列表各自排序后返回普通对象。
- `isDeniedReadPath`：先用 `normalizeLinuxPath` 归一；命中任一目录（`linuxPathContains`）或
  与任一文件相同即为真。
- `denyReadsConflict`：按顺序返回第一个等于或位于名单路径之内的根；没有则 `undefined`。
- `resolveDenyMasks`：空名单直接返回 `{ masks: EMPTY_DENY_MASKS, skipped: [] }` 且不探测。
  否则先校验条目，再按 `(wslPath, distro, 名单)` 缓存，TTL `DENY_FACTS_TTL_MS`，写法照
  `socketMasksFor`：成功缓存、失败不缓存、并发共享同一个 promise。探测抛错时包成
  `DenyReadsProbeError`，消息
  `denyReads: could not read the distro's path facts (<原因>); fix the distro access or clear denyReads to accept the partial boundary`。
  解析后核对事实行数：识别出的 `d`/`f`/`m`/`o`/`h` 行数必须等于条目数。不等说明输出残缺或
  不是脚本的输出，同样包成 `DenyReadsProbeError`，不缓存（见文末「执行中的修正」R5）。
- 脚本在 `$HOME` 为空时对**每一个** `~` 或 `~/…` 条目输出 `h`，不展开、不探测（见文末
  「执行中的修正」R6）。

- [ ] **Step 5: 构建，跑测试，确认通过**

Run: `pnpm run build && node test/deny-reads.test.mjs && node test/paths.test.mjs && node test/writable-roots.test.mjs`
Expected: 三个文件全部 PASS

- [ ] **Step 6: 提交前门禁**

Run: `pnpm test`
Expected: 通过

- [ ] **Step 7: 提交**

```bash
git add src/paths.ts src/writable-roots.ts src/deny-reads.ts test/deny-reads.test.mjs test/paths.test.mjs package.json lib/
git commit -m "Resolve denyReads entries into bwrap masks" -m "A confined session can read the whole home directory, so a sandboxed command can post a private key out. The denyReads resolver turns the operator's list into physical paths inside the distro (directories, files, skipped entries) and is the one source every later surface reads. normalizeLinuxPath and linuxPathContains move to paths.ts so writable-roots.ts, deny-reads.ts and the search guard share them." -m "Checks: pnpm test"
```

---

### Task 2: profile 与约束链路

**Files:**
- Modify: `src/bwrap.ts:28-75`（`BwrapProfileOptions`）、`src/bwrap.ts:148-160`（参数拼装）
- Modify: `src/sandbox-core.ts:334`、`:426`、`:439`（`confine` 的 options 与调用）
- Modify: `src/agent-confined.ts:126-159`（请求字段）、`:169-205`（默认值、key、argvPrefix）
- Modify: `src/session-runtime.ts:76-106`（请求字段）、`:308-320`（key）、`:339-344`（argv）
- Test: `test/sandbox.test.mjs`、`test/session-runtime.test.mjs`、`test/agent.test.mjs`

**Interfaces:**
- Consumes: 无（`DenyMasks` 与这里定义的 `BwrapDenyMasks` 结构相同，互不导入）。
- Produces:

```ts
// lib/bwrap.js
export interface BwrapDenyMasks { readonly dirs: readonly string[]; readonly files: readonly string[] }
// BwrapProfileArgs 的选项多一个 denyMasks?: BwrapDenyMasks

// lib/sandbox-core.js
// WslSandbox.confine(argv, policy, options) 的 options 多一个 denyMasks?: BwrapDenyMasks | undefined

// lib/agent-confined.js
// ConfinedAgentRequest 多一个 denyMasks?: BwrapDenyMasks；confinedAgent 的默认值是空的两个数组

// lib/session-runtime.js
// SessionRuntimeRequest 多一个 denyMasks?: BwrapDenyMasks
```

- [ ] **Step 1: 写失败的测试**

`test/sandbox.test.mjs`，在「maskInterop shadows the WSL interop transport」之后追加：

```js
await check("deny masks shadow directories read-only and files with /dev/null", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, {
    distro: "ubuntu",
    denyMasks: { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] },
  });
  const dir = confined.argv.indexOf("/home/u/.ssh");
  assert.ok(dir > 0, "the denied directory is in the profile");
  assert.deepEqual(confined.argv.slice(dir - 1, dir + 2), ["--tmpfs", "/home/u/.ssh", "--remount-ro"]);
  const file = confined.argv.indexOf("/home/u/.git-credentials");
  assert.deepEqual(confined.argv.slice(file - 2, file + 1), ["--ro-bind", "/dev/null", "/home/u/.git-credentials"]);
});

await check("deny masks land after the writable binds they must survive", async () => {
  const confined = await flipping.confine(["sh", "-c", "true"], policy, {
    distro: "ubuntu",
    writableRoots: ["/home/u"],
    denyMasks: { dirs: ["/home/u/.ssh"], files: [] },
  });
  const grant = confined.argv.indexOf("/home/u");
  assert.ok(grant > 0, "the ancestor grant is bound");
  assert.ok(confined.argv.indexOf("/home/u/.ssh") > grant, "a grant covering the denied path must not re-expose it");
});

await check("empty deny masks add no arguments", async () => {
  const plain = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu" });
  const empty = await flipping.confine(["sh", "-c", "true"], policy, { distro: "ubuntu", denyMasks: { dirs: [], files: [] } });
  assert.deepEqual(empty.argv, plain.argv);
});
```

`test/session-runtime.test.mjs`，在「maskInterop is part of the key and shadows /run/WSL」之后
追加：

```js
check("deny masks are part of the key and land inside the scope", async () => {
  const { registry, spawns } = harness();
  const masks = { dirs: ["/home/andy/.ssh"], files: ["/home/andy/.git-credentials"] };
  const plain = registry.acquire(request);
  const denied = registry.acquire({ ...request, denyMasks: masks });
  assert.notEqual(plain, denied, "a different deny table is a different runtime");
  const prefix = spawns[1]?.argvPrefix ?? [];
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.ok(dir > 0, "the denied directory is in the profile");
  assert.deepEqual(prefix.slice(dir - 1, dir + 2), ["--tmpfs", "/home/andy/.ssh", "--remount-ro"]);
  const file = prefix.indexOf("/home/andy/.git-credentials");
  assert.deepEqual(prefix.slice(file - 2, file + 1), ["--ro-bind", "/dev/null", "/home/andy/.git-credentials"]);
  assert.equal(prefix[prefix.length - 1], "--", "the command separator is last");
  assert.equal(registry.acquire({ ...request, denyMasks: masks }), denied, "the same masks reuse the runtime");
});
```

`test/agent.test.mjs`，在「the confined factory keys the interop mask into the resident's identity」
之后追加（该文件用 `checkReg`）：

```js
checkReg("the confined factory keys the deny masks into the resident's identity", () => {
  resetConfinedAgents();
  const policy = { mode: "workspace-write", workspaceRoot: "/home/u/ws" };
  const masks = { dirs: ["/home/u/.ssh"], files: [] };
  const plain = confinedAgent({ distro: "ubuntu", policy });
  const denied = confinedAgent({ distro: "ubuntu", policy, denyMasks: masks });
  assert.notEqual(plain, denied, "a different deny table is a different resident");
  assert.equal(confinedAgent({ distro: "ubuntu", policy, denyMasks: masks }), denied, "the same masks reuse the resident");
  const dir = denied.argvPrefix.indexOf("/home/u/.ssh");
  assert.ok(dir > 0 && denied.argvPrefix[dir - 1] === "--tmpfs" && denied.argvPrefix[dir + 1] === "--remount-ro", "the resident's profile shadows the denied directory read-only");
  assert.equal(plain.argvPrefix.includes("/home/u/.ssh"), false, "the plain resident does not");
  resetConfinedAgents();
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node test/sandbox.test.mjs; node test/session-runtime.test.mjs; node test/agent.test.mjs`
Expected: 三条新 check FAIL（profile 里找不到名单路径）

- [ ] **Step 3: 实现**

- `src/bwrap.ts`：导出 `BwrapDenyMasks`；`BwrapProfileOptions` 加 `denyMasks?`，JSDoc 写明
  “由 `lib/deny-reads.js` 解析成已存在的物理路径”。在 `maskWindowsDrive` 那段之后、`return args`
  之前追加：每个目录 `--tmpfs D`、`--remount-ro D`；每个文件 `--ro-bind`、`/dev/null`、`F`。
  不引入任何 import。
- `src/sandbox-core.ts`：`confine` 的 options 类型（两处）加 `denyMasks?: BwrapDenyMasks | undefined`
  （`import type { BwrapDenyMasks } from "./bwrap.js"`），原样传给 `bwrapArgvPrefix`。
- `src/agent-confined.ts`：`ConfinedAgentRequest` 加 `denyMasks?`；`confinedAgent` 的解构默认值
  `denyMasks = { dirs: [], files: [] }`；key 末尾追加
  `\0${JSON.stringify([denyMasks.dirs ?? [], denyMasks.files ?? []])}`；argvPrefix 带上 `denyMasks`。
- `src/session-runtime.ts`：`SessionRuntimeRequest` 加 `denyMasks?`；`SessionRuntimes.key` 的
  `Pick` 列表加 `"denyMasks"`，返回数组末尾追加同样形式的 `JSON.stringify`；`acquire` 里把它
  传给 `bwrapArgvPrefix`。

- [ ] **Step 4: 构建，跑测试，确认通过**

Run: `pnpm run build && node test/sandbox.test.mjs && node test/session-runtime.test.mjs && node test/agent.test.mjs`
Expected: 全部 PASS

- [ ] **Step 5: 提交前门禁**

Run: `pnpm test`
Expected: 通过

- [ ] **Step 6: 提交**

```bash
git add src/bwrap.ts src/sandbox-core.ts src/agent-confined.ts src/session-runtime.ts test/sandbox.test.mjs test/session-runtime.test.mjs test/agent.test.mjs lib/
git commit -m "Carry deny masks through the confinement profile and runtime keys" -m "bwrapProfileArgs is the one builder every confinement site shares, so the masks land there: a directory under an empty read-only tmpfs, a file under /dev/null, after every writable bind. The resident and runtime keys include the masks because the mount table is fixed for a process's lifetime." -m "Checks: pnpm test"
```

---

### Task 3: 命令面

**Files:**
- Modify: `src/wsl-shell.ts`：配置接口（`:100` 之后）、schema（`:280` 之后）、探测句柄
  （`:355` 声明、`:404` 初始化）、构造校验（`:388`）、`sessionRuntimeFor`（`:569-606`）、
  `socketMasksFor` 之后新增 `denyMasksFor`（`:957` 之后）、`execute`（`:979-995`）、
  `executeViaAgent`（`:1042-1050`）、`retryOneShot`（`:1148`）、`executeOneShot`（`:1179`、
  `:1213`）、`prepareConfinedArgv`（`:1241-1247`）
- Modify: `src/provider-common.ts`（`effectiveWritableRoots` 之后新增 `effectiveDenyMasks`）
- Test: `test/provider.test.mjs`

**Interfaces:**
- Consumes: Task 1 的 `lib/deny-reads.js`（`DenyMasks`、`EMPTY_DENY_MASKS`、`DenyReadError`、
  `DenyReadsProbeError`、`resolveDenyMasks`、`denyReadsConflict`、`validateDenyReadsConfig`）；
  Task 2 的 `denyMasks` 选项。
- Produces:

```ts
// WslShellExecutor.Config 新键：denyReads: z.array(z.string()).default([])
// WslShellExecutorConfig 新字段：denyReads?: string[]
// 可替换的探测句柄：denyReadsProbe: (argv: string[]) => Promise<string>
// WslShellExecutor 的新方法：
async denyMasksFor(
  distro: string,
  mode: SandboxMode | undefined,
  workspaceRoot: string | undefined,   // 任意坐标系；undefined 表示不做冲突检查
  writableRoots?: readonly string[],
  signal?: AbortSignal,
): Promise<DenyMasks>;
// sessionRuntimeFor / executeViaAgent / executeOneShot / prepareConfinedArgv 的最后一个
// 位置参数之后各加一个 denyMasks: DenyMasks = EMPTY_DENY_MASKS

// lib/provider-common.js —— 两个提供者共用的解析与错误转换
export async function effectiveDenyMasks(options: {
  entries: readonly string[] | undefined;
  sandbox: boolean;
  mode: string | undefined;
  distro: string;
  workspaceRoot: string | undefined;   // 任意坐标系；undefined 表示不做冲突检查
  writableRoots?: readonly string[];
  wslPath: string;
  run: (argv: string[]) => Promise<string>;
  signal?: AbortSignal | undefined;
}): Promise<DenyMasks>;
```

- [ ] **Step 1: 写失败的测试**

`test/provider.test.mjs`：从 `../lib/deny-reads.js` 引入 `resetDenyReadsCache`；`makeExecutor` 的
参数和 JSDoc 加 `denyReads?: string[]`，按 `socketIsolation` 的写法透传给
`WslShellExecutor.Config`。在「a failed socket probe refuses the command as sandbox-unavailable」
之后追加：

```js
check("denyReads resolves masks through the probe and stays off by default", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh", "~/.git-credentials"] });
  /** @type {string[][]} */
  const calls = [];
  executor.denyReadsProbe = async (argv) => {
    calls.push(argv);
    return "d /home/u/.ssh\nf /home/u/.git-credentials\n";
  };
  assert.deepEqual(await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE), { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] });
  assert.equal(calls.length, 1, "a configured list probes once");
  assert.deepEqual(await executor.denyMasksFor(DISTRO, "danger-full-access", WORKSPACE), { dirs: [], files: [] });
  assert.equal(calls.length, 1, "an unconfined command does not probe");
  const { executor: off } = makeExecutor();
  let offCalls = 0;
  off.denyReadsProbe = async () => { offCalls += 1; return ""; };
  assert.deepEqual(await off.denyMasksFor(DISTRO, "workspace-write", WORKSPACE), { dirs: [], files: [] });
  assert.equal(offCalls, 0, "the default list never probes");
});

check("a failed denyReads probe refuses the command as sandbox-unavailable", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh"], distro: "debian" });
  executor.denyReadsProbe = async () => {
    throw new Error("no answer");
  };
  await assert.rejects(
    () => executor.denyMasksFor("debian", "workspace-write", WORKSPACE),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_UNAVAILABLE",
  );
});

check("a denyReads entry that swallows the workspace or a grant is an invalid root", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~"] });
  executor.denyReadsProbe = async () => "d /home/andy\n";
  await assert.rejects(
    () => executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_INVALID_ROOT",
  );
  const { executor: granted } = makeExecutor({ denyReads: ["~/.ssh"] });
  granted.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  await assert.rejects(
    () => granted.denyMasksFor(DISTRO, "workspace-write", WORKSPACE, ["/home/andy/.ssh/work"]),
    (error) => /** @type {{code?: string}} */ (error).code === "SANDBOX_INVALID_ROOT",
  );
});

check("an invalid denyReads entry fails at construction", () => {
  assert.throws(() => makeExecutor({ denyReads: ["relative/path"] }), /denyReads: /);
  assert.throws(() => makeExecutor({ denyReads: ["C:\\Users"] }), /denyReads: /);
});
```

`makeExecutor` 里的 `ScriptedCore` 再多记一项：typedef 加
`@property {Array<{ dirs: string[], files: string[] } | undefined>} denyMasksCalls - the masks each call carried.`，
`confine` 里加
`this.denyMasksCalls.push(options?.denyMasks === undefined ? undefined : { dirs: [...options.denyMasks.dirs], files: [...options.denyMasks.files] });`。
照「confined commands carry the row and policy writable roots into the profile」的写法追加：

```js
check("confined commands carry the row's denyReads masks into the profile", async () => {
  resetDenyReadsCache();
  const { executor } = makeExecutor({ denyReads: ["~/.ssh"] });
  executor.resolvedDistro = DISTRO;
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  await executor.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  const masks = /** @type {{ denyMasksCalls: Array<{ dirs: string[], files: string[] } | undefined> }} */ (/** @type {unknown} */ (executor.sandbox)).denyMasksCalls;
  assert.deepEqual(masks.at(-1), { dirs: ["/home/andy/.ssh"], files: [] });
  const { executor: off } = makeExecutor();
  off.resolvedDistro = DISTRO;
  let probes = 0;
  off.denyReadsProbe = async () => { probes += 1; return ""; };
  await off.execute(spec({ command: "echo hi", workdir: WORKSPACE, timeoutMs: 5000, sandboxPolicy: { mode: "workspace-write", workspaceRoot: WORKSPACE } }));
  const offMasks = /** @type {{ denyMasksCalls: Array<{ dirs: string[], files: string[] } | undefined> }} */ (/** @type {unknown} */ (off.sandbox)).denyMasksCalls;
  assert.deepEqual(offMasks.at(-1), { dirs: [], files: [] }, "the default list carries the empty masks");
  assert.equal(probes, 0);
});
```

- [ ] **Step 2: 跑测试，确认失败**

Run: `node test/provider.test.mjs`
Expected: 五条新 check FAIL（`denyReadsProbe` 赋值无效、`denyMasksFor` 不存在、非法条目不报错、`confine` 收不到遮蔽）

- [ ] **Step 3: 实现**

- 配置接口加 `denyReads?: string[]`；schema 加 `denyReads: z.array(z.string()).default([])`，
  JSDoc 说明“对受限命令隐藏的发行版路径；三行写同一份名单”。
- 构造函数：`validateDenyReadsConfig(config.denyReads)`（紧随 `validateWritableRootsConfig`）；
  `this.denyReadsProbe = (argv) => runCapture(argv)`。
- `src/provider-common.ts` 新增 `effectiveDenyMasks`，两个提供者共用，写法仿
  `effectiveWritableRoots`：`!sandbox`、`mode` 为 `undefined` 或 `danger-full-access`、名单为空，
  三种情况都直接返回 `EMPTY_DENY_MASKS`。否则调 `resolveDenyMasks`；拿
  `denyReadsConflict(masks, [...(workspaceRoot === undefined ? [] : [toLinuxPath(workspaceRoot)]), ...(writableRoots ?? [])])`
  检查冲突，有冲突就抛
  `new SandboxInvalidRootError(冲突的根, "lies inside a denyReads path; the session would be blind to it — remove the entry or the grant")`。
  `DenyReadError` 转成 `SandboxInvalidRootError(error.entry, error.reason)`，
  `DenyReadsProbeError` 转成 `SandboxUnavailableError(mode, error.message)`（此时 `mode` 必为受限
  模式，收窄写成带注释的 `as ConfinedSandboxMode`）。`SandboxUnavailableError` 从
  `@deepseek-ai/dsh-sandbox` 引入，`SandboxInvalidRootError` 该文件已有。
- `WslShellExecutor.denyMasksFor` 只有几行的委托：把本行的配置和探测句柄交给
  `effectiveDenyMasks`，不要在这里重复判定逻辑。
- `execute`：在 `socketMasks` 之后解析
  `const denyMasks = await this.denyMasksFor(distro, resolved.sandboxPolicy?.mode, resolved.sandboxPolicy?.workspaceRoot, writableRoots, resolved.signal);`，
  然后沿 `maskInterop` 的同一条路传下去：`executeViaAgent`、`executeOneShot`、
  `retryOneShot`、`prepareConfinedArgv`、两处 `sandbox.confine` 的 options、
  `SessionRuntimes.key` 与 `acquire`。JSDoc 的 `@param` 同步补上。

- [ ] **Step 4: 构建，跑测试，确认通过**

Run: `pnpm run build && node test/provider.test.mjs && node test/shell.test.mjs`
Expected: 全部 PASS

- [ ] **Step 5: 提交前门禁**

Run: `pnpm test`
Expected: 通过

- [ ] **Step 6: 提交**

```bash
git add src/provider-common.ts src/wsl-shell.ts test/provider.test.mjs lib/
git commit -m "Hide denyReads paths from confined commands" -m "The command plane now resolves the row's denyReads list into bwrap masks and threads them through the session runtime, the per-command profile and the one-shot fallback. The resolution and its error mapping live in provider-common's effectiveDenyMasks so the filesystem row shares them. An empty list costs nothing; a list that cannot be resolved refuses the command instead of running it unmasked; a list that swallows the workspace or a grant is a configuration error." -m "Checks: pnpm test"
```

---

### Task 4: 文件工具面

**Files:**
- Modify: `src/fs-decisions.ts:48-55`（`outsideDistroRefusal` 之后新增 `readDeniedRefusal`）
- Modify: `src/wsl-filesystem.ts`：配置接口（`:60` 之后）、schema（`:165` 之后）、构造校验
  （`:266`）、探测句柄（`:236` 声明、`:281` 初始化）、`socketMasksFor` 之后新增
  `denyMasksFor`（`:446` 之后）、`sessionRuntimeFor`（`:460-489`）、`mutationAgent`
  （`:566-586`）、读守卫与八个读取入口（`:765-870`、`:933-950`）
- Test: `test/fs-decisions.test.mjs`、`test/provider.test.mjs`

**Interfaces:**
- Consumes: Task 1、Task 2 的同名接口；Task 3 的 `effectiveDenyMasks`（`lib/provider-common.js`）。
- Produces:

```ts
// lib/fs-decisions.js
export function readDeniedRefusal(displayPath: string): Refusal; // code "FS_READ_DENIED"

// WslFileSystem.Config 新键：denyReads: z.array(z.string()).default([])
// WslFileSystemConfig 新字段：denyReads?: string[]
// 可替换的探测句柄：denyReadsProbe: (argv: string[]) => Promise<string>
// WslFileSystem 的新方法（签名与命令面相同）：
async denyMasksFor(distro: string, mode: string | undefined, workspaceRoot: string | undefined, writableRoots?: readonly string[], signal?: AbortSignal): Promise<DenyMasks>;
// sessionRuntimeFor(policy, distro, writableRoots, socketMasks, maskInterop, denyMasks)
```

`FS_READ_DENIED` 的文案逐字如下（`displayPath` 之外的每一个字符都固定）：

```text
cannot read "<displayPath>": the path is hidden from this session by denyReads (an operator setting). It is not a workspace fence, so a wider permission mode is not the remedy; ask the user to run the step themselves or to change denyReads.
```

- [ ] **Step 1: 写失败的测试**

`test/fs-decisions.test.mjs`：import 里加 `readDeniedRefusal`，追加：

```js
check("readDeniedRefusal is its own code, not the workspace fence's", () => {
  const refusal = readDeniedRefusal("/home/u/.ssh/id");
  assert.equal(refusal.code, "FS_READ_DENIED");
  assert.equal(
    refusal.message,
    'cannot read "/home/u/.ssh/id": the path is hidden from this session by denyReads (an operator setting). It is not a workspace fence, so a wider permission mode is not the remedy; ask the user to run the step themselves or to change denyReads.',
  );
});
```

`test/provider.test.mjs`：`makeFs` 的参数和 JSDoc 加 `denyReads?: string[]` 并透传；
`MockSubstrate` typedef 加一行
`@property {(target: { displayPath: string }) => Promise<string>} [readText] - scripted by the read checks.`。
追加三条 check：

```js
check("a read under a denyReads path is refused with FS_READ_DENIED, by physical path", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  substrate.readText = async () => "PRIVATE KEY";
  // `proj/alias` is a symlink the model created with a command: the target's identity is physical.
  substrate.resolve = async (linuxPath) => ({ displayPath: linuxPath, targetKey: FsTargetKey(`\\\\wsl.localhost\\${DISTRO}${linuxPath.replaceAll("/proj/alias/", "/.ssh/").replaceAll("/", "\\")}`) });
  const throughLink = await fs.resolve("/home/andy/proj/alias/id");
  await assert.rejects(() => fs.readText(throughLink), (error) => /** @type {{code?: string}} */ (error).code === "FS_READ_DENIED");
  const plain = await fs.resolve("/home/andy/proj/a.ts");
  assert.equal(await fs.readText(plain), "PRIVATE KEY", "a path outside the list still reads");
});

check("without denyReads a read adds no round trip, and danger-full-access reads a listed path", async () => {
  resetDenyReadsCache();
  const { fs, substrate } = makeFs();
  substrate.readText = async () => "plain";
  const target = await fs.resolve("/home/andy/proj/a.ts");
  assert.equal(await fs.readText(target), "plain");
  assert.equal(substrate.resolveCalls.length, 1, "the guard resolves nothing when the list is empty");
  const { fs: open, substrate: openSubstrate } = makeFs({ policy: { mode: "danger-full-access", workspaceRoot: WORKSPACE }, denyReads: ["~/.ssh"] });
  let probes = 0;
  open.denyReadsProbe = async () => { probes += 1; return "d /home/andy/.ssh\n"; };
  openSubstrate.readText = async () => "PRIVATE KEY";
  const key = await open.resolve("/home/andy/.ssh/id");
  assert.equal(await open.readText(key), "PRIVATE KEY", "an unfenced deployment reads a listed path");
  assert.equal(probes, 0);
});

check("denyReads keep the command and write runtimes one", async () => {
  resetDenyReadsCache();
  const { fs } = makeFs({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  const { executor } = makeExecutor({ sessionSandbox: true, denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  executor.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  /** @type {Array<{ argvPrefix: string[] }>} */
  const spawns = [];
  const registry = new SessionRuntimes({
    spawnAgent: (options) => {
      spawns.push(options);
      return /** @type {WslAgent} */ (/** @type {unknown} */ ({ close: async () => {} }));
    },
    stopScope: () => {},
  });
  fs.sessionRuntimes = registry;
  executor.sessionRuntimes = registry;
  const resolved = /** @type {Parameters<WslShellExecutor["sessionRuntimeFor"]>[1]} */ (/** @type {unknown} */ ({ workdir: WORKSPACE }));
  const policy = { mode: "workspace-write", workspaceRoot: WORKSPACE, sessionId: "session-deny-reads" };
  const shellMasks = await executor.denyMasksFor(DISTRO, "workspace-write", WORKSPACE);
  const fsMasks = await fs.denyMasksFor(DISTRO, "workspace-write", WORKSPACE);
  const shell = executor.sessionRuntimeFor(policy, resolved, DISTRO, [], [], false, shellMasks);
  const fsEntry = fs.sessionRuntimeFor(policy, DISTRO, [], [], false, fsMasks);
  assert.ok(shell);
  assert.equal(shell, fsEntry, "the command and write rows share the masked runtime");
  const prefix = spawns[0]?.argvPrefix ?? [];
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.ok(dir > 0, "the runtime shadows the listed directory");
  assert.deepEqual(prefix.slice(dir - 1, dir + 2), ["--tmpfs", "/home/andy/.ssh", "--remount-ro"]);
  await executor.disposeSessionRuntimes();
  await fs.disposeSessionRuntimes();
});
```

```js
check("the confined write resident carries the row's denyReads masks", async () => {
  resetDenyReadsCache();
  const { fs } = makeFs({ denyReads: ["~/.ssh"] });
  fs.denyReadsProbe = async () => "d /home/andy/.ssh\n";
  fs.sandbox = coreStub(true);
  const agent = await fs.mutationAgent({ mode: "workspace-write", workspaceRoot: WORKSPACE });
  const prefix = /** @type {{ argvPrefix: string[] }} */ (/** @type {unknown} */ (agent)).argvPrefix;
  const dir = prefix.indexOf("/home/andy/.ssh");
  assert.ok(dir > 0 && prefix[dir - 1] === "--tmpfs" && prefix[dir + 1] === "--remount-ro", "the write resident's profile shadows the listed directory read-only");
});
```

同时把 Task 3 的「an invalid denyReads entry fails at construction」补上文件系统这一半：
`assert.throws(() => makeFs({ denyReads: ["relative/path"] }), /denyReads: /);`。

- [ ] **Step 2: 跑测试，确认失败**

Run: `node test/fs-decisions.test.mjs; node test/provider.test.mjs`
Expected: 五条新 check FAIL

- [ ] **Step 3: 实现**

- `src/fs-decisions.ts`：新增 `readDeniedRefusal`，JSDoc 写明它有意不用 `FS_SANDBOX_DENIED`
  ——理由与 `outsideDistroRefusal` 的注释同源：工具层会把这个码变成“放宽权限”的提示。
- `src/wsl-filesystem.ts`：配置键、schema、构造校验、探测句柄；`denyMasksFor` 同样只是对
  `effectiveDenyMasks` 的委托（`mode` 类型是 `string | undefined`），不要重复判定逻辑。
- `mutationAgent`：在 `socketMasks` 之后解析
  `const denyMasks = await this.denyMasksFor(distro, confinedPolicy.mode, confinedPolicy.workspaceRoot, writableRoots);`，
  传给 `sessionRuntimeFor` 和 `confinedAgent`。
- 新增私有方法 `refuseDeniedRead(target: FsTarget, signal?: AbortSignal): Promise<void>`：
  取 `this.sandboxMode`（部署默认模式）调 `denyMasksFor`；遮蔽为空直接返回。否则
  `const fresh = await this.resolve(target.targetKey)` 取物理路径，`uncToPosix(fresh.targetKey)`
  得到 Linux 路径后用 `isDeniedReadPath` 判断；命中就
  `throw new FsError(refusal.message, refusal.code as FsErrorCode)`，与 `worldPath` 抛
  `FS_OUTSIDE_DISTRO` 的写法相同。
- 在 `stat`、`readText`、`streamText`、`readBytes`、`readByteRange`、`listDir` 的入口
  （各自的 `try` 之前）和 `watch` 的 `parsed` 检查之后调用它。`lstat(path, opts, signal)` 在算出
  `world` 之后、访问 substrate 之前，用
  `await this.refuseDeniedRead({ targetKey: FsTargetKey(posixToUnc(distro, world)), displayPath: linux }, signal)`
  做同样的检查（`posixToUnc` 来自 `./paths.js`，`FsTargetKey` 来自 `@deepseek-ai/dsh-fs`）。
- 读文件工具按部署默认模式判断：默认模式是 `danger-full-access` 或 `sandbox: false` 时不
  拒绝；单次放宽权限不改变它（读取调用不带策略）。

- [ ] **Step 4: 构建，跑测试，确认通过**

Run: `pnpm run build && node test/fs-decisions.test.mjs && node test/provider.test.mjs && node test/fs.boot.test.mjs && node test/fs-routing.test.mjs`
Expected: 全部 PASS

- [ ] **Step 5: 提交前门禁**

Run: `pnpm test`
Expected: 通过

- [ ] **Step 6: 提交**

```bash
git add src/fs-decisions.ts src/wsl-filesystem.ts test/fs-decisions.test.mjs test/provider.test.mjs lib/
git commit -m "Refuse file-tool reads under denyReads paths" -m "Hiding a path from commands alone is not a fence: the read tool could fetch a key and the model could paste it into a command. The filesystem provider now refuses reads, listings and watches whose physical path is under a denyReads entry, with its own code so the tool layer does not offer a wider permission mode as the remedy. The confined write resident carries the same masks and shares the command runtime." -m "Checks: pnpm test"
```

---

### Task 5: 搜索面

**Files:**
- Modify: `src/search-route.ts`（文件末尾追加三个导出和一个类型）
- Create: `src/search-deny.ts`
- Modify: `src/search-exec.ts:144-173`（选项）、`:237-254`（回退）、`:261-290`（`done`）
- Modify: `src/messages.ts`（`en` 在 `searchWorkdirMissing` 之后，`:106`；`zh` 在对应位置，`:314`）
- Modify: `src/subprocess.ts`：配置接口（`:129-150`）、schema（`:181-215`）、构造函数、
  搜索分支（`:544-572`）、`./wsl.js` 的 import 加 `runCapture`
- Create: `test/search-deny.test.mjs`
- Create: `test/search-wiring.test.mjs`（接线测试，后补——见文末「执行中的修正」）
- Modify: `test/search-route.test.mjs`、`test/search-exec.test.mjs`、`package.json`（两个测试
  列表加 `test/search-deny.test.mjs`，放在 `test/search-exec.test.mjs` 之后）

**Interfaces:**
- Consumes: Task 1 的 `lib/deny-reads.js`；`lib/fsio-agent.js` 的 `DistroFs`（`canonicalPath`）。
- Produces:

```ts
// lib/search-route.js —— 纯函数，无 peer
export type SearchDenyDecision =
  | { kind: "allow" }
  | { kind: "refuse", path: string }
  | { kind: "exclude", globs: string[] };
export function searchTargets(toolArgv: readonly string[]): string[]; // 程序名之后、第一个 `--` 之后的各段
export function searchDenyDecision(input: {
  targets: readonly string[];     // 搜索目标在 rg 眼里的写法（`["."]` 表示默认）
  physical: readonly string[];    // 与 targets 一一对应的物理路径
  cwd: string;
  masks: DenyMasks;
}): SearchDenyDecision;
export function withSearchGlobs(toolArgv: readonly string[], globs: readonly string[]): string[];

// lib/search-deny.js —— 无 peer
export type SearchDenyVerdict =
  | { argv: string[] }
  | { refuse: "denied", path: string }
  | { refuse: "unresolved", detail: string };
export async function searchDenyGuard(input: {
  argv: readonly string[];        // 发行版侧 argv：rg 及其参数，已含 `--`
  cwd: string;
  entries: readonly string[];
  wslPath: string;
  distro: string;
  run: (argv: string[]) => Promise<string>;
  resolvePath: (linuxPath: string) => Promise<string>;
  signal?: AbortSignal | undefined;
}): Promise<SearchDenyVerdict>;

// lib/search-exec.js
// searchExecutionHandle 的选项多一个 guard?: () => Promise<SearchDenyVerdict>；
// spawnFallback 改成 (argv: string[]) => SearchExecutionHandle，收到的是实际要跑的发行版侧 argv。

// lib/messages.js 新键：searchPathDenied({ path })、searchDenyUnresolved({ distro, detail })
```

`searchDenyDecision` 的规则（依据见 Global Constraints 的 ripgrep 事实）：

1. 某个目标按物理路径等于或位于名单路径之内 → `{ kind: "refuse", path: 该目标的写法 }`。
2. 否则，名单里位于某个目标物理路径之下的目录和文件各生成一条排除：先映射到该目标在 rg 眼里
   的写法（目标写法拼接上相对物理目标的后缀），再转成相对 `cwd` 的路径（不在 `cwd` 之下就去掉
   开头的 `/`）。目录是 `!/<相对路径>/**`，文件是 `!/<相对路径>`。目录在前、文件在后，各自
   排序并去重。
3. 有排除就 `{ kind: "exclude", globs }`，否则 `{ kind: "allow" }`。

- [ ] **Step 1: 写失败的测试**

`test/search-route.test.mjs`：import 里加 `searchDenyDecision`、`searchTargets`、
`withSearchGlobs`，追加：

```js
check("searchTargets lists the paths after `--`, and nothing when the tool named none", () => {
  assert.deepEqual(searchTargets(["--json", "--regexp=x"]), []);
  assert.deepEqual(searchTargets(["--json", "--regexp=x", "--", "."]), ["."]);
  assert.deepEqual(searchTargets(["--files", "--", "src", "/etc"]), ["src", "/etc"]);
});

check("searchDenyDecision refuses a target inside a denied path", () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] };
  assert.deepEqual(
    searchDenyDecision({ targets: [".ssh", "src"], physical: ["/home/u/.ssh", "/home/u/proj/src"], cwd: "/home/u", masks }),
    { kind: "refuse", path: ".ssh" },
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["/home/u/.git-credentials"], physical: ["/home/u/.git-credentials"], cwd: "/home/u/proj", masks }),
    { kind: "refuse", path: "/home/u/.git-credentials" },
  );
});

check("searchDenyDecision excludes denied paths inside the target, anchored at the top level", () => {
  const masks = { dirs: ["/home/u/.ssh"], files: ["/home/u/.git-credentials"] };
  assert.deepEqual(
    searchDenyDecision({ targets: ["."], physical: ["/home/u"], cwd: "/home/u", masks }),
    { kind: "exclude", globs: ["!/.ssh/**", "!/.git-credentials"] },
  );
});

check("searchDenyDecision anchors on the target's walked spelling, not its physical one", () => {
  // `link` is a symlink to /opt/data; rg walks it as link/.
  assert.deepEqual(
    searchDenyDecision({ targets: ["link"], physical: ["/opt/data"], cwd: "/home/u/proj", masks: { dirs: ["/opt/data/secrets"], files: [] } }),
    { kind: "exclude", globs: ["!/link/secrets/**"] },
  );
});

check("searchDenyDecision allows an untouched target, and uses the absolute glob outside cwd", () => {
  assert.deepEqual(
    searchDenyDecision({ targets: ["src"], physical: ["/home/u/proj/src"], cwd: "/home/u/proj", masks: { dirs: ["/home/u/.ssh"], files: [] } }),
    { kind: "allow" },
  );
  assert.deepEqual(
    searchDenyDecision({ targets: ["/opt/data"], physical: ["/opt/data"], cwd: "/home/u/proj", masks: { dirs: ["/opt/data/secrets"], files: [] } }),
    { kind: "exclude", globs: ["!/opt/data/secrets/**"] },
  );
});

check("withSearchGlobs inserts the excludes after the tool's own globs, before `--`", () => {
  assert.deepEqual(
    withSearchGlobs(["--json", "--glob=*.ts", "--regexp=x", "--", "."], ["!/.ssh/**"]),
    ["--json", "--glob=*.ts", "--regexp=x", "--glob=!.ssh/**", "--", "."],
  );
  assert.deepEqual(withSearchGlobs(["--files"], ["!/creds"]), ["--files", "--glob=!/creds"]);
});
```

新建 `test/search-deny.test.mjs`（骨架照抄 `test/socket-isolation.test.mjs:1-45`）：

```js
import { resetDenyReadsCache } from "../lib/deny-reads.js";
import { searchDenyGuard } from "../lib/search-deny.js";

const CWD = "/home/u/proj";
const ARGV = ["rg", "--json", "--regexp=hole", "--", "."];
const FACTS = "d /home/u/proj/secrets\n";
const INPUT = { argv: ARGV, cwd: CWD, entries: ["~/proj/secrets"], wslPath: "wsl.exe", distro: "ubuntu", run: async () => FACTS, resolvePath: async (linuxPath) => linuxPath };

await check("an empty denyReads leaves the argv alone and probes nothing", async () => {
  resetDenyReadsCache();
  let called = 0;
  const verdict = await searchDenyGuard({ ...INPUT, entries: [], run: async () => { called += 1; return ""; } });
  assert.deepEqual(verdict, { argv: ARGV });
  assert.equal(called, 0);
});

await check("the guard excludes a denied directory inside the workspace", async () => {
  resetDenyReadsCache();
  assert.deepEqual(await searchDenyGuard(INPUT), { argv: ["rg", "--json", "--regexp=hole", "--glob=!/secrets/**", "--", "."] });
});

await check("the guard refuses a target that resolves into a denied path", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, argv: ["rg", "--files", "--", "alias", "src"], resolvePath: async (linuxPath) => (linuxPath.endsWith("/alias") ? "/home/u/proj/secrets" : linuxPath) });
  assert.deepEqual(verdict, { refuse: "denied", path: "alias" });
});

await check("a target whose physical path cannot be resolved refuses the search", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, resolvePath: async () => { throw new Error("agent out"); } });
  assert.ok("refuse" in verdict, "the search is refused, not run unchecked");
  assert.equal(verdict.refuse, "unresolved");
});

await check("a failing denyReads probe refuses the search instead of skipping the check", async () => {
  resetDenyReadsCache();
  const verdict = await searchDenyGuard({ ...INPUT, run: async () => { throw new Error("boom"); } });
  assert.ok("refuse" in verdict, "the search is refused, not run unchecked");
  assert.equal(verdict.refuse, "unresolved");
});
```

`test/search-exec.test.mjs` 追加两条：

```js
check("a refused guard settles with rg's error exit and the deny message", async () => {
  const agent = fakeAgent([]);
  const handle = searchExecutionHandle(/** @type {Parameters<typeof searchExecutionHandle>[0]} */ (/** @type {AgentSearchOptions} */ ({
    agent, cwd: CWD, argv: ARGV, distro: DISTRO,
    guard: async () => ({ refuse: "denied", path: ".ssh" }),
    spawnFallback: () => { throw new Error("a refused search must not fall back"); },
  })));
  assert.deepEqual(await handle.done, { exitCode: 2, signal: null });
  assert.match(stderrOf(handle), /hidden from this session by denyReads/);
  assert.equal(agent.calls.length, 0, "nothing ran");
});

check("an excluding guard runs the guarded argv, and the one-shot fallback gets the same one", async () => {
  const guarded = ["rg", "--json", "--regexp=hole", "--glob=!.ssh/**", "--", "."];
  const agent = fakeAgent([new AgentUnavailableError("out")]);
  /** @type {string[][]} */
  const fallbacks = [];
  const handle = searchExecutionHandle(/** @type {Parameters<typeof searchExecutionHandle>[0]} */ (/** @type {AgentSearchOptions} */ ({
    agent, cwd: CWD, argv: ARGV, distro: DISTRO,
    guard: async () => ({ argv: guarded }),
    spawnFallback: (argv) => { fallbacks.push(argv); return { done: Promise.resolve({ exitCode: 1, signal: null }), collected: {} }; },
  })));
  await handle.done;
  assert.deepEqual(agent.calls[0]?.argv, guarded);
  assert.deepEqual(fallbacks, [guarded]);
});
```

把 `test/search-deny.test.mjs` 加进 `package.json` 的两个测试列表。

- [ ] **Step 2: 跑测试，确认失败**

Run: `node test/search-route.test.mjs; node test/search-deny.test.mjs; node test/search-exec.test.mjs`
Expected: FAIL（`search-deny.js` 不存在；`searchDenyDecision` 等不是函数；`guard` 被忽略）

- [ ] **Step 3: 实现纯函数 `src/search-route.ts`**

- `searchTargets`：找第一个 `--`，返回其后的各段；没有 `--` 返回 `[]`。
- `searchDenyDecision`：按上面的三条规则实现。目标的词法绝对路径用
  `normalizeLinuxPath(isPosixAbsolute(t) ? t : \`${cwd}/${t}\`)`。
- `withSearchGlobs`：把每条 glob 写成 `--glob=<g>`，插在第一个 `--` 之前；没有 `--` 就追加在
  末尾。

- [ ] **Step 4: 实现 `src/search-deny.ts` 的 `searchDenyGuard`**

模块头注释含 `@module dsh-plugin-wsl-env/search-deny` 和“编辑本文件后跑 `pnpm run build`”。

- `entries` 为空 → `{ argv: [...argv] }`，不探测。
- 否则 `resolveDenyMasks` 取遮蔽；遮蔽为空 → 原样。`searchTargets(argv.slice(1))` 为空时
  目标取 `["."]`。
- 每个目标算出词法绝对路径，逐个 `await resolvePath(...)`，再 `normalizeLinuxPath`。任何一个
  抛错 → `{ refuse: "unresolved", detail: error.message }`。
- `searchDenyDecision` 给 `refuse` → `{ refuse: "denied", path }`；给 `exclude` →
  `{ argv: [argv[0] ?? "rg", ...withSearchGlobs(argv.slice(1), globs)] }`；给 `allow` → 原样。
- `resolveDenyMasks` 抛出的任何错误同样转成 `{ refuse: "unresolved", detail: error.message }`。

- [ ] **Step 5: 实现 `src/search-exec.ts`、`src/messages.ts`、`src/subprocess.ts`**

- `search-exec.ts`：`done` 开头，有 `guard` 就先 `await guard()`。`refuse` 为 `"denied"` 时
  `settleFailure(SEARCH_ERROR_EXIT, t("searchPathDenied", { path }))`；为 `"unresolved"` 时
  `settleFailure(SEARCH_ERROR_EXIT, t("searchDenyUnresolved", { distro, detail }))`。否则用
  verdict 的 argv 执行，并把它交给 `spawnFallback(execArgv)`。
- `messages.ts` 的 `en`（`zh` 是 `typeof en`，必须同步）：

```text
searchPathDenied({ path }): The search target "${path}" is hidden from this session by denyReads (an operator setting). It is not a workspace fence, so a wider permission mode is not the remedy; ask the user to run the step themselves or to change denyReads.
searchDenyUnresolved({ distro, detail }): The search was refused: the session's denyReads could not be checked inside distro "${distro}" (${detail}). A configured denyReads that cannot be checked must not fall back to an unchecked search; fix the distro access or clear denyReads.
searchPathDenied（中文）: 搜索目标 "${path}" 已被 denyReads 对本会话隐藏（操作者的设置）。这不是工作区围栏，放宽权限模式解决不了；请让用户自己执行这一步，或修改 denyReads。
searchDenyUnresolved（中文）: 搜索被拒绝：无法在发行版 "${distro}" 内核对本次会话的 denyReads（${detail}）。配置了 denyReads 却核对不了，就不能退回到不带检查的搜索；请修复发行版访问，或清空 denyReads。
```

- `subprocess.ts`：补四个 import（`./deny-reads.js` 的 `validateDenyReadsConfig`、
  `./search-deny.js` 的 `searchDenyGuard`、`./fsio-agent.js` 的 `DistroFs`、`./wsl.js` 的
  `runCapture`）；`WslSubprocessConfig` 加 `denyReads: string[]`；schema 加
  `denyReads: z.array(z.string()).default([])`；构造函数里
  `validateDenyReadsConfig(this.config.denyReads)`；加一个可替换的
  `denyReadsProbe = (argv: string[]) => runCapture(argv)`。搜索分支里：
  - `spawnFallback` 改成 `(rgArgv) => super.spawn({ ...spec, argv: [this.config.wslPath, "-d", rewrite.distro, "--cd", rewrite.linuxCwd, "--exec", ...rgArgv], …其余不变 })`。
  - 名单非空时挂 `guard`：`searchDenyGuard({ argv: rewrite.rgArgv, cwd: rewrite.linuxCwd, entries: this.config.denyReads, wslPath: this.config.wslPath, distro: rewrite.distro, run: this.denyReadsProbe, resolvePath: (linuxPath) => fs.canonicalPath(linuxPath), signal: spec.signal })`，
    其中 `fs` 是 `new DistroFs({ agent: sharedAgent(rewrite.distro, this.config.wslPath), distro: rewrite.distro })`。
    名单为空时不传 `guard`。

- [ ] **Step 6: 构建，跑测试，确认通过**

Run: `pnpm run build && node test/search-route.test.mjs && node test/search-deny.test.mjs && node test/search-exec.test.mjs && node test/messages.test.mjs && node test/composition.test.mjs`
Expected: 全部 PASS。`composition.test.mjs` 会加载随包的 `cordis.patch.yml` 并构造
`subprocess-wsl` 行，所以这一行的 schema 默认值（`denyReads: []`）由它覆盖。

- [ ] **Step 7: 提交前门禁**

Run: `pnpm test`
Expected: 通过

- [ ] **Step 8: 提交**

```bash
git add src/search-route.ts src/search-deny.ts src/search-exec.ts src/messages.ts src/subprocess.ts test/search-route.test.mjs test/search-deny.test.mjs test/search-exec.test.mjs package.json lib/
git commit -m "Guard the distro search with denyReads" -m "The search tool runs rg through the unconfined reader, so without a guard it is a second way to read a listed path. The guard resolves explicit targets to their physical path (rg follows a symlink given on the command line), refuses a target inside a listed path, and otherwise appends anchored excludes after the tool's own globs, where rg lets the later rule win. A guard that cannot resolve refuses the search; the one-shot fallback runs the same guarded argv. An empty list leaves the search untouched." -m "Checks: pnpm test"
```

---

### Task 6: 真机探针

**Files:**
- Modify: `test/probe/sandbox.sh`：`build_profile`（`:52-64`）；第 6 段之后、第 7 段之前插入
  第 6b、6c 段；文件头的说明注释（`:18-27`）

**Interfaces:**
- Consumes: Task 2 的 `denyMasks` 选项；Task 1 的 `lib/deny-reads.js`。
- Produces: 无（探针不改代码）。

- [ ] **Step 1: 让 `build_profile` 认得遮蔽**

在 `build_profile` 的 node 片段里加两行，并把 `denyMasks` 传进 `bwrapProfileArgs` 的选项：

```js
const denyMasks = {
  dirs: (process.env.DSH_DENY_DIRS ?? "").split("\n").filter(Boolean),
  files: (process.env.DSH_DENY_FILES ?? "").split("\n").filter(Boolean),
};
```

- [ ] **Step 2: 加探针腿**

在「the strict profile's workspace write reached the disk」那一行之后、第 7 段的注释之前
插入（文案可调，断言与变量名不要改）：

```bash
# 6b. The denyReads masks (`denyReads` on wsl-shell/wsl-fs): a listed directory
#     is an empty read-only tmpfs, a listed file cannot be read, and the mask
#     wins over a writable grant that contains it.
DENY_DIR="$HOME/.dsh-sandbox-probe-deny"
DENY_FILE="$HOME/.dsh-sandbox-probe-deny.txt"
mkdir -p "$DENY_DIR"; echo "secret" > "$DENY_DIR/key"; echo "token" > "$DENY_FILE"
mapfile -t DENIED < <(DSH_DENY_DIRS="$DENY_DIR" DSH_DENY_FILES="$DENY_FILE" build_profile workspace-write "$WS")
mapfile -t DENIED_GRANT < <(DSH_DENY_DIRS="$DENY_DIR" DSH_DENY_FILES="$DENY_FILE" build_profile workspace-write "$WS" nomask "$HOME")
expect_status "a denied directory is empty" zero DENIED sh -c "test -z \"\$(ls -A '$DENY_DIR')\""
expect_denied "a denied directory is read-only" DENIED sh -c "echo x > '$DENY_DIR/new'"
expect_status "a denied file cannot be read" nonzero DENIED cat "$DENY_FILE"
expect_status "a denied path stays hidden under a writable grant that contains it" zero DENIED_GRANT sh -c "echo ok > '$HOME/.dsh-sandbox-probe-grant.txt' && test -z \"\$(ls -A '$DENY_DIR')\""

# 6c. The shipped resolver against this distro: a directory, a file and a
#     missing entry come back as d / f / skipped through the real readlink.
RESOLVED="$(DSH_WSL_ENV_BWRAP_REPO="$REPO" DENY_DIR="$DENY_DIR" DENY_FILE="$DENY_FILE" node --input-type=module -e '
import { pathToFileURL } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
const { denyReadsProbeScript, resolveDenyMasks } = await import(pathToFileURL(`${process.env.DSH_WSL_ENV_BWRAP_REPO}/lib/deny-reads.js`).href);
const run = promisify(execFile);
// No wsl.exe on this path: the probe runs the same `sh -c` body locally.
const resolved = await resolveDenyMasks({
  entries: [process.env.DENY_DIR, process.env.DENY_FILE, `${process.env.DENY_DIR}/absent`],
  wslPath: "wsl.exe", distro: "",
  run: async (argv) => (await run("sh", ["-c", argv[4], argv[5], ...argv.slice(6)])).stdout,
});
// An empty HOME sends every `~` entry to `h`, the skipped-with-no-home verdict.
const noHome = execFileSync("sh", ["-c", denyReadsProbeScript(), "wsl-deny-reads", "~", "~/x"], { encoding: "utf8", env: { ...process.env, HOME: "" } });
console.log(`${resolved.masks.dirs.length} ${resolved.masks.files.length} ${resolved.skipped.length} ${noHome.trim().split("\n").join(",")}`);
' 2>/dev/null)"
[ "$RESOLVED" = "1 1 1 h 0,h 1" ] && report PASS "the shipped resolver reports a directory, a file and a missing entry" || report FAIL "the shipped resolver reports a directory, a file and a missing entry" "got '$RESOLVED'"
rm -rf "$DENY_DIR" "$DENY_FILE" "$HOME/.dsh-sandbox-probe-grant.txt"

# 6d. The shipped search guard against the real rg (needs rg in this distro;
#     otherwise the leg is skipped, not failed). A listed directory inside the
#     workspace stays out of the results for a plain relative target, for
#     "./src", for the default target and for an absolute target inside the
#     workspace — with a metacharacter in its name — while the tool's own
#     include glob comes first; a target spelled ".." is refused before rg
#     starts. The second set runs from a working directory reached through a
#     symlink (R13): a relative target still gets its exclude, an absolute
#     target is refused.
SEARCH_DIR="$SCRATCH/dsh-sandbox-probe-search"
mkdir -p "$SEARCH_DIR/ws/src/secrets" "$SEARCH_DIR/ws/d[1]/s{1}"
echo "listed" > "$SEARCH_DIR/ws/src/secrets/key.ts"; echo "kept" > "$SEARCH_DIR/ws/src/a.ts"; echo "m" > "$SEARCH_DIR/ws/d[1]/s{1}/m.ts"
ln -s "$SEARCH_DIR/ws" "$SEARCH_DIR/lp"
if command -v rg >/dev/null 2>&1; then
  SEARCHED="$(DSH_WSL_ENV_BWRAP_REPO="$REPO" SEARCH_DIR="$SEARCH_DIR" node --input-type=module -e '
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { searchDenyGuard } = await import(pathToFileURL(`${process.env.DSH_WSL_ENV_BWRAP_REPO}/lib/search-deny.js`).href);
const base = realpathSync(process.env.SEARCH_DIR);
const search = async (cwd, facts, entries, ...paths) => {
  const argv = ["rg", "--files", "--hidden", "--glob=*.ts", "--", ...(paths.length === 0 ? ["."] : paths)];
  const verdict = await searchDenyGuard({ argv, cwd, entries, wslPath: "wsl.exe", distro: "", run: async () => facts, resolvePath: async (linuxPath) => realpathSync(linuxPath) });
  if ("refuse" in verdict) return `refused:${verdict.refuse}`;
  return spawnSync("rg", verdict.argv.slice(1), { cwd, encoding: "utf8" }).stdout.trim().split("\n").sort().join(" ");
};
const ws = base + "/ws";
const plain = `d ${ws}/src/secrets\nd ${ws}/d[1]/s{1}\n`;
const listed = ["~/src/secrets", "~/d[1]/s{1}"];
const throughLink = `d ${ws}/src/secrets\n`;
console.log(JSON.stringify([
  await search(ws, plain, listed, "src"), await search(ws, plain, listed, "./src"), await search(ws, plain, listed), await search(ws, plain, listed, ws + "/src"), await search(ws, plain, listed, ".."),
  await search(base + "/lp", throughLink, ["~/src/secrets"], "src"), await search(base + "/lp", throughLink, ["~/src/secrets"], base + "/lp/src"), await search(base + "/lp", throughLink, ["~/src/secrets"], base + "/lp"),
]));
' 2>/dev/null)"
  SEARCH_EXPECT="[\"src/a.ts\",\"./src/a.ts\",\"./src/a.ts\",\"$(realpath "$SEARCH_DIR")/ws/src/a.ts\",\"refused:spelling\",\"src/a.ts\",\"refused:spelling\",\"refused:spelling\"]"
  [ "$SEARCHED" = "$SEARCH_EXPECT" ] && report PASS "the shipped search guard keeps listed paths out of a real rg run" || report FAIL "the shipped search guard keeps listed paths out of a real rg run" "got '$SEARCHED'"
else
  report INFO "search guard legs skipped" "no rg in this distro"
fi
rm -rf "$SEARCH_DIR"
```

把文件头的说明注释补一句 denyReads 腿的覆盖范围。

- [ ] **Step 3: 在发行版内跑探针**

Run: `pnpm run build && pnpm run probe:sandbox`
Expected: `RESULT: all N expectations held`，输出里含 5 条新的 PASS 行（`a denied directory is empty`、
`a denied directory is read-only`、`a denied file cannot be read`、
`a denied path stays hidden under a writable grant that contains it`、
`the shipped resolver reports a directory, a file and a missing entry`），
且没有任何 FAIL。记下 Ubuntu（host）的 N。

- [ ] **Step 4: 提交**

```bash
git add test/probe/sandbox.sh
git commit -m "Measure the denyReads masks in the sandbox probe" -m "The sandbox probe derives its profiles from the shipped builder, so the denyReads masks are asserted where the other profile claims are: an empty read-only directory, an unreadable file, the mask winning over a writable grant, and the resolver's verdicts through the real readlink." -m "Checks: pnpm run probe:sandbox on Ubuntu (host), all expectations held"
```

---

### Task 7: 用户文档

**Files:**
- Modify: `docs/CONFIGURATION.zh.md`（`:68` 之后、`:86` 之后、`:175` 之后、`:395` 之前）、
  `docs/CONFIGURATION.md`（对应位置）
- Modify: `docs/ARCHITECTURE.zh.md`（`:242-246` 模式表、`:258-266` 沙箱节、`:350-400` 错误码
  表及其表前说明）、`docs/ARCHITECTURE.md`
- Modify: `docs/LIMITATIONS.zh.md`（`:165` 那条「挂载 profile 不管辖进程权限」bullet 之后）、
  `docs/LIMITATIONS.md`（`:191` 那条之后）
- Modify: `SECURITY.zh.md`（`:74` 起的「沙箱隔离按设计为 `partial`」一节）、`SECURITY.md`
- Modify: `docs/DIAGNOSTICS.zh.md`、`docs/DIAGNOSTICS.md`（错误码地图——后补，见文末
  「执行中的修正」R15）
- Modify: `docs/README.zh.md`（`:111`）、`README.md`（Sandbox 一节）

**Interfaces:**
- Consumes: Task 1–6 的全部行为。
- Produces: 无。

- [ ] **Step 1: 写 `docs/CONFIGURATION.zh.md`**

- `wsl-shell` 表在 `socketIsolation` 行之后加一行，`wsl-fs` 表同样加一行：

  `| \`denyReads\` | \`[]\` | 对受限会话隐藏的发行版路径（\`~\` 可用）。命令看到的是空的只读目录或读不出内容的文件；读文件、列目录、搜索工具对名单内的路径报 \`FS_READ_DENIED\`。\`wsl-shell\`、\`wsl-fs\`、\`subprocess-wsl\` 三行写同一份名单。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |`

- 「选择器与终端行」表里 `subprocess-wsl` 的 `forwardEnv` 行之后加：
  `| | \`denyReads\` | \`[]\` | 搜索工具用的名单；与 \`wsl-shell\`、\`wsl-fs\` 写同一份。见 [Hidden paths (denyReads)](#hidden-paths-denyreads)。 |`
- 在 `## 沙箱与预检` 之前新增一节 `## Hidden paths (denyReads)`，覆盖：
  - 三个作用面各做什么；空名单零开销；只在受限模式生效。
  - 推荐名单和覆盖示例。示例的第一条字面量必须是
    `denyReads: ['~/.ssh', '~/.aws']`（`cordis.patch.yml` 的注释用同一条字面量——这是人工
    约定；`lint:docs` 的 R1 只匹配单词值，不覆盖数组字面量，见文末「执行中的修正」R17）。
    覆盖形状照「工具链缓存与额外可写目录」一节：`wsl-shell`、`wsl-fs`
    嵌套在 `preset-wsl` 里，要覆盖整行；`subprocess-wsl` 是顶层行。
  - 条目规则：`~`、`~/…` 或绝对 Linux 路径；UNC、盘符、相对路径在行启动时报错。
  - 条目不存在时跳过并记进应用日志，60 秒后的下一次解析会重新探测；已在运行的常驻保留它
    启动时的挂载表，直到它闲置退出或会话结束。
  - 两种配置冲突报 `SANDBOX_INVALID_ROOT`：名单吞掉工作区；`writableRoots` 的条目落在名单
    路径之内。名单路径落在工作区或可写根之内是允许的，遮蔽优先。
  - 探测失败时报 `SANDBOX_UNAVAILABLE`，命令不运行。
  - 推荐名单不含 `~/.npmrc` 的原因。
  - 名单要写在三行上（`wsl-shell`、`wsl-fs`、`subprocess-wsl`），彼此没有联动：只配一行时，
    另外两个面不设防（例如只配 `wsl-shell`，读文件与搜索工具仍能读到名单内的路径）。
  - 文件工具的变更入口也拒绝名单内的目标；单次 `danger-full-access` 策略会解除变更守卫，
    而读取守卫不受它影响。
  - 搜索守卫的代价：名单开启后，搜索目标必须是工作目录内的普通路径，否则搜索被拒绝；它不看
    权限模式；要搜别处就用命令——这句话只在受限模式下成立（命令的 profile 里才有遮蔽）。
  - 边界指向 LIMITATIONS 与 SECURITY。
- 不给 `fs-routing` 表加键，并在新一节里说明根平面不受影响。

- [ ] **Step 2: 写 `docs/CONFIGURATION.md`**

逐节对齐中文侧。`## ` 标题数必须与中文侧相同；三处配置键行的首列必须与中文侧一致。

- [ ] **Step 3: 写 `docs/ARCHITECTURE.zh.md`，再对齐 `docs/ARCHITECTURE.md`**

- 沙箱节里 argv 示例的方括号部分追加 `[--tmpfs D --remount-ro D ...] [--ro-bind /dev/null F ...]`。
- socket 隔离段之后加一段「**读取遮蔽。**」：三个作用面、按物理路径比对、`FS_READ_DENIED`
  不触发工具层的放宽提示、搜索的排除参数位置与理由。
- 模式表的 `read-only` 行改成“读整个发行版（`denyReads` 名单除外）”。
- 错误码表加一行：

  `| \`FS_READ_DENIED\` | \`WslFileSystem\` 的读入口（\`stat\`、\`lstat\`、\`readText\`、\`streamText\`、\`readBytes\`、\`readByteRange\`、\`listDir\`、\`watch\`）与变更入口（\`writeText\`、\`writeBytes\`、\`editText\`、\`patchText\`、\`deleteFile\`、\`moveFile\` 的源与目的地） | 该路径被本会话的 \`denyReads\` 隐藏——操作者的配置选择，按物理路径比对；文案两种（\`cannot read\` / \`cannot modify\`） | 不是围栏拒绝：放宽权限模式不是解法。请用户自己执行这一步，或修改 \`denyReads\` |`

- `SANDBOX_UNAVAILABLE` 那一行的“含义”补上第二种成因：`denyReads` 名单解析失败（发行版里的
  路径事实读不到，或返回不完整）；“如何解除”补上“修复发行版访问，或清空 `denyReads`”。
- 探测失败时读文件工具得到的是 `FS_IO_ERROR`（消息带 `denyReads: could not read the distro's
  path facts (…)`）。

- 表前说明里「`FS_OUTSIDE_DISTRO` 是插件自造码」改成「`FS_OUTSIDE_DISTRO` 与
  `FS_READ_DENIED` 是插件自造码」。
- 搜索的拒绝走 rg 的错误码 2，在表后说明里加一句。

- [ ] **Step 4: 写 `docs/LIMITATIONS.zh.md`，再对齐 `docs/LIMITATIONS.md`**

在沙箱一节加一条 bullet「**`denyReads` 是收窄，不是闭合**」，列明：默认关闭；只在受限模式
生效；不处理环境变量里的令牌；根平面（GUI 文件树、目录选择器、人开的终端、`fs-routing`、根
`sandbox-wsl` 行）不隐藏；读文件工具按部署默认模式判断，单次放宽权限不改变它，而单次
`danger-full-access` 策略会解除变更入口的守卫；命令面没有提示文字（空目录或
`Permission denied`）；名单要手抄到三行，只配一行时另外两个面不设防；**读守卫有一个固有的
竞态窗口**——判定与实际读取是两步，模型若用后台命令在工作区里把一个目录在真实目录与指向
名单目录的符号链接之间高速切换，读文件工具有概率读到名单内的文件；路径比对认不出名单之外
指向同一文件的硬链接和 bind mount 别名；搜索守卫只能搜工作目录之内、不看权限模式，并依赖
rg 默认不跟随遍历中遇到的符号链接；MCP、LSP 和宿主侧工具不在覆盖范围；将来放开
`ptc-runtime` 之前必须先给根 `sandbox-wsl` 行补上遮蔽。

- [ ] **Step 5: 写 `SECURITY.zh.md`，再对齐 `SECURITY.md`**

在「沙箱隔离按设计为 `partial`」一节末尾加一段：`denyReads` 收窄受限会话能读到的范围；
它不改变上报的 `enforcement`；环境变量和根平面不在其内。

- [ ] **Step 6: 写两份 README**

Sandbox 一节的表格之后各加一句：可选的 `denyReads` 能把密钥路径对受限会话隐藏，默认关闭，
见 CONFIGURATION 的 Hidden paths 一节。

- [ ] **Step 7: 门禁**

Run: `pnpm run lint:docs && pnpm run lint:links && pnpm test`
Expected: 通过（`doc consistency: … 0 drift(s)`、`0 broken`）

- [ ] **Step 8: 提交**

```bash
git add docs/CONFIGURATION.zh.md docs/CONFIGURATION.md docs/ARCHITECTURE.zh.md docs/ARCHITECTURE.md docs/LIMITATIONS.zh.md docs/LIMITATIONS.md SECURITY.zh.md SECURITY.md docs/README.zh.md README.md
git commit -m "Document denyReads" -m "The new key needs its authority pages: CONFIGURATION owns the key and the recipe, ARCHITECTURE the profile and the new FS_READ_DENIED code, LIMITATIONS and SECURITY the honest boundary, and both READMEs one sentence. Chinese first, English aligned." -m "Checks: pnpm test"
```

---

### Task 8: 治理文档与最终门禁

**Files:**
- Modify: `docs/REQUIREMENTS.zh.md`（基线说明 `:11-13`；矩阵末尾 `:69` 之后加 R33）
- Modify: `CHANGELOG.md`（`## [Unreleased]` 之下、`### Changed` 之前加 `### Added`）
- Modify: `cordis.patch.yml`（`:77` 之后；`:409-410` 之后；`:427` 之后——都只是注释）
- Modify: `docs/COMPATIBILITY.zh.md`、`docs/COMPATIBILITY.md`（兼容矩阵表之后加一句说明）
- Modify: `docs/DOCUMENTATION-MAP.md`（「开发、发布与支持」一节加一条）

**Interfaces:**
- Consumes: Task 1–7。
- Produces: 无。

- [ ] **Step 1: `docs/REQUIREMENTS.zh.md` 加 R33**

列顺序照表头（ID｜需求（一句话）｜权威规格｜依据｜验证｜残差）：

```text
| R33 | 受限会话的读取遮蔽：`denyReads`（`wsl-shell`/`wsl-fs`/`subprocess-wsl`，默认 `[]`）——名单内的目录对受限命令是空的只读 tmpfs、文件盖 `/dev/null`，遮蔽位于可写绑定之后并进入会话运行时与受限写入常驻的 key；读文件、列目录、搜索工具按物理路径拒绝名单内的目标（`FS_READ_DENIED`；搜索为 rg 错误码 2），名单路径落在搜索范围内时在 `--` 之前追加锚定排除参数；探测失败即 `SANDBOX_UNAVAILABLE`，条目非法或吞掉工作区/可写根即 `SANDBOX_INVALID_ROOT`；`sandbox: false`、`danger-full-access` 与根平面不受影响，`enforcement` 仍为 `partial` | CONFIGURATION「Hidden paths (denyReads)」；ARCHITECTURE「错误码」；LIMITATIONS「沙箱」；SECURITY「沙箱隔离按设计为 partial」 | ①③⑤：默认不破坏（空名单零开销）、三行一致、失败关闭、按物理路径比对成文 | `deny-reads.test.mjs`、`sandbox.test.mjs`、`session-runtime.test.mjs`、`agent.test.mjs`、`provider.test.mjs`、`fs-decisions.test.mjs`、`search-route.test.mjs`、`search-deny.test.mjs`、`search-exec.test.mjs`；`probe:sandbox` 的 denyReads 腿 | 不处理环境变量里的令牌；根平面（GUI 文件树、目录选择器、终端、`fs-routing`、根 `sandbox-wsl`）不隐藏；命令面没有提示文字；doctor 暂无检查行 |
```

「依据」列的编号含义以该表前文的说明为准，写法参照 R31。基线说明里补一句 R33 的基线。

- [ ] **Step 2: `CHANGELOG.md` 加条目**

```markdown
### Added

- **`denyReads`: hide credential paths from a confined session** (opt-in, default
  `[]`). A listed directory is an empty read-only tmpfs to confined commands and
  a listed file cannot be read; the read, list and search tools refuse a listed
  path by its physical path (`FS_READ_DENIED`; the search settles with rg's
  error exit). The same list goes on `wsl-shell`, `wsl-fs` and `subprocess-wsl`.
  Inert under `sandbox: false` and `danger-full-access`, and outside the root
  plane (GUI file tree, picker, terminals, `fs-routing`, the root `sandbox-wsl`
  row); `enforcement` stays `partial`. See CONFIGURATION, "Hidden paths
  (denyReads)".
```

最后一句在 CHANGELOG 里写成指向 CONFIGURATION 该节的相对链接（目标文件
`docs/CONFIGURATION.md`，锚点 `#hidden-paths-denyreads`）。本文里不写成链接：`lint:links`
会按本文件所在目录解析它。

- [ ] **Step 3: `cordis.patch.yml` 加三处注释**

`subprocess-wsl` 的 `distro` 之后、`preset-wsl` 里 `wsl-shell` 和 `wsl-fs` 的 `writableRoots`
注释之后，各加两行注释（不改任何值）：

```yaml
        # 对受限会话隐藏的发行版路径；wsl-shell/wsl-fs/subprocess-wsl 用同一份名单。默认空。
        # denyReads: ['~/.ssh', '~/.aws']
```

缩进跟随所在位置。

- [ ] **Step 4: `docs/COMPATIBILITY` 一对加一句**

矩阵表之后加一句：`sandbox.sh` 自 2026-12-03 起多 6 条 denyReads 腿（Ubuntu host 上为
<Task 6 记下的 N>/<N>），表中其余计数是 2026-10-26 的实测，未重跑。

- [ ] **Step 5: `docs/DOCUMENTATION-MAP.md` 加一条**

在「2026-12-01 alpha.3 适配执行计划」那条之后加一条，指向设计文档与本计划，写明设计已裁决、
实现状态以计划各工作项的标注为准。

- [ ] **Step 6: 最终门禁**

Run: `pnpm test && pnpm run test:coverage`
Expected: 两者都通过；覆盖率门槛 85/84/70 不变。

Run: `pnpm run sync:windows`
Expected: 运行副本同步成功。同步后提醒维护者重启 DSH。

- [ ] **Step 7: 提交**

```bash
git add docs/REQUIREMENTS.zh.md CHANGELOG.md cordis.patch.yml docs/COMPATIBILITY.zh.md docs/COMPATIBILITY.md docs/DOCUMENTATION-MAP.md
git commit -m "Register denyReads in the requirements matrix and changelog" -m "R33 ties the new behavior to the tests that verify it, the changelog records it, and the shipped patch carries the commented example an operator can paste. The compatibility note says which sandbox probe counts were re-measured." -m "Checks: pnpm test, pnpm run test:coverage"
```

- [ ] **Step 8: 回填状态**

把本文件顶部和设计文档 `## Status` 里的状态改成实际结果（已执行的工作项、Task 6 记下的
N、覆盖率数字），随最后一个提交一起入库。闭合探针套件（19 项）需要 Harness 关闭后由维护者
运行 `test/probe/run-all-when-closed.sh --include-fs`；跑完之前不得把套件写成已通过。

---

## 执行中的修正（2026-12-03）

执行期间由控制者裁定的事项（R1–R32），按裁定顺序记录。设计文档仍是权威；其中改动上文
做法的已就地改进上文，其余是接入记录（R14）、顺序调整（R16）或对上文说法的更正（R17）。
R19–R32 来自整分支终审（2026-12-04）与随后的修复波次（2026-12-05）：其中 R19、R20、R26、
R28、R29 已经落实（代码、注释或文档），其余是延后与不改的决定；跟进项与未修条目归拢在设计
文档的「未决与后续」。

- **R1（Task 3、Task 4）**：名单解析与错误映射放进 `src/provider-common.ts` 的
  `effectiveDenyMasks`，两个提供者的 `denyMasksFor` 只做委托。原因：评审规则把逐字重复的
  逻辑块列为 Important，而仓库现有的 `effectiveWritableRoots` 正是这个形状。
- **R5（Task 1）**：探测输出残缺或不是脚本的输出时，解析器必须失败，不能把少报的结果当成功
  缓存。`resolveDenyMasks` 在解析后核对事实行数等于条目数，不等就包成 `DenyReadsProbeError`，
  不缓存。原因：Task 1 的审查发现 2 个条目只回 1 行时，第 2 个条目既不进遮蔽也不进
  `skipped`，60 秒内共用该键的会话都在无遮蔽下运行，与模块自己声明的“探测失败即抛错”矛盾。
  追加两条测试：

```js
await check("a truncated probe output is refused and retried, never read as a smaller list", async () => {
  resetDenyReadsCache();
  let calls = 0;
  const run = async () => { calls += 1; return calls === 1 ? "d /home/u/.ssh\n" : FACTS; };
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run }),
    (error) => error instanceof DenyReadsProbeError,
  );
  assert.equal((await resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run })).skipped.length, 3, "the retry reads the complete facts");
  assert.equal(calls, 2);
});

await check("output that is not the probe's is refused", async () => {
  resetDenyReadsCache();
  await assert.rejects(
    () => resolveDenyMasks({ entries: ENTRIES, wslPath: "wsl.exe", distro: "ubuntu", run: async () => "some banner from wsl.exe\n" }),
    (error) => error instanceof DenyReadsProbeError,
  );
});
```

- **R6（Task 1 的探测脚本、Task 6 的 6c 段）**：`$HOME` 为空时，脚本对每一个 `~` 或 `~/…`
  条目输出 `h`。原因：设计写明“`$HOME` 为空时该条目进 `skipped`”，而原脚本只对裸 `~` 这样
  做，`~/x` 会被展开成 `/x` 去探测并报成 `missing`。Task 6 的 6c 段随之多断言这一行为。
- **R7（Task 3）**：给 `SandboxInvalidRootError` 传第三个参数 `subject`——冲突的是工作区时传
  `"workspace directory"`，是 `writableRoots` 里的授权时不传（用上游默认主体），条目非法时传
  `"denyReads entry"`。原因：上游模板是 `Invalid ${subject} "<path>": <detail>`，两参形式会把
  工作区与名单的冲突报成“额外可读目录”并给出不对的补救指引。
- **R8（Task 3）**：`wsl-shell.ts` 内部穿线函数的 `denyMasks` 默认值保持 `EMPTY_DENY_MASKS`。
  默认值方向是失败开放，靠测试守：Task 3 补了三条走真实 `execute` 的路线测试（会话运行时、
  agent 不可用时的一次性回退、探测失败时命令被拒绝且没有启动任何受限执行）。
- **R9（Task 4）**：文件工具的**变更**入口也按物理路径拒绝名单内的目标，在任何读取或写入之前
  ——`writeText`、`writeBytes`、`editText`、`patchText`、`deleteFile` 的目标，`moveFile` 的源与
  目的地。原因：`src/fs-substrate.ts` 的 `moveFile` 先用不受约束的常驻读源文件，带补丁集时会把
  名单内文件的内容写到名单外并返回给模型；`editText`/`patchText` 先读后写，两种报错构成内容
  试探口子。用的模式是每次调用的 `policy.mode`：`workspace-write` 设守卫，`danger-full-access`
  不设，`read-only` 保持原有的模式拒绝在前。错误码沿用 `FS_READ_DENIED`，文案是
  `cannot modify "<path>": …`（`modifyDeniedRefusal`）。同任务还把读取遇探测失败的错误经
  `peerError` 映射成 `FsError`（`FS_IO_ERROR`）。
- **R10（Task 4）**：读守卫的判定与实际读取是两步，中间可被工作区里的符号链接翻转穿过——这是
  宿主侧路径检查的固有窗口，本轮不以代码封堵。读完再核对一次对自适应的攻击者几乎没有收益；
  彻底的封法是名单非空时让读取走带遮蔽的受限常驻，属于设计级改动。LIMITATIONS 与 SECURITY 如实
  写明，并作为后续设计项上报。
- **R11（Task 5）**：`withSearchGlobs` 原样输出 `--glob=<g>`；上文 Task 5 的 `withSearchGlobs`
  测试里期望值 `"--glob=!.ssh/**"` 是笔误，应为 `"--glob=!/.ssh/**"`。
- **R12（Task 5，取代上文“搜索面的路径比对”里对一切写法都换算成相对工作目录 glob 的规则）**：
  实测（rg 15.1.0）排除参数按相对工作目录的路径匹配，而 rg给它遍历到的文件起名用的是目标的
  原始写法；目标写成 `..`、`src/../src`、`src//x`、`src/./x`、工作目录之外的绝对路径（含工作
  目录的祖先）时排除不生效或不可靠。裁定：名单非空时，搜索目标的写法必须是规范地落在工作目录
  之内的写法，否则以 rg 的错误码拒绝并说明原因；排除参数对路径部分的 `\`、`*`、`?`、`[`、`]`、
  `{`、`}` 做转义。写法规则（纯词法，排在物理路径判断之前）：相对写法允许一个开头的 `.` 段和
  一个结尾的空段，其余每段非空且不等于 `.` 或 `..`；绝对写法等于工作目录或在其内，且没有空段、
  `.` 段、`..` 段。实现比裁定更严的两处已接受：绝对写法带结尾斜杠也拒绝；空写法拒绝。接口：
  `SearchDenyDecision` 的 refuse 分支带 `reason: "denied" | "spelling"`；`searchDenyGuard` 多一种
  `{ refuse: "spelling", path }`；`search-exec.ts` 对它以 rg 错误码 2 结束，消息键
  `searchPathUnenforceable({ path })`。代价：名单开启后搜索工具只能搜工作目录内，且不看权限
  模式（根 `subprocess-wsl` 行拿不到会话模式）。Task 6 增加 6d 段用真实 rg 验证排除写法。
- **R13（Task 5）**：工作目录经由符号链接到达时，绝对写法的搜索目标一律以 `spelling` 拒绝 —
  rg 的排除参数以它自己的物理工作目录为基准做相对匹配，而它给绝对目标的文件起名用的是目标的
  写法；工作目录是符号链接时两者对不上，排除不生效（Task 5 的审查在本机复现）— 采用失败关闭的
  最小改法：守卫只在存在绝对目标时多解析一次工作目录的物理路径，物理路径与词法路径不同就拒绝，
  解析不了报 `unresolved`；目标全是相对写法时不多花往返 — 代价：名单开启且工作目录是符号链接时，
  绝对写法（包括工具输出里的那种拼法）的搜索被拒。这一条由维护者另请的 agent 在 `fc368d2` 里
  实现（同一笔提交还加了别的加固，见台账 2026-12-04 的接入记录），Task 6 的 6d 段随之多一组
  断言。
- **R14（接入外部提交，2026-12-04）**：维护者另请的 agent 在 `d882cff` 之后直接提交了四笔
  （`ba3b31a`、`fc368d2`、`1b11e4a`、`115ba37`，引用 #134–#137），没有经过本流程。按原样接入，
  不改写历史；其中 denyReads 相关的改动随后过了审查，其余留给整分支终审。代价：提交风格与
  仓库惯例不同（带 `fix(...)`、`chore(...)` 前缀，一笔含多个逻辑变更）。
- **R15（Task 7）**：DIAGNOSTICS 中英两份并入用户文档工作项——文档地图把它的错误码地图定为
  权威，计划的文件清单漏了它（Task 7 的 Files 清单已就地补上这两份）。
- **R16（Task 8 的顺序）**：`sync:windows` 与闭合探针套件挪到整分支终审通过之后——同步会改写
  Windows 运行副本，用户下次重启 DSH 就会加载尚未终审的代码；闭合套件本就需要 Harness 关闭后
  由维护者运行 `test/probe/run-all-when-closed.sh --include-fs`，跑完之前不得把套件写成已通过。
- **R17（Task 8，更正上文一处说法）**：上文 Task 7 Step 1 写的「`cordis.patch.yml` 的注释用同一
  条字面量，`lint:docs` 的 R1 要求两者一致」不成立——`scripts/check-doc-consistency.mjs` 的 R1
  正则只匹配单词值，不覆盖数组字面量；注释与覆盖示例的字面量一致（都用
  `denyReads: ['~/.ssh', '~/.aws']`）只是人工约定，没有机器门禁。
- **R19（C1，终审修复）**：命令面的名单以 `interopVisibility` 非 `visible`（或 wsl.conf 关闭
  interop 并声明 `disabled`）且 `socketIsolation: strict` 为前提。本波用文档、`src/wsl-shell.ts` 的
  schema 注释、推荐配方和 `wsl-shell` 行启动时的一条 warn 落实，不改执行逻辑——名单非空而 interop
  可见时不拒绝运行。原因：拒绝运行等于让 denyReads 强制带动两个有可用性代价的开关，是产品决定，
  留给维护者；warn 加文档已满足反目标第三条（不无声失效）— 代价：只配名单不开这两个开关的部署，
  命令面挡不住 Windows 程序（文档与日志都写明）。
- **R20（C2）**：解析器对「物理路径有一段换成另一种 ASCII 大小写后仍指向同一个文件系统对象
  （`dev:ino`）」的条目失败关闭；做不了这项核对的条目（发行版缺 `stat`/`tr`、`stat` 失败、物理
  路径无法在一行里如实报告）同样拒绝；错误沿用 `DenyReadError` →
  `SandboxInvalidRootError(entry, reason, "denyReads entry")` 的既有映射。不用审查者提的
  `/mnt/<盘符>/` 前缀规则 — 前缀规则漏掉挂在别处的 drvfs、exFAT、CIFS/SMB，性质检测在真机上已
  验证 — 代价：名单多出对 `stat`、`tr` 的依赖（没有的发行版用不了名单）；判断有误的方向是
  误拒（安全）。
- **R21（I5）**：命令面探测失败沿用 `SandboxUnavailableError` 的文案，列为跟进项 (b) — 要新造
  错误码并核对上游如何呈现，超出一次修复波次 — 代价：探测失败时模型可能建议放宽到
  `danger-full-access`，要维护者批准才会发生，DIAGNOSTICS 写了真实原因。
- **R22（I6）**：`preset --deny-reads` 与 doctor 一致性行列为跟进项 (c) — doctor 行是设计非目标，
  新参数是新的功能面 — 代价：只配一行的部署另外两个面不设防且无提示，文档已写明三行要手抄。
- **R23（I4）**：本波不改 PID 命名空间（设计级改动）；LIMITATIONS 如实写明「会话运行时不建 PID
  命名空间；本机内核 6.18 上同用户进程的 `/proc/<pid>/root` 读不到；更老的 WSL 内核未验证」，并请
  维护者在最老的受支持内核上确认 — 代价：若旧内核允许，遮蔽在那类内核上可经 `/proc` 绕过；这也
  是整个沙箱的既有边界，不只是 denyReads。
- **R24（m5）**：被跳过的条目仍只进 debug 日志，物理工作区解析失败的回退不加日志，列为跟进项
  (c)；本波只在文档里写明「debug 级」— 每次调用都 warn 会刷屏，正确做法是每次探测一次加 doctor
  行 — 代价：写错路径的操作者在默认日志级别下看不到。
- **R25（m6 与 T6 的探针卫生）**：延后 — 遮蔽参数由同一个纯函数产生，PID 命名空间不影响挂载；
  `trap`、`2>/dev/null`、引号属于探针脚本的一次整体整理（跟进项 (e)）— 代价：会话运行时形状下
  的遮蔽没有真机腿，闭合探针也不覆盖。
- **R26（m1）**：`src/sandbox-route.ts` 现在加注释（scratch 绑定必须排在遮蔽之前），带测试的
  不变量列为跟进项 (e) — 根 `sandbox-wsl` 行今天没有遮蔽，到不了 — 代价：将来给根行补遮蔽时若
  忘了，祖先绑定会重新暴露名单目录。
- **R27（m3）**：「同一个序号报两遍」不在本波处理 — `d`/`f` 行不带序号，要核对每个序号恰好一次
  得改探测输出格式，连带探针、文档和 R5 的措辞；固定的脚本每次循环只打印一行，出现重复行需要
  传输层把一行替换成另一行，没有已知故障是这个形状 — 代价：若判断有误，一个存在的路径既不遮蔽
  也不进 skipped（需要传输层损坏）。
- **R28（m4 与「没有去判断」第 10 项）**：探测脚本对无法在一行里如实报告的物理路径（含换行、
  回车，或首尾是空格/制表符）直接报成拒绝；解析器的 `trim()` 与 `readlink -f` 失败时的回退
  不动 — 回退落点会让 bwrap 报错退出（方向安全），trim 牵涉的路径在脚本侧已被拒绝 — 代价：首尾
  带空白的真实路径不能进名单（现实里不存在）。
- **R29（m2）**：修——外部提交 `1b11e4a` 让 `ensureWritableRoots` 在 `run` 同步抛出时把被拒的
  promise 永久留在缓存里；旧代码没有这个问题。
- **R30（其余延后的 Minor）**：不进本波；设计文档的「未决与后续」记下跟进项排序 (a)–(e) 与未修
  条目的归类，保证工作区删除后不丢 — 都是文字观感、报告数字、预防性代码或需要设计的项 —
  代价：留给后续，以设计文档为准（台账摘录随工作区删除）。
- **R31（m9、m10、m12）**：不改写外部提交的历史（已在 origin 上）；`65ecce3` 的 Checks 行不补；
  AGENTS.md 不在本波改（审查者标为可选，指令文件的改动留给维护者）— 代价：提交粒度与历史记录的
  瑕疵留在历史里。
- **R32（终审修复简报的更正）**：简报 G.1 原文写「后两个键只在 `wsl-shell` 行」，错了——`wsl-fs`
  行有同名的 `interopVisibility` 与 `socketIsolation`，`fs-routing` 有 `socketIsolation`。推荐配方
  写成「三行同一份名单，加上 `interopVisibility: masked` 与 `socketIsolation: strict`」：命令面
  成立的前提是 `wsl-shell` 行上的这一对；按既有一致性规则 `wsl-fs` 设同一对值，使用路由根平面时
  `fs-routing` 的 `socketIsolation` 也取 `strict`；配方直接指向 `pnpm run preset --strict`。启动
  warn 只看 `wsl-shell` 行 — 写入常驻不执行模型写的命令，interop 的口子只在命令面 — 代价：若判断
  有误，只是配方多写了两个嵌套行（与现有文档和 `preset --strict` 的行为一致，风险很小）。
- **R33（终审修复的新发现）**：`src/messages.ts` 的 `searchPathUnenforceable` 文案里「命令在沙箱里
  运行，名单里的路径在那里是隐藏的」在默认姿态下不成立。不在修复波次的清单里，改它要动中英两份
  catalog 与既有测试；留给跟进项 (b) — 代价：默认姿态下模型可能据此告诉用户「命令读不到」，而
  Windows 程序读得到（CONFIGURATION 与 LIMITATIONS 写明了成立条件）。
- **R34（修复者的设计选择）**：被拒条目按 TTL 缓存 — 被拒是一次成功探测得出的事实；不缓存会让
  文件工具每次读都多一次 `wsl.exe` 往返再失败；探测失败照旧不进缓存 — 代价：操作者只改文件系统
  一侧而不改名单时，拒绝最多再持续 60 秒。
- **R35**：折叠核对只换 ASCII 字母，挂载点以下每一段都不含 ASCII 字母却含非 ASCII 大小写字母的
  路径核对不到 — 按 R20 的规定；现实里的密钥路径至少有一段含 ASCII 字母（`Users`、`.ssh`），且
  路径由操作者决定、模型选不了；LIMITATIONS 与设计文档已如实写明，归入跟进项 (d) — 代价：极罕见
  的非 ASCII 路径在大小写不敏感的挂载上仍可换大小写绕过。
- **R36**：本机实测只设 `socketIsolation: strict` 就挡住了 interop 启动，但只在一种 WSL 版本上量过；
  warn 条件照 R19 要求两者齐备，文档不写「只设 strict 也够」也不写「不够」— 代价：只设 `strict`
  的部署会看到一条多余的 warn。
- **R37**：Windows 的 CI 腿上探测脚本正文没有单测（五条 check 按既有约定 SKIP）— 仓库里跑 POSIX
  脚本的测试都这样处理；脚本行为由 Linux 腿、本机真机（三种 shell）与探针 6c 覆盖 — 代价：
  Windows CI 不拦脚本的回归。
- **R38（复审新增的 Important）**：折叠核对的测试钉不住两条分支（四个变异存活，行为本身正确）—
  搁置：缺口在回归保护，本计划里没有下游工作项依赖它；按流程终审之后只有一次修复波次，控制者
  不自行再派，也不自己动手；补法记在上文「合并之后仍待处理」第 1 条 — 维护者的决定
  （2026-12-05）：带着它合并，转为合并后的跟进 — 代价：折叠核对的这两条分支此后被改坏时单测
  不会报警，真机探针 6c 也不覆盖 Windows 盘。
- **R39（复审新增的 Minor 与措辞）**：全部属实、全部延后，与 R38 的夹具合成一次「测试与措辞」的
  小跟进 — 都不影响行为 — 代价：文档对带特殊空白的物理路径承诺得比代码宽（`reportable` 只拒绝
  LF、CR 与首尾空格/制表符）；被拒条目的外层提示会把操作者引向「agent 失联」；`README.md:107` 与
  ARCHITECTURE 的模式表一行仍读成名单对受限命令恒成立。
- **R40（复审的范围外观察）**：记账，不在本分支上继续动作；ARCHITECTURE 搜索段没列「探测拒绝
  条目」这个成因；drvfs 上 8.3 短名是另一类别名；折叠核对依赖大小写不敏感的文件系统对另一种写法
  报同一个 `dev:ino`（没有找到反例）— 并入跟进项 (b)/(d) 的记录。
- **R41（工作区的去留）**：`.superpowers/sdd/2026-12-03-deny-reads/` 在维护者对 R38 作出决定、分支合并
  之后再删
  — 复审不是完全干净，两份报告是那次小跟进的依据；工作区在 `.gitignore` 里 — 代价：无。
- Task 5 的 Files 清单就地补上 `test/search-wiring.test.mjs`（接线测试入库，`d653147`）；
  Task 7 的 Files 清单就地补上 `docs/DIAGNOSTICS.zh.md` 与 `docs/DIAGNOSTICS.md`（R15）。

## 自查记录

- 设计覆盖：目标 1（Task 2、3、6）、目标 2（Task 4、5）、目标 3（Task 3、4、5 的空名单
  测试）、目标 4（Task 1、3、5 的失败关闭测试）；非目标与反目标由 Task 7 的 LIMITATIONS、
  SECURITY 成文；配置、解析、命令面、文件工具面、搜索面、文档与门禁、验证各节均有对应
  工作项。
- 接口一致性：`DenyMasks` 与 `BwrapDenyMasks` 结构相同、互不导入；`denyMasksFor` 在两个
  提供者上签名一致（`mode` 类型除外）；`sessionRuntimeFor` 的第 6 个参数都是 `denyMasks`；
  `spawnFallback(argv)` 在 Task 5 的三处（定义、测试、调用）一致。
