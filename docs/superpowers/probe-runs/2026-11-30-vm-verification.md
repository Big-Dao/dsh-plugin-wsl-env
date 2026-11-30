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

## closed-app 结果（r4，a2a9e84）：19/19 FULL PASS

worker 经 WMI（`Win32_Process.Create`，挂在 WmiPrvSE 下而非 Harness 树）启动，
launcher 补 fnm node 到 PATH（WMI 非登录进程缺 node）。taskkill 竞态修复后
（见下），worker 越过关闭阶段，套件实跑并**全部通过：19/19 FULL PASS**
（`probe suite: 19 probes — pass 19, fail 0, skipped 0, not run 0`）——run.sh、
terminal、mode、missing-wsl、sandbox、cache-write、sandbox-shell、interop-shell、
sandbox-off、picker、two-distro、fs-routing、agent、agent-restart、watch、
substrate、exec、native-session、auto-preset 全过。native-session 10 项、
agent-restart 的 kill/rebuild 腿均过；auto-preset 经真实会话控制器采纳 `wsl`
preset（`AUTOPRESET OK preset=wsl`），即 GUI-session 闭环腿的 VM 证据。
原始结果归档于 `.scratch/full-probe-2026-11-30-r4.results`。

### 修复的探针 runner bug（本轮）

- `d3c6a48`→`d285f4b`→`a2a9e84`：`taskkill /T` 树杀父进程会连带杀死子进程，
  循环再杀已不存在的子 PID 时 taskkill 报错；原脚本当作致命错误中止（19/19
  NOT RUN）。中文宿主 taskkill 错误为 GBK 编码，按 UTF-8 文本匹配不可靠。
  最终修复（a2a9e84）：杀每个 PID 前重查存活列表，已树杀的跳过；对仍存活 PID
  的 taskkill 失败才致命——locale 无关，且保住 fail-closed 测试
  （probe-runner.test.mjs 30/30）。
- 启动方式：会话内直接启动会被 `taskkill /T` 连自身中继一并杀死；WMI 创建使
  worker 脱离 Harness 进程树方能在关闭应用后存活。
