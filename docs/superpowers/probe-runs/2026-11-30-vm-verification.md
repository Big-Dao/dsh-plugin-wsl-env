# 2026-11-30 VM 验证：doctor full READY + 功能 smoke

## 边界

2026-11-30 maintainer 决定：**在虚机（VM）环境跑过即视为跑过**（见
`docs/COMPATIBILITY.md` / `.zh.md` 范围决策）。本记录是在该边界下、于 WSL2
VM（ubuntu）内取得的实时证据。WSL2 本身即 VM，故下列运行满足「VM 跑过」。

## 环境

- 宿主 Windows 10.0.26300.9974，WSL 3.0.5.0，内核 6.18.58.1-1。
- distro `ubuntu`（WSL2、systemd、`/usr/bin/zsh`、`/home/andy`），x86_64。
- 插件 `main@2369d1b`（0.31.0 之后），peer 下限 `>=0.2.2-rc.5`。
- 会话运行于 Harness 内（`desktop` profile）。**自举 Harness 的探针
  （closed-app 全套）不可在本会话内跑**：CLI 会把参数交给存活实例并秒退 0，
  看似 pass 实则没跑（`test/probe/run.sh` 头部）。

## 方法

`wsl_doctor` depth=full（只读诊断 + 功能 smoke），于 live WSL VM 内执行。

## 结果

裁决 **READY**。宿主 8 过 1 警 1 信息；ubuntu 29 过 1 信息。

功能 smoke（真实在 VM 内执行命令，非仅探测前置）：

- `functional.exec`：shell agent `uname -m` → `x86_64`（帧往返）。
- `functional.fs`：FSB batch 对临时目录 stat+list，一次批量往返。
- `functional.native`：native agent `uname -m` + stat/list batch，一次往返。
- `functional.sandbox`：confined profile 内 `/tmp` 写成功、`/etc` 写被拒
  （随包 workspace-write 形态）。
- `agent.handshake`：fresh resident protocol 7，digest 匹配。

警告/信息（非阻塞）：`providers.takeover`（fs=WslFileSystem）、
`sandbox.isolation` off、`config.deprecated`（desktop `distro: ''`）。

## 结论与剩余

doctor 诊断半环 + agent 功能 smoke 在 VM 内 READY，构成 1.0 closed-loop 的
诊断与 agent 功能证据。剩余需 **Harness 关闭** 的腿：

- closed-app 全套探针（GUI-session 闭环、terminal、picker、two-distro 等）——
  `test/probe/run-all-when-closed.sh --include-fs`，应用退出后运行。
- clean-machine 首用计时（净 VM 安装到首条成功 WSL 命令的计时）。

这些腿自举 Harness，须应用退出后运行；本会话内无法取得其证据，不声称已跑。

## closed-app 全套（2026-11-30 启动）

经 maintainer 确认，启动 detached worker（`run-all-when-closed.sh --include-fs`）：
关闭本 Harness 后跑 19 项套件（run.sh 居首同步运行镜像）。worker 在会话沙箱外
运行以在应用退出后存活。log/results 落于
`test/probe/.scratch/full-probe-2026-11-30.log` / `.results`；裁决由
`summarize-probes.mjs` 给出（0 全过 / 1 失败 / 2 不完整）。结果待 worker 完成后
由 maintainer 复核并记录；本会话在 worker 关闭 Harness 时结束。
