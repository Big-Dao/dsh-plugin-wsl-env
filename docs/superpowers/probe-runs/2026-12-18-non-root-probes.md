# 2026-12-18 非 root 探针 + rc.4 源码核对

## 目的

关闭两处长期挂着的「未证明」：

1. **#88**：托管的 Cloud WSL Gate 以发行版 root 运行完整探针套件，普通
   distro 用户（非特权 user namespace、用户级 systemd、linger）这条路径
   没有托管证据，只能靠真机。
2. LIMITATIONS 里三处写着「`0.3.0` 线未复测」的陈述（agent 释放、会话
   通知接缝、终端字体设置）。

## 环境

- WSL2 distro `ubuntu`，PID 1 为 `systemd`，用户 `andy`（**非 root**），
  `loginctl` Linger=yes，`bwrap` 位于 `/usr/bin/bwrap`。
- 两个探针都在 **DSH 沙箱之外** 的真实 shell 中运行（脚本头注释要求：
  Harness 自带的 shell 工具跑在带 `--unshare-pid` 的 bwrap 下，用户总线
  不可达，检查会描述沙箱而非会话）。
- 插件工作树：0.39.0 之后（含本轮未提交改动），peer 下限 `>=0.3.0-rc.1`。
- 源码核对对象：`deepseek-harness` 发布提交 `8039a8d2a7`
  （`release(dsh): 0.3.0-rc.4`）。

## 1. `pnpm run probe:session-sandbox`（非 root）—— 11 passed / 0 failed / 0 skipped

| 检查 | 结果 |
|---|---|
| systemd 是 PID 1 | PASS |
| `systemd --user` 可达 | PASS |
| 用户 manager 在无登录会话时 linger | PASS |
| 后台进程比 scope 的主命令活得久 | PASS |
| 该后台进程在 `ps` 中可见 | PASS |
| 停止 scope 清掉整棵进程树 | PASS |
| 不带 `--unshare-pid` 时后台进程在命令结束后存活并在 `ps` 可见 | PASS |
| 带 `--unshare-pid` 时后台进程随命令一起死亡 | PASS |
| `--bind /tmp` 共享发行版的 `/tmp`；`--tmpfs /tmp` 隔离 `/tmp` | PASS |

这正是 #88 点名的那条「非特权 user namespace + 用户级 systemd + linger」
路径：以普通用户跑通。

## 2. `pnpm run probe:sandbox`（非 root）—— 42/42 expectations held

覆盖 `interopVisibility` 的 visible / masked / strict 矩阵、`denyReads`
（目录、文件、含在可写授权内的路径）、`networkIsolation: none`、
`readonlySubpath`，以及随包 resolver 与搜索守卫对真实 `rg` 的拒绝。
strict 下 interop 传输被遮蔽、Windows 可执行文件不可达。

## 3. rc.4 源码核对（静态阅读，非运行时测量）

| LIMITATIONS 陈述 | rc.4 上的事实 | 结论 |
|---|---|---|
| 关闭会话视图不释放 agent | 宿主 `session-controller` 没有 close / delete / dispose 方法；`agent/disposed` 只在注册它的 owner 卸载或工厂 detach 闭包被调用时发出；`session/disposed` 只来自 session-store 的 teardown；带 `stopActivity` 的归档只派发 `workspace/session-stop`（取消 turn、子 agent、job），不释放 agent | **不变**：agent 活到应用（或所属插件）卸载 |
| 没有会话 UI 通知接缝 | 在 `packages/api`、`packages/sdk`、`packages/core` 的源码中按名称搜索 notice / banner / toast / showNotice / sessionNotice：无命中 | **不变**（按名称搜索，非运行时检查） |
| 终端字体是 DSH 用户设置 | `packages/client/ui-theme/src/index.ts` 仍声明 `terminalFontFamily: Volatile<string>`；`ui-sidebar-terminal` 渲染 `theme.fontFamilies.terminal` | **不变**，已从「历史版本线实测」升级为「rc.4 源码确认」 |

## 边界（这次运行证明了什么、没证明什么）

- 证明：在一台机器、一个 distro 上，以普通用户、不带 Harness 沙箱，
  ADR 0001 依赖的原语与 bwrap 矩阵全部成立。
- **没有**证明：关闭应用后的完整套件（`probe:all-closed`）在本轮未跑；
  托管 Gate 仍以 root 运行，本记录不改变它；其他发行版家族的非 root
  路径仍未验证。
- 源码核对是阅读而非测量；若 `0.3.0` 线之后的版本新增了释放路径，
  以运行时探针（`test/probe/agent-restart.sh`）为准。
