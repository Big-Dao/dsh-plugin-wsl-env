# 发布包：两篇文章 + 各渠道贴文

这个文件是「发帖子」的素材库：每篇文章的可发布正文、每个渠道的标题/正文/图片顺序、
以及带 `ref` 的链接。发布时只复制对应一节，不要改链接里的 `ref`（E2 靠它对账）。

发布状态（2026-12-08；两行顶帖更新于 2026-12-20）：

| 渠道 | 状态 | 说明 |
|---|---|---|
| 上游 Discussions #8644 顶帖 | ✅ 已更新 2026-12-20 | 刷新到 0.39.2：DSH 下限改为 `>=0.3.0-rc.1`，补桌面安装路径与 bubblewrap 一步，v0.14.0 的验证段标为当时记录并新增 0.39.2 现状，新增近况段落，读回一致 |
| 上游 Discussions #11251 顶帖 | ✅ 已更新 2026-12-20 | 中英同步刷新到 0.39.2：各加一行 DSH 下限，更新三条卖点，新增近况段落，最新版改为 v0.39.2，读回一致 |
| 仓库 `docs/articles/` | ✅ 已发布 | 三篇正文（中英成对），GitHub 可直接读 |
| 本仓库 Discussions 公告 | ✅ 已发 | [0.35.0 + 两篇文章 + 录屏](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/146) |
| 掘金 | ✅ 已发布 2026-12-08 | [把 DSH 的执行世界搬进 WSL：三类真实故障，和我为此写的插件](https://juejin.cn/post/7716749492294565922?ref=juejin) · 分类「开发工具」· 标签 人工智能 / 命令行 · 掘金没有 `WSL`、`PowerShell` 标签（API 返回空） |
| 知乎 | ⏳ 待登录 | 同一窗口已开登录页，`z_c0` 尚未出现；登录后我发「想法」（标题 + 社交图 + 摘要 + `?ref=zhihu` 链接） |
| B站 / V2EX | ⏳ 待账号 | 文本见下 |
| Reddit / HN / X | ⏳ 待发 | 需要账号，文本见下 |

---

## 文章一（中文）：为什么你的 AI 在 Windows 上写脚本老是报错

正文：[`why-posix-shell.zh.md`](why-posix-shell.zh.md)（约 2,600 字，含对比图与录屏 GIF）

### 掘金

- 标题：为什么你的 AI 在 Windows 上写脚本老是报错：它学的是 bash，不是 PowerShell
- 分类：后端 / 编辑器与 IDE / 工具
- 标签：`AI`、`WSL`、`PowerShell`、`bash`、`DeepSeek`
- 封面：`docs/screenshots/social/social-16x9.zh.png`
- 正文：文章一全文；末尾链接改为 `...?ref=juejin`

### 知乎（回答）

挂在「在 Windows 上用 AI 写代码，有哪些坑？」「WSL 和虚拟机有什么区别？」一类问题上，
开头直接给结论，再展开：

> 一句话：模型在 PowerShell 里写 POSIX 命令，错的不是模型，是我们把它放到了错误的 shell 里。
>
> 它写 `cp src/*.py dist/` 不是乱写——它见过的示例、CI 脚本、Dockerfile 绝大多数是 POSIX。
> PowerShell 里 `cp` 是 `Copy-Item` 的别名，`rm` 有回收站语义，`$?` 与 `$LASTEXITCODE` 都不是一回事，
> 这类「像但不完全一样」的错误最难修。
>
> 正解不是让它学 PowerShell，而是把执行环境换到它已经会的那个 shell：项目放 WSL 2，
> 但别从 Windows 用 `\\wsl.localhost\...` 直接开——9p 共享会让小文件批量操作很慢，
> 而且 Windows 沙箱到不了 WSL。我用一个插件解决这层（开源、MIT）：界面留 Windows，
> 命令/文件/终端进发行版，受限命令走发行版内的 bubblewrap。
> 细节和实测数据见：https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=zhihu

### B 站

- 标题：给你的 AI 换个 shell：Windows 上让 DSH 在 WSL 里跑命令
- 简介：GIF 的那几帧 + 「三分钟试一下」；简介首行放 `?ref=bilibili` 链接
- 投稿分区：科技 → 计算机技术
- 素材：`docs/screenshots/demo.zh.mp4`（18.5 s，可循环播放两遍配旁白）

### V2EX（分享创造）

- 标题：做了一个插件，让 Windows 上的 AI coding agent 在 WSL 里跑命令（而不是 PowerShell）
- 节点：分享创造
- 正文（简版）：

> 背景：在 Windows 上用 coding agent 开发 WSL 项目时，命令落在 PowerShell，而模型学的是
> POSIX shell，`cp`/`rm`/`ls` 这类命令的语义差异会不断制造失败；就算把项目换成
> `\\wsl.localhost\...` 打开，9p 共享和「Windows 沙箱到不了 WSL」又各是一个坑。
>
> 这个插件把 `ctx.shell`/`ctx.fs`/`ctx.subprocess` 三个 seam 换成发行版内的实现：命令走登录 shell，
> 文件走常驻 agent 直读 ext4（`stat` p95 2.7 ms），受限命令在发行版内跑 bubblewrap + systemd
> 会话 scope，缺 bwrap 时失败关闭；发行版里不放服务、不开端口。
>
> 有录屏和实测：https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=v2ex
> 已知边界也都写在 LIMITATIONS 里（interop 在 partial 之外、非 systemd 发行版会降级）。
> 欢迎拍砖，尤其是非 Ubuntu 发行版下的实测结果。

---

## 文章二（英文）：Moving the sandbox inside the distro

正文：[`moving-the-sandbox-inside-the-distro.md`](moving-the-sandbox-inside-the-distro.md)

### dev.to

- Title: Moving the sandbox inside the distro: confining WSL commands from a Windows coding agent
- Tags: `wsl`, `security`, `ai`, `windows`
- Cover: `docs/screenshots/social/social-16x9.en.png`
- 末尾链接改 `...?ref=devto`

### Reddit（r/bashonubuntuonwindows）

- Title: Moving the sandbox inside the distro — confining commands a Windows agent runs in WSL 2
- Body: 文章二的前三节 + 「Try it」段；链接 `?ref=reddit`
- 注意：先在该版块潜水互动，别一上来就贴链接；正文以「我们在做 X，遇到的问题与取舍」为主

### Hacker News（Show HN）

- Title: Show HN: Run a Windows coding agent's commands inside WSL 2, sandboxed
- 首段先讲取舍（不是「又一个插件」）：

> A Windows desktop agent that develops in WSL 2 has to choose between "commands can reach
> WSL" and "commands have a boundary" — the Windows restricted token fails `wsl.exe` with
> `Wsl/E_ACCESSDENIED`. We moved the boundary inside the distro: commands run as the login
> shell under bubblewrap in a systemd user scope, fail closed without bwrap, and the file
> tools apply the same policy. `enforcement: partial` is stated, with the gaps listed.

- 链接 `?ref=hn`

### X

- 一条推文：GIF + 「The model learned bash, not PowerShell. This plugin runs DSH's
  commands inside WSL — sandboxed, no ports.」+ `?ref=x`

---

## 文章三（性能）：9p 到底慢在哪

正文：中文 [`9p-vs-ext4.zh.md`](9p-vs-ext4.zh.md) · 英文 [`9p-vs-ext4.md`](9p-vs-ext4.md)
（本机实测：200 个小文件 9p 顺序读 3.7–4.5 s vs 发行版内一次读完 0.38–0.64 s）

### 掘金 / 知乎

- 标题：9p 到底慢在哪：把 WSL 目录挂进 Windows 侧的量测记录
- 标签：`WSL`、`性能优化`、`Windows`、`文件系统`
- 正文：文章三全文；链接 `?ref=juejin` / `?ref=zhihu`
- 配图：`docs/screenshots/social/social-1x1.zh.png`（或文章内表格截图）

### dev.to / Reddit

- Title: Where 9p actually costs you: measuring WSL file I/O from Windows
- Tags: `wsl`, `performance`, `windows`, `filesystem`
- 链接 `?ref=devto` / `?ref=reddit`

### Hacker News

- Title: Where 9p actually costs you: measuring WSL file I/O from Windows
- 适合作为普通链接提交（不是 Show HN）——它是一篇测量记录，不是产品发布

---

## 别忘了

- 每个渠道的链接都要带 `?ref=`，否则月度归因对不上（E2）。
- 发布后把渠道、日期、链接补进上面那张状态表，作为 E3 复盘的输入。
- 同一内容不要在两处同一时间重复贴（Reddit/HN 会判定为刷屏）。
