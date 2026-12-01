# G1 真机门禁记录：0.2.3-alpha.3 适配（2026-12-01）

状态：**套件 FULL PASS + W7 真机核验 PASS；open-in-app 端到端待菜单点击**。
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
- **端到端启动待核验**：随包 "Open in app" → VS Code（alpha 线 flag 已修）
  与插件 "在 VS Code 中打开（WSL）"（Remote-WSL URI）各点击一次；结果
  补记于此。

## 裁决

闭合套件 FULL PASS（第四轮）+ W7 真机 PASS 构成 G1 的通过证据；
open-in-app 端到端为剩余人工项。peer floor 不变（alpha.3 线），
周度 peer-canary 照常。
