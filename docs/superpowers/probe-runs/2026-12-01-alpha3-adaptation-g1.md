# G1 真机门禁记录：0.2.3-alpha.3 适配（2026-12-01）

状态：**G1 全部通过**（套件 FULL PASS + W7 真机核验 + open-in-app 端到端）。
执行计划：[2026-12-01 alpha.3 适配执行计划](../plans/2026-12-01-alpha3-adaptation.md)
（W1–W12）。本文是带日期的真机证据记录，不是现行行为承诺。

## 闭合套件（19 项）

| 轮次 | 日志/结果（`test/probe/.scratch/`） | 裁决 |
|---|---|---|
| 13:18 | `full-probe.N28CMZ.log` / `Locj9B.results` | 无法终止 Harness PID 34196 → 19 项 NOT RUN（INCOMPLETE） |
| 14:13 | `full-probe.KRGZ3q.log` / `KrZvfM.results` | 13 PASS + missing-wsl FAIL（lead 并发提交 W10 与其前提 sync 冲突，`tar: file changed as we read it`；单独补跑 PASS）；runner 于 substrate 中途异常退出，5 项无结果——不计 |
| 第三轮 | `full-probe.a0qb4I.log` / `K60Hc3.results` | **FULL PASS 19/19**（认证 W9/W10 代码） |
| 第四轮 | `full-probe.jpgMFP.log` | **FULL PASS 19/19，零失败零跳过**（最终代码，含 W11/W12）——门禁证据 |

第四轮运行于 W12（launcher 前台流式输出 + 退出码传播）生效后，终端直接
可见完成与裁决。

## W7 真机核验：linked worktree Git 目录授权（会话内，重启后）

1. `enter_worktree g1-grants-check` 成功：checkout 落于
   `.agents/worktrees/g1-grants-check`，base `1c050a6`，分支
   `g1-grants-check`。（此前该工具被三层既有缺口阻塞，见下。）
2. 会话策略随即出现 **Additional WSL writable roots:
   `/home/andy/Projects/dsh/plugins/dsh-plugin-wsl-env/.git`**——
   `wsl-worktree-grants` 行经 `registerWritableRoot` 注册了共享 Git 目录。
3. worktree 内受限 `git commit`（`g1-probe.txt`）成功：`f16f26b`，写入
   `.git/worktrees/g1-grants-check` 与共享 objects/refs，**无需**手工
   `writableRoots`。`git rev-parse --git-dir` =
   `…/.git/worktrees/g1-grants-check`，`--git-common-dir` = `…/.git`。
4. `exit_worktree` 成功回到源检出；会话上下文的额外可写根条目消失——
   授权随工作区释放。
5. 清理：`git worktree remove --force` + `git branch -D g1-grants-check`
   （探针提交随分支丢弃），仓库回到 `1c050a6` 干净状态。

## G1 期间发现并修复的既有缺陷（非 W1–W8 引入）

| 项 | 提交 | 缺陷 |
|---|---|---|
| W9 | `f366184` | WSLENV 把未设置的 `GIT_*` 物化为空串 → `GIT_DIR=''` 致命 |
| W10 | `3dc5772` | worktree 的裸名 `node` 在 Windows 宿主 PATH 不存在 |
| W11 | `445850d` | worktree 的 UNC argv 未翻译 → distro git 创建字面 `\\wsl…` 目录 |
| W12 | `1c050a6` | `probe:all-closed` launcher 立即退出，完成无可观测信号 |

## open-in-app

- 安装 asar 字节级确认含 alpha.3 修复形态（`name.toUpperCase() !==
  'ELECTRON_RUN_AS_NODE'`）；`open-in-app-patch.sh` 探针 PASS（W1 启发式
  更新后正确报告 upstream-fixed）。
- **端到端已核验（2026-12-01，用户菜单点击）**：
  - 随包 "Open in app" → VS Code **正常启动**（flag 修复生效，不再
    Node 模式退出 1），打开的是项目的 `\\wsl…` UNC 文件夹——URI 半部
    仍是上游缺口，与 [UPSTREAM-OPEN-IN-APP](../../UPSTREAM-OPEN-IN-APP.md)
    记录一致。
  - 插件 "在 VS Code 中打开（WSL）" → **Remote-WSL** 中打开（桥的
    `vscode-remote` URI 路径生效）。

## 裁决

闭合套件 FULL PASS（第四轮）+ W7 真机 PASS + open-in-app 端到端核验
构成 G1 的完整通过证据。peer floor 不变（alpha.3 线），周度 peer-canary
照常。

## 托管 Cloud WSL Gate（de00b84 轮，2026-12-01）

artifact `cloud-desktop-wsl-gate-46611836442`：

- 托管闭合套件 **19/19 PASS**；install E2E **PASS**；session-sandbox
  **PASS**（11/11）。
- **HMR gate FAIL（既有问题，非本次适配引入；W14 已修）**：
  `hmr=never-mounted`。同一签名在适配前的提交（20a991d、63d31c0、
  3c88bd6、72ef034）上已连续出现。实测三重根因：① alpha.3
  （b40641aa5a）hmr 服务 watch --patch overlay 目录，chokidar 对宿主
  归一化的正斜杠 UNC watch 抛 EISDIR → hmr 崩溃（update leg 日志实证）；
  ② FROM/TO pin 早于 alpha.3 peer floor；③ 管理器要求目标版本新于
  已装版本。W14 修复：overlay 生成到 Windows 侧 DSH_HOME/overlays
  （`WRITE_OVERLAY_DIR`）、pin 刷新（4422fee→6e6dbba）、0.32.0 版本
  准备。本地实测 hmr 挂载恢复、版本检查通过；最终 leg 受本地 GitHub
  HTTPS 不稳定阻塞，托管 runner 验证（结果见下节）。

## 托管 Cloud WSL Gate（5676f93 轮，2026-12-01）——W14 收口

运行 [46677986607](https://github.com/Big-Dao/dsh-plugin-wsl-env/actions/runs/46677986607)
（head `5676f93`，2026-12-01 15:46 UTC 完成，conclusion success）。
W14 修复后首轮完整托管验证，全部子门禁 PASS：

- **HMR gate PASS**（此前各轮 `never-mounted`）：
  `HMR GATE PASS …#4422fee -> 0.32.0`；`hmr=present`、
  `profileContext=present`；update `from=0.31.0 to=0.32.0`
  `application=applied changed=true stage=enable error=null`；
  热替换后 `providers-now={"subprocess":"WslSubprocessRuntime",
  "fs":"WslRoutingFileSystem","directoryPicker":"WslDirectoryPicker"}`；
  `UPDATE OK` + `VERIFY OK`。
- **闭合套件 FULL PASS**：`19 probes — pass 19, fail 0, skipped 0,
  not run 0`（HARNESS_REF `dsh-v0.2.3-alpha.3`）。
- **install E2E PASS**：13 腿全过，含 `upgraded 0.31.0 -> 0.32.0 for
  the boot leg` 与三接管启动断言。
- **session-sandbox PASS**：11 passed, 0 failed, 0 skipped。

裁决：W14 的最终 update leg 由托管 runner 验证通过，alpha.3 适配
（W1–W14）的验证链全部收口。0.32.0 仍为 staged（tag/publish 由
maintainer 裁决；npm 大众线 rc.5 与 alpha.3 线可安装性互斥，见
2026-12-01 会话核对）。
