# 性能：ext4 agent 对比 9p 共享

[English](PERFORMANCE.md)

引入本插件不仅为了语义正确性：通过 Windows 9p 共享访问 WSL 工作区，性能显著低于由常驻 agent 在发行版 ext4 上直接读写。本文记录实测性能数据与复现方式，不对测量范围之外的场景做推论。

## 两种 substrate

| | 9p 共享（`\\wsl.localhost\...`） | 本插件 |
|---|---|---|
| 文件 I/O | 每次操作都经宿主栈跨越 VM 边界 | 常驻 agent 直接在发行版后备文件系统上读写 |
| 变更通知 | 轮询共享路径 | 可用时对无深度上限目录启用 `inotify`，其余回退轮询 |
| 命令执行 | 宿主机进程 | 经 `wsl.exe` 调用发行版登录 shell |

插件根文件系统路由（`fs-routing`）将所有 WSL 路径转发至发行版后端，因此 GUI 文件树、预览以及模型的文件工具均通过 agent 通路执行。路由设计与已知边界见 [root-fs-routing.md](root-fs-routing.md) 与 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)。

## 测量数字

机器：Windows 11 + WSL 2，Ubuntu，x86_64，即本项目的开发机。绝对数字
取决于机器；比例和预算才是重点。

| 场景 | 9p 共享 | Agent（ext4） | 来源 |
|---|---|---|---|
| 16 个并发共享读取，shell agent 对比 native agent | — | shell：342–614 ms（排队最高 583 ms）；native：A7 之后 **2.4–4.1 ms**，首次启动约 70 ms（仅一次） | [ADR 0002 fs 队列](adr/0002-native-agent.md#fs-queue-measurement-a6-2026-10-18) |
| 单次 FS 操作（宿主往返） | — | p95 ≈ 22 ms | [ROADMAP-1.0.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/ROADMAP-1.0.md#7-metrics) |
| GUI 预览后端：`stat` | — | p95 **2.7 ms** | `pnpm run probe:gui-preview`（20 次迭代，2026-10-19） |
| GUI 预览后端：目录列举 | — | p95 **5.1 ms** | 同上 |
| GUI 预览后端：1 MiB 页面 | — | p95 **63.5 ms/MiB** | 同上 |
| 整文件读取 1 MiB（native agent） | — | 中位 **15.0 ms**（读窗口放进批量帧时为 26.6 ms） | #76，2026-11-24 |
| 解析一个 16 MiB 的响应帧（按 64 KiB 分块到达） | — | 占用宿主事件循环 **83 ms**（逐块拼接到一个增长的字符串时为 2678 ms） | 同上，纯宿主侧 |
| 列举含 200 个符号链接的目录 | — | 中位 **6.1 ms**（每个链接各走两次往返时为 136.3 ms） | 同上 |
| 经 `wsl.exe` 的 64–256 KiB stdin 载荷（native agent） | — | 中位 **18–67 ms**（一次写入时为 114–117 ms） | #86，2026-11-24，Windows 宿主 Node |

2026-11-24 的前三项测试在 WSL 2 Ubuntu `x86_64` 上直接于发行版内拉起原生 agent 测得（取 15 次运行中位数，括号内为同一台机器上优化前的基线）。这三项优化分别消除了三类随规模呈平方级或成倍放大的结构性开销：读取载荷在批量帧内的二次 Base64 编码、按块接收响应时的整帧反复拼接扫描，以及列举目录时为每个符号链接额外发起的两次往返。

`stdin` 传输一行在同一台机器的 Windows 宿主上通过 Node v24.17 测得（经 `wsl.exe` 统计至返回结果）。当帧长超过单次管道缓冲（64 KiB）并一次性写入时，常驻进程约延迟 100 ms 才收到后续字节（其自身 `ACK` 亦相应延迟）；而在发行版内部直接启动同一个二进制时，68 KiB 载荷仅需 14 ms。测试表明该现象与分片大小（连续背靠背写入同样触发）或读取端（`cat` 与按行读取均在 5 ms 内读完 68 KiB）无关，通过在分片间让出一个定时器回合即可消除。当前策略对 64 KiB 至 512 KiB 的帧分片写入，更大载荷则保持单次写入（512 KiB 载荷单次写入耗时 123 ms，分片反而耗时 144 ms），从而仅在收益明确的区间支付约 10 ms 的 Windows 定时器开销。

GUI 预览数据反映一次预览所触发的被路由后端调用开销，实际预览还会叠加随包 `workspace-files` 服务自身的调用（定性说明见 [LIMITATIONS.zh.md](LIMITATIONS.zh.md)）。相对 1 s/MiB 的性能预算仍有充足余量，因此暂无需为进一步微调而落地推迟中的 v6 并发 FS。

## 复现

在发行版内，基于仓库检出目录运行：

```bash
pnpm run probe:gui-preview        # stat / listDir / 1 MiB page read, p50/p95
node test/probe/fs-queue.mjs      # the agent queue, sequential vs concurrent, with per-op latency
```

两项脚本均需启用 WSL 互操作并具备可用发行版与 Node 环境，无需启动 Harness。队列测试额外依赖 `systemd` 与可用原生二进制，仅打印实测耗时与队列指标但不设延迟硬失败；其中的 `stdin write` 分组仅在 Windows 宿主的 Node 下能观测到 64 KiB 台阶（发行版内运行同样触发分片逻辑，但单次写入本身无此延迟）。GUI 预览探针则统计 p50/p95/max，并在超出预算时报错。

## 未测量的内容

- 端到端 GUI 渲染耗时（浏览器界面及宿主自身处理时间不在上述探针覆盖范围内）。
- 大文件或海量小文件场景下的 9p 基准对比（A6 测量对比的是 shell 与 native agent，未重测 Windows 侧 9p 共享）。
- 物理 `aarch64` 硬件上的 WSL 延迟（CI 仅在 `qemu` 下运行原生功能验证套件，不代表宿主往返耗时）。
