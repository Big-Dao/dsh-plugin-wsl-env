# 把 DSH 的执行世界搬进 WSL：三类真实故障，和我为此写的插件

先说清立场：**这个插件是我写的**，MIT，开源，装在 DSH 桌面应用里就能用。我写它不是因为「又一个工具很有趣」，而是因为在 Windows 上做 WSL 项目时，我连续踩了三个坑，每一个都能让任务失败，而且都不是模型的错。

这篇文章把三个故障、证据、改法全部摊开。你读完能自己判断：这插件值不值得装。

对比图（在 GitHub 打开）：[同一个 `cp` 命令——左边 PowerShell 报错，右边 bash 一次跑通](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/screenshots/social/social-16x9.zh.png)

## 故障一：模型写的是 bash，跑它的是 PowerShell

让它把 `src/` 下的 Python 文件复制到 `dist/`：

```sh
cp src/*.py dist/
```

发行版里一行完事。Windows 的 PowerShell 里：

```
cp : 无法将“cp”识别为 cmdlet、函数、脚本文件或可运行程序的名称。
```

它不是乱写。模型见过的示例、CI 脚本、Dockerfile、答案页面，绝大多数是 POSIX shell。而 PowerShell 里 `cp` 是 `Copy-Item` 的别名、`rm` 有回收站语义、`$?` 和 `$LASTEXITCODE` 不是一回事、重定向编码另有一套。**「像但不完全一样」是最难修的形态**，因为报错经常指向别处。

我在会话里观察到的模式很固定：一次任务里 3–5 条命令，至少一条要因 shell 差异重试；重试时模型开始自己「翻译」——查 `PATH`、换成 `Get-ChildItem`、把引号改一遍——翻译层本身就是新的失败来源。

## 故障二：`\\wsl.localhost\...` 的每个文件一次往返

就算把目录从 Windows 直接打开，第二个坑在文件系统。我在同一台机器上量了 200 个 200 行的小文件：

| 操作 | 9p（Windows 侧 `Get-Content`） | 发行版内一次 `cat` |
|---|---|---|
| 列 200 个文件 | 10.3–10.7 ms（冷 135 ms） | — |
| 顺序读 200 个 | **3,732–4,524 ms**（19–22 ms/个） | **380–636 ms** |
| 首次冷读 | 10,170 ms | — |

复现只要三行（PowerShell）：

```powershell
$unc = "\\wsl.localhost\ubuntu\home\you\bench"
Measure-Command { Get-ChildItem -LiteralPath $unc -File | Out-Null }
$files = Get-ChildItem -LiteralPath $unc -File
Measure-Command { foreach ($f in $files) { Get-Content -LiteralPath $f.FullName -Raw | Out-Null } }
```

生成 200 个文件：`for f in $(seq 200); do seq 1 200 > f$f.txt; done`。

结论：**列目录不慢，逐文件读才慢**。9p 的成本是「每个文件一次 VM 边界往返」，文件多大几乎无关。文件树、`git status`、搜索这类「小文件 × 多次」的操作正好全中。顺手一提，9p 上符号链接和权限位也不忠实——那是正确性问题，不是性能问题。

## 故障三：沙箱够不到 WSL

DSH 在 Windows 上的沙箱用受限令牌跑命令。这个令牌到不了 WSL：`wsl.exe` 直接返回 `Wsl/E_ACCESSDENIED`。于是只有两个选择——命令能进发行版，或者命令有边界。二选一，都让人难受。

## 我的改法：换掉三个 seam，把执行世界整体搬进去

DSH 的 shell、文件、终端都是可替换的 seam。插件做的就是把它们全部指向发行版，界面留在 Windows：

**命令 → 发行版登录 shell。** 不是「把命令翻译成 `wsl.exe -- bash -c`」，而是让会话的 `cwd` 与 shell 状态连续，`nvm`、`pyenv`、`cargo` 的初始化脚本直接生效。

**文件 → 常驻 agent 直读 ext4。** 一个静态 musl 二进制通过 stdio 管道服务文件操作，请求批在一帧里。同一台机器的实测：`stat` p95 **2.7 ms**、`listDir` p95 **5.1 ms**、16 并发读 **2.4–4.1 ms/次**，Git 快照调用 ~232 ms → **~1.6 ms**。这就是上面那张表的另一半：200 个文件从 4 秒变成几十毫秒。

**受限命令 → 发行版内的 bubblewrap + systemd 会话 scope。** 参数大致是这样，你可以照着核对：

```
wsl.exe -d <distro> --cd <dir> --exec bwrap \
  --ro-bind / / --dev /dev --proc /proc --die-with-parent --new-session \
  --tmpfs /tmp --bind <workspace> <workspace> \
  -- <login shell> -lc "<command>"
```

三条行为上的承诺：

- **缺 `bwrap` 就失败关闭**，报 `SANDBOX_UNAVAILABLE` 并给出补救命令，绝不静默降级成无沙箱运行；
- `denyReads` 按路径遮蔽 `~/.ssh`、`~/.aws`、`.env`，并且只在该遮蔽的 interop 与 socket 隔离真的成立时才宣称；不成立会明说；
- 对外契约写的是 `enforcement: partial`，缺口逐条列在 LIMITATIONS 里——interop、`automount.root` 改动、check-to-use 竞态，一个不藏。

装完的第一次体检：

```powershell
npx -y dsh-plugin-wsl-env        # 10 秒预检：WSL 2、bubblewrap、systemd
```

它输出一份 JSON，`ready` 还是 `blocked`、卡在哪一项、补哪条命令，都在里面。

## 省下的时间从哪来

不是「命令快了几毫秒」，而是**失败率**。同一条 `cp`，以前要一次报错、一次改写成 `Copy-Item`、一次发现 `rm` 语义不对；现在直接跑。文件树和 `git status` 也不再需要「等一会儿」。

这是我给它写的本地实测数字，不是空口：

| 场景 | 结果 |
|---|---|
| 200 小文件顺序读 | 9p：3.7–4.5 s；插件：数十毫秒 |
| `stat` / `listDir` p95 | 2.7 ms / 5.1 ms |
| Git 快照调用 | ~232 ms → ~1.6 ms |

## 什么时候别用它

我的判断标准很具体，你可以直接对号入座：

- **你的项目不在 WSL 里**，只是偶尔从 Windows 跑个 Linux 命令——用不着，多一层映射反而麻烦；
- **你在用非 systemd 的发行版**，会话级 scope 不可用，会退化成按命令隔离，能用但没有「后台服务跨命令存活」；
- **你需要从发行版里调用 Windows 程序**（`cmd.exe`、PowerShell 脚本），interop 在 `partial` 之外，别指望有边界；
- **aarch64 的 WSL**：有构建与 qemu 验证，但没有物理机实测，我不敢替你保证。

其余情况——WSL 里放着项目、模型在写 shell、希望命令有边界——这个插件就是为这三种故障写的。

## 装法

```powershell
npx -y dsh-plugin-wsl-env                     # 先看预检
dsh plugin --profile web add dsh-plugin-wsl-env
```

注意一条硬要求：`engines.dsh` 是 `>= 0.2.3-alpha.3`，而目前公开桌面安装包和 npm `latest` 都还是 `0.2.2-rc.5`，会以 `incompatible-version` 直接拒绝。要么装 alpha 通道（`npm i -g @deepseek-ai/dsh@alpha`），要么等上游的稳定版追上——这条我写进了 README 的前置条件表，没藏在脚注里。

- 仓库：https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=juejin
- 22 秒真实录屏：[demo.zh.gif](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/screenshots/demo.zh.gif)
- 有问题按[置顶帖](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/142)附 `--bundle doctor.json`，一般一次往返能定位

如果它替你省下了几次 PowerShell 报错，[点个 Star](https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=juejin) 让更多人看见；觉得哪里说得不对，评论区直接拍。
