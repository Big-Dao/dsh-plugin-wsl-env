# Upstream record: 启动耗时随会话历史增长（会话列表头缓存不持久化）

Status: submitted — [deepseek-ai/deepseek-harness#14777](https://github.com/deepseek-ai/deepseek-harness/discussions/14777)（分类 General，2026-12-03，中文投递，与近期 bug 报告惯例一致）。本文是缺口记录；完整正文以讨论为准。

检查版本：dsh-desktop 0.2.2-rc.1（Windows 11 + WSL2，runtime Node 24.21.0），profile desktop（base、web-app、dsh-plugin-wsl-env 0.32.x、connectors、forge、timeline、terminal、inspector、plugin-market、dsh-context 0.90.1）。

## 现象

即使 WSL 默认发行版已在运行，应用从启动到可用约 30 秒（用户感知接近 1 分钟）。耗时随会话历史增长：本机 `~/.dsh/sessions` 共 ~165MB，主工作区 179 个会话 / 153MB（`session.v4.jsonl.zstd`）。

## 对照实验（隔离 DSH_HOME，同一应用与插件组合并行启动）

计时口径：宿主进程创建 → CLI 输出 `dsh web:` URL。

| 数据条件 | 就绪耗时 |
|---|---|
| 空数据（无会话） | ~5 s |
| 真实会话副本（179 会话 / 153MB） | 20.8 s |
| 主工作区只保留 29 个会话 | 14.1 s |
| 再移除 session_projcache | 13.9 s（无变化） |

真实桌面启动的时间戳证据：宿主进程 09:50:09 创建 → 09:50:40 之前无任何存储写入 → 首个写入 09:50:40.99（dsh-context 的 price-book，appReady 之后 ~2s，其网络拉取实测 0.3–1.5s）→ 09:50:42 起 GUI 资源加载。即 `boot()` 本身约 30s。

## 机制（app.asar 内源码）

- `@deepseek-ai/dsh-session-persistence-jsonl` 的 `listArtifacts()` 对每个会话执行 `stat` + `readGenerationHeader()` → `readFirstZstdLine()`（首行 zstd 解压 + JSON.parse + 身份校验）；列表头缓存 `listedHeaders` 只存在于进程内存，不持久化 → 每次启动全量重扫。
- 启动等待链：`@deepseek-ai/dsh/profile-boot` 的 `await boot(...)` → `@deepseek-ai/dsh-app-boot` 的 `boot()` 内 `await ctx.loader.await()` → 之后才 `appReady.commit()`。会话目录扫描在启动关键路径上。

## 已排除

- 本插件挂载期探测：宿主侧实测 `wsl.exe -l -q` 0.18s、distro 探测 0.23s，暖机合计 ~0.5s。冷 boot 场景的叠加已由本仓库 Unreleased 变更消除（`wsl-shell-env` 预热改 running-gated fire-and-forget；`wsl-preflight` 加载期只探测已运行发行版）。
- 系统代理（127.0.0.1:7897 存活，经代理 0.5s）；启动期不运行 pnpm install；client-modules 读预构建产物；会话格式迁移懒加载；session_projcache 无影响。
- dsh-context 的 backfill 与网络拉取在 appReady 之后（~2–4s），非 boot 主因。

## 建议（已随讨论投递）

1. 持久化会话列表头缓存，按 `(path, fileRevision)` 键控（mtime/size identity 机制已存在），变更时失效；启动只读缓存 + 增量扫描。
2. 或让会话目录懒加载/并行化：appReady 不等待全量会话列表。

## 对本插件的影响

无代码依赖；本插件的启动路径优化独立成立。用户侧的即时缓解是归档旧会话（移出 `~/.dsh/sessions`），属用户数据操作，须用户确认后执行。
