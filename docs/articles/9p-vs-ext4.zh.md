# 9p 到底慢在哪：把 WSL 目录挂进 Windows 侧的量测记录

> 结论先行：**列目录不慢，逐文件读才慢。** 在这台机器上，从 Windows 通过
> `\\wsl.localhost\...` 顺序读 200 个小文件要 3.7–4.5 秒（每个约 19–22 ms），
> 而在发行版内一次性读完同样的文件是 0.38–0.64 秒。差的不是磁盘，是**每个文件一次
> VM 边界往返**。

这篇文章只做三件事：给方法、给数字、说清这些数字不能推出什么。

## 一、测量方法

同一台机器（Windows 11 + WSL 2 Ubuntu，x86_64），同一批文件：200 个文本文件，
每个 200 行，共约 800 KiB，放在发行版的 ext4 上。

**A. 9p 路径**（Windows 侧直接读 UNC）：

```powershell
$unc = "\\wsl.localhost\ubuntu\home\andy\...\bench"
# 列目录
Measure-Command { Get-ChildItem -LiteralPath $unc -File | Out-Null }
# 逐个读
$files = Get-ChildItem -LiteralPath $unc -File
Measure-Command { foreach ($f in $files) { Get-Content -LiteralPath $f.FullName -Raw | Out-Null } }
```

**B. 发行版路径**（一次 `wsl.exe` 调用，进程内读完）：

```powershell
Measure-Command { & wsl.exe -d ubuntu --exec sh -c 'cat /home/andy/.../bench/*.txt' | Out-Null }
```

每项跑 3–5 次，取区间；第一次运行单独记录（冷缓存）。

## 二、数字

| 操作 | 9p（Windows 侧） | 发行版内（一次调用） |
|---|---|---|
| 列 200 个文件 | 10.3–10.7 ms（冷 135 ms） | — |
| 顺序读 200 个小文件 | **3,732–4,524 ms**（19–22 ms/文件） | **380–636 ms**（含进程启动） |
| 首次冷读 200 个文件 | 10,170 ms | — |

对照仓库里既有的 agent 实测（[PERFORMANCE.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/PERFORMANCE.md)）：

| 场景 | 数值 | 来源 |
|---|---|---|
| 16 并发共享读（常驻原生 agent） | **2.4–4.1 ms/次** | ADR 0002，A7 之后 |
| 单次文件操作（含宿主往返） | p95 ≈ 22 ms | ROADMAP-1.0 指标节 |
| `listDir` | p95 5.1 ms | `probe:gui-preview`，20 次 |

也就是说：**9p 的单次读成本（19–22 ms）和插件 agent 的单次往返（p95 22 ms）在同一量级，
但插件把多个请求批在一帧里，16 路并发时每次只要 2.4–4.1 ms**——这才是 200 个文件从
「4 秒」变成「几十毫秒」的原因。

## 三、时间去哪了

1. **每个文件一次边界往返。** 打开、读、关闭各自过一次 9p；小文件多的时候，
   固定成本主导，文件大小反而不重要。
2. **`wsl.exe` 不是替代品。** 一次 `wsl.exe` 调用自带约 270–350 ms 的进程启动成本
   （上表 `ls` 那行就是这个量级），所以「用一条 `wsl.exe cat` 读一批」只在批量足够大时划算，
   逐次调用会更慢。
3. **缓存只帮热文件。** 上表冷读 10.2 秒、热读 3.7 秒，说明系统缓存能救一部分，
   但第一次打开文件树、第一次 `git status` 这类「冷且多」的场景救不了。
4. **写路径同构。** 读的问题在写上同样存在；而且 9p 上的符号链接、权限位不忠实，
   这属于正确性问题，不是性能问题。

## 四、插件怎么避开

一句话：**把读操作搬进发行版，并且常驻**。

- 常驻的静态 musl agent 通过一条 stdio 管道服务文件操作，`resolve`/`listDir`/`stat`/`readText`
  都在发行版内完成，读的是 ext4，不经 9p；
- 多个请求批在一帧里（A7 的共享读 agent），16 并发 2.4–4.1 ms；
- 路径路由把 `\\wsl.localhost\...` 与盘符路径分别交给发行版后端与宿主后端，
  GUI 文件树、预览、模型的文件工具都走同一条路；
- 命令走发行版登录 shell，终端在发行版内打开——同一套执行世界。

## 五、这些数字不能推出什么

- **不能推别的机器。** 绝对值和 CPU、杀软、`/mnt` 挂载方式都有关；比例和「冷/热」
  差异才是可迁移的部分。
- **不能推 git 的全部开销。** `git status` 里既有文件读，也有进程与索引；插件把
  快照调用从 ~232 ms 降到 ~1.6 ms 指的是文件侧那一段，不是整个命令的墙钟。
- **不能推「9p 一无是处」。** 少量大文件、一次性拷贝，9p 完全够用；它的问题是
  「小文件 × 多次」这个模式。
- **不能推插件的沙箱更强。** 性能与隔离是两件事，隔离的边界见
  [LIMITATIONS](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/LIMITATIONS.zh.md)。

## 六、复现

把上面的 PowerShell 片段存成 `.ps1` 就能跑；文件生成用 30 行 Python 或直接
`for f in $(seq 200); do seq 1 200 > f$f.txt; done`。如果你得到完全不同的绝对值，
那很正常——把冷读和热读分开记，再看「每文件毫秒数」这个比值。

如果你在自己的机器上量出更有意思的模式（比如某种杀软下 9p 特别慢），欢迎到
[Discussions](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/142) 贴数据；
这个插件也欢迎一个 [Star](https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=article3)。
