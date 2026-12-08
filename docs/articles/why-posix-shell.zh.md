# 为什么你的 AI 在 Windows 上写脚本老是报错：它学的是 bash，不是 PowerShell

> 一句话：模型在 PowerShell 里写 POSIX 命令，错的不是模型，是我们把它放到了错误的 shell 里。
> 这篇文章讲清三层错配、为什么「进 WSL 开发」是对的方向，以及为什么只把目录挂进 WSL 还不够。

![AI 在 Windows 上写脚本总出错：左边 PowerShell 报错，右边 bash 一次跑通](../screenshots/social/social-16x9.zh.png)

## 一、同一个任务，两种 shell

让它把 `src/` 下的 Python 文件复制到 `dist/`，它写：

```sh
cp src/*.py dist/
```

在发行版里这是一行就完的事。在 Windows 的 PowerShell 里：

```
cp : 无法将“cp”识别为 cmdlet、函数、脚本文件或可运行程序的名称。
```

它没有「写错语法」，它写的是自己最熟悉的语言。模型见过的示例、CI 脚本、Dockerfile、
Stack Overflow 答案，绝大多数是 POSIX shell；`bash`、`grep`、`sed`、`find -printf`
是它的第一反应。

## 二、三层错配，每一层都会单独让任务失败

### 1. 语法先验

PowerShell 与 POSIX shell 在斜杠与反斜杠、引号与转义、管道、环境变量、退出码、
路径分隔符上处处不同。更麻烦的是**看起来相似但语义不同**的部分：`cp` 在 PowerShell
里是 `Copy-Item` 的别名，`rm` 有回收站语义，`>` 的编码与环境、`$?` 与 `$LASTEXITCODE`
都不是一回事。这类「像但不完全一样」的错误最难修，因为报错信息常常指向别处。

### 2. 工具链

`nvm`、`rbenv`、`pyenv`、`cargo`、`uv`、GNU `rg`——这些工具的第一等公民是 Linux。
在 Windows 上它们要么是移植版，要么根本不装；项目脚本里那句 `source ~/.nvm/nvm.sh`
在 PowerShell 里无从谈起。于是模型需要在每次调用前做一层翻译：查 `PATH`、换命令、
换引号——这层翻译本身就是新的失败来源。

### 3. 环境漂移

Windows 侧的 PowerShell 版本、执行策略、`PATH`、已装工具因人而异；Linux 环境更容易
复现，也更容易容器化。你的机器能跑通，同事的机器不一定。

三层叠加的结果是：更多失败的命令、更多重试、更多时间花在语法而不是任务上。

## 三、所以「在 WSL 里开发」是对的方向，但还有第二个坑

把项目放进 WSL 2，上面三层一次性解决：登录 shell 是 POSIX、工具链是 Linux 的、
环境可复现。这是对的。

但如果你从 Windows 侧的桌面应用直接打开 `\\wsl.localhost\ubuntu\...`，会撞上第二个坑：
**9p 共享**。每一次跨边界的文件读写都要过一层协议转换，小文件多的时候尤其明显；
符号链接、权限位在共享层上也不再忠实。搜索、文件树、`git status` 这类「小文件批量读」
的操作会把延迟放大得很直观。

更隐蔽的是安全：Windows 沙箱的受限令牌到不了 WSL（`wsl.exe` 会返回
`Wsl/E_ACCESSDENIED`），所以「能在 WSL 里跑」和「命令有边界」经常只能二选一。

## 四、把执行世界整个搬进发行版

[dsh-plugin-wsl-env](https://github.com/Big-Dao/dsh-plugin-wsl-env) 做的事可以一句话说完：
**界面留在 Windows，命令、文件、搜索、终端全部进发行版，中间只有一条 `wsl.exe` 的 stdio 管道。**

- **命令**：`ctx.shell` 走发行版的登录 shell（`nvm`/`cargo`/`pyenv` 直接生效），
  不是「把命令翻译成 `wsl.exe -- bash -c`」——`cwd` 与 shell 状态是连续的。
- **文件**：常驻的静态 musl agent 直读 ext4。实测 `stat` p95 2.7 ms、`listDir` 5.1 ms、
  16 并发读 2.4–4.1 ms，Git 快照调用从 ~232 ms 降到 ~1.6 ms。
- **沙箱**：命令在发行版内的 `bubblewrap` + `systemd` 会话 scope 里跑，
  支持 `denyReads`（隐藏 `~/.ssh`、`.env`）、`networkIsolation`；缺 `bwrap` 时
  **失败关闭**，不降级为无沙箱。它诚实标注 `enforcement: partial`。
- **零安装**：发行版里不放服务、不开监听端口、不留 `~/.vscode-server`。

![打开 WSL 目录、让模型跑一条命令，轨迹里就是 bash 工具调用](../screenshots/demo.zh.gif)

上面这段是真实录屏：打开 WSL 目录 → 选模型 → 让它跑 `uname -sr && pwd` →
在**轨迹**里能看到原始工具调用是 `bash`，返回值是
`Linux 6.18.58.1-microsoft-standard-WSL2` 与一个 `/home/...` 路径。

## 五、它不解决什么

诚实比宣传重要：

- Linux 上的工具链问题它不解决，它只是把问题放回了正确的环境；
- 与 Windows 的互操作（从发行版里调 `cmd.exe`）仍在 `enforcement: partial` 之外；
- 非 systemd 的发行版会退回按命令隔离，功能可用但会话级 scope 不可用；
- aarch64 有构建与 qemu 验证，但没有物理 aarch64 WSL 的实测。

这些边界都写在 [LIMITATIONS](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/LIMITATIONS.zh.md) 里。

## 六、三分钟试一下

不需要克隆仓库，WSL 里也不需要装 Node.js：

```powershell
npx -y dsh-plugin-wsl-env
```

这是 10 秒预检：WSL 2、`bubblewrap`、`systemd` 是否就绪。然后在 DSH 的
**Plugins** 页安装 `dsh-plugin-wsl-env`，打开任意发行版内的目录即可——会话会自动
切到 WSL 模式。装完的第一次体检可以跑 `/wsl-doctor`，它会逐项告诉你是 ready 还是
blocked、以及补救命令。

如果它帮你省下了几个 PowerShell 报错，[点个 Star](https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=article1) 能让更多人找到它；
遇到问题，按[置顶帖](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/142)里的方式
附一份 `--bundle doctor.json` 的环境报告，通常一次往返就能定位。
