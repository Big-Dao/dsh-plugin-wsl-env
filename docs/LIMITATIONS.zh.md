# 限制与不承诺

[English](LIMITATIONS.md)

本文记录插件刻意不支持或受平台限制的行为边界。所有条款均属于已明确的设计决策；每一条均给出具体原因与对应处理建议，底层推导见 [ARCHITECTURE.zh.md](ARCHITECTURE.zh.md)。

## 文件系统 substrate（`wsl-fs`）

仅保留单一 substrate：发行版内部常驻 agent（直接基于发行版 ext4 执行）。早期 Windows 侧共享后端及其 `substrate` 配置键已彻底移除，被路由至 WSL 的操作绝不退回 9p 共享。

- **新建文件默认权限为 `0600`**：覆盖写入与编辑沿用原权限位；若新文件需要可执行权限，请手动执行 `chmod`。
- **agent 不可用时采用 fail closed**：文件操作直接返回 `FS_IO_ERROR` 并指明原因与恢复方式，不降级到 9p 回退路径。单次进程死亡会消耗一次即时重建额度，耗尽后按 `2 / 4 / 8 s` 退避重试 3 次，第 4 次死亡后不再恢复直至重启应用。
- **native agent 仅凭明确证据降级并定期重探**：共享读取 agent 按 `(transport, distro)` 复用单实例，session runtime 按会话保持独立实例，按策略受限写入驻留则按完整 `bwrap` 挂载策略各自独立记账，均各自拥有重建预算。仅当一次启动中原生入口失败而紧接着同一实例上的 shell 入口成功启动时，后续调用才临时切换为 shell agent，并在 5 分钟后重新尝试原生后端；若发行版自身不可达导致两条路径同时失败，不计入原生失败；准备阶段（复制、校验、权限检测）出错不会缓存为永久结论（严格 `native` 模式下受限写入驻留在降级/怀疑期内拒绝回退 shell，原生恢复成功即解除）。
- **变更守卫并非原子 Compare-And-Swap**：新建采用不覆盖的硬链接发布，覆盖写入在 `rename` 前复核版本号，不匹配时返回 `FS_STALE_VERSION`；但在最后一次版本校验与 `rename` 之间的极窄窗口内发生的外部修改仍可能被覆盖。
- **取消写入的结果未定义**：被中断或超时的写操作可能在发行版留下未完成状态，重试前请先检查目标文件内容。
- **写入与删除的持久性依托目录 `fsync`**：暂存文件写入后均先执行文件内容落盘，`write` / `move` / `delete` 完成后，shell agent（`sync -d`）与 native agent（`sync_dir` 目录 `sync_all`）都会对父目录尽力执行 `fsync`；不支持目录 `fsync` 的文件系统或缺少 `-d` 的精简工具链将静默降级。
- **shell agent 依赖 GNU 工具链**：需要 coreutils、GNU `find`（支持 `-printf`）、`realpath`、`od` 与 GNU `dd`（支持 `iflag` 用于常规文件非阻塞读取）。精简 BusyBox 系统（如未装 `findutils` 的 Alpine）在切换至 shell agent 时会在列举与读取上报错；`auto` 默认选用的原生二进制无此依赖（受限 native 驻留的启动检查也只核对工作区物理目录，不要求 `base64` / `sha256sum`，但首次落地原生缓存的一次性复制脚本仍在沙箱外使用 `sh` 与 `sha256sum`）。除显式 `agentBackend: shell` 外，`auto` 在原生准备/启动失败或原生缓存路径被 `denyReads` / `/mnt` 遮蔽而回退到 shell 时，同样依赖这套 GNU 工具底线。

- **含反斜杠的 Linux 文件名无法寻址**：反斜杠作为 UNC 路径分隔符，形如 `a\b.ts` 在坐标往返后会被解读为 `a/b.ts`，唯一解决办法是修改文件名避免使用反斜杠。
- **文件名不是合法 UTF-8 的 Linux 条目无法寻址**：目录列表与 realpath 结果经宿主按 UTF-8 文本传递，非法字节在回送前即被替换，后续操作一律 `notfound`。协议本身是字节透明的（base64），限制在宿主字符串层与 UNC 坐标系，两种驻留 agent 表现一致。在发行版内重命名该文件（如 `mv $'bad\xffname' goodname`）即可恢复可达。
- **受限写入运行在独立的 `bwrap` 常驻 agent 中**：由内核强制拦截工作区外写入（返回 `FS_SANDBOX_DENIED`）。开启此保护需依赖 `bubblewrap`，策略切换需拉起对应常驻进程；授予 `/tmp` 或 `/dev/shm` 的写入均落在发行版真实临时目录中。默认 `agentBackend: auto` 下受限写入驻留在 `bwrap` 内运行静态 musl 原生二进制（`native` 在无法准备原生入口或被遮蔽时显式拒绝；`shell` 强制 shell 脚本），两个入口共享完全相同的 `bwrap` 挂载表。
- **`glob` / `grep` 直接调用发行版自带 `rg`**：缺少 `rg` 时显式以退出码 127 报错并给出安装指引，绝不静默降级为不遵守 `.gitignore` 的 `grep`；工作目录缺失返回 `rg` 退出码 2（区分于“无匹配”的 `1`）。命令与 agent 继承 `wsl.exe` 默认 `PATH`，因此 `~/.local/bin` 等用户级安装通常不在默认 `PATH` 上，建议装至系统路径或配置 `PATH`。安装参考：`wsl.exe -d <distro> -u root -- sh -c "apt-get update -qq && apt-get install -y --no-install-recommends bubblewrap git ripgrep inotify-tools"`（注：`--install` 仅在缺少 `bubblewrap` 时执行装包）。**Layer B（execution host）例外**：`environment-wsl` 为守护进程另行探测 `rg` 并要求版本 >= 14.0.0，缺失或过旧时默认从 npm registry 自动安装上游固定的 `@vscode/ripgrep` 1.18.0 到 `~/.cache/dsh-wsl/environment/ripgrep/`（SHA-512 SRI 与可执行文件 SHA-256 校验，`bootstrapRipgrep: false` 可禁用，`ripgrepSource` 可换镜像；显式绝对路径 `ripgrepPath` 无效时直接报错，自动引导失败则守护进程不带 `--ripgrep` 优雅降级）；该行为不改变 Layer A 直接调用发行版 `rg`。详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md)。
- **`watch()` 提供粗粒度失效而非逐文件事件**：Layer A 条件允许时使用 0.5 秒合并的递归 `inotify`，否则退回 `find -newer` 轮询（轮询会遗漏保持既有 `mtime` 的就地覆盖如 `cp -p` 或旧时间戳解压）；单文件目标监视 `mtime:size`。Layer B 占位工作区优先通过按发行版复用的发行版内 Node `fs.watch` 事件中心监听目录直接子项或文件父目录（突发合并、零稳态 daemon RPC，不依赖 `inotify-tools`，且受限 `denyReads` 下直接或符号链接目标命中时以 `FS_READ_DENIED` 拒绝），不可用时自动回退为单 RPC 自适应退避轮询（1s–5s，错误退避 2s–15s）。从 Windows 侧对 9p 共享监听仍不受支持。
- **按命令隔离时命令与写入工具的 `/tmp` 隔离**：当 `sessionSandbox: false` 或 `sessionSandbox: auto` 回退到按命令沙箱时，命令所见 `/tmp` 为私有 `tmpfs` 而写入工具使用发行版真实 `/tmp`，跨端共享临时文件应放入工作区；当会话 runtime（systemd scope）启用时两者共享同一发行版真实临时区，无此分裂。
- **发行版内须存在 `/dev/shm`**：会话 runtime 与受限写入均绑定挂载真实 `/dev/shm` 使写工具产物对后续读取可见，缺失挂载源会导致 `bwrap` 启动失败（标准 WSL 发行版自带，极简镜像须手动挂载 tmpfs）。
- **发行版内须存在 `/var/tmp`，受限 profile 会把它当临时区挂载**：`workspace-write` 下 `/var/tmp` 与 `/tmp` 同样挂载（真实绑定或私有 tmpfs），这样登录 shell 导出的 `TMPDIR=/var/tmp` 在沙箱内可写且仍受隔离，不会撞上只读根的 `EROFS`。缺失挂载点同样会导致 `bwrap` 启动失败（标准 WSL 发行版自带）。这是挂载级的处理：profile 不改写 `TMPDIR` 变量，所以 `-lc` 登录 shell 重新 source 用户配置也无法撤销它。
- **`editText` 会将整个待编辑文件读入内存处理**。
- **发行版在请求在途期间重启或宕机** 会直接消耗当前常驻 agent 的唯一一次即时重建额度，若退避重试仍失败则直至重启应用才恢复。

## GUI 的 workspace-files 服务

- GUI 文件树和预览使用随包的 `workspace-files` 行，通过被路由的根文件系统
  读取 WSL 路径——这是有意不替换的（服务端单方面接管会丢掉侧边栏预览
  所依赖的浏览器 `file` 资源提供者）。
- **预期多出几轮往返**（每次 listDir/stat/分页约 4-6 次；实测 p95：
  `stat` 2.7 ms、`listDir` 5.1 ms、1 MiB 读取 63.5 ms/MiB —— 2026-10-19，
  [探针](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/test/probe/gui-preview.sh)）。
  模型自己的文件操作不受影响。
- `fs-routing` 是接缝：禁用它即可恢复宿主 9p 支撑的根文件系统。
  随包行的上限可以在 `workspace-files` 行上覆盖。

## `@` 补全

- **WSL 工作区的 `@` 引用在发行版内检索。** `file-reference-wsl` 行自 0.38.1
  （2026-12-16）起替换随包的 `file-reference-local` 服务：宿主工作区沿用上游的
  `LocalFileReferenceService`，WSL 工作区经插件路由的 `ctx.fs`（ext4 上的驻留
  agent）检索，不再从 Windows 侧走 9p 遍历（2026-10-19 在探针目录树上实测：
  9p 84.7 ms 对 ext4 1.5 ms，约 56 倍；`pnpm run probe:file-reference` 可复现）。
- **该 provider 镜像上游的索引与排序语义，而不是导入它们。** 上游仍未导出
  `FileReferenceTraversal` 接缝
  （[#10264](https://github.com/deepseek-ai/deepseek-harness/discussions/10264)），
  因此 `src/file-reference-wsl.ts` 继承 `LocalFileReferenceService`，按同一套语义
  重新实现 WSL 侧遍历（对照 `0.3.0-rc.1` 源码：目录直查实时作答、裸模糊查询
  共享一个有界索引、跳过符号链接、旧索引先作答而替换索引在光标后台重建）。
  上游改动这些内部实现不会被类型门禁发现：`test/file-reference-wsl.test.mjs`
  与 peer canary 是探测器，剩余接缝记录在
  [UPSTREAM-FILE-REFERENCE-SEAM.md](UPSTREAM-FILE-REFERENCE-SEAM.md)。
- **随包的 `file-reference-local` 行在 `cordis.patch.yml` 中已被禁用。**
  只关掉 `file-reference-wsl` 而不重新启用那一行，会话将没有任何 `@` 补全。

## 内置 skill

`preset-wsl` 与应用自带的标准模式保持同一份行集，其中 `skill-filesystem`
的 `customSkillDirs` 照搬上游，指向应用安装目录里 agent preset 包自带的
`skills` 目录。该目录在宿主上，而本 preset 的文件系统是发行版的：

- **内置 skill 经发行版的 `/mnt/<盘符>/…` 读取**：`wsl-fs` 把宿主盘符路径
  映射到发行版的挂载点，再由常驻 agent 读取（2026-11-24 实测：未打包的
  宿主目录 `resolve` 与 `listDir` 正常）。发行版把盘符挂在别处
  （`/etc/wsl.conf` 的 `automount.root`）时读不到。
- **Desktop 安装包的内置 skill 经宿主 `LocalFileSystem` 只读委托提供**：应用的 `node_modules` 打在
  `app.asar` 归档内，`/mnt/c/…/app.asar/…` 在发行版内不是目录。`wsl-fs` 对指向宿主机 `*.asar` 归档内的只读操作（`resolve`、`lstat`、`stat`、`readText`、`streamText`、`readBytes`、`readByteRange`、`listDir`）直接委托宿主 `LocalFileSystem`（Electron 原生支持读取 `.asar`），从而保留内置 `dsh-doc` 等 skill；针对 `.asar` 路径的写删改仍保持 fail-closed 拒绝。
- **用户级与项目级 skill 也经 `wsl-fs` 发现，`displayPath` 往返已对齐宿主**：上游把 `listDir` 返回的 Linux `displayPath` 用宿主的 `path.join` 拼上 `SKILL.md` 再 `resolve`，在 Windows 上得到无盘符的 `\home\…` 形式；`wsl-fs` 的 `resolve` 把这种形式读回它来源的 Linux 路径（2026-12-08 修复，此前整个 skill 根被跳过）。已知边界：上游 Chokidar 在宿主上无法 watch `\\wsl.localhost\…\.agents\skills`（`EISDIR`），会话的 skill 目录因此带「发现不完整」标记；项目级 skill 的增删靠每次查找重新发现，而不是实时 watch。读取失败的根会由 `wsl-preflight` 在会话里点名（根 + 错误码），见 CONFIGURATION「沙箱与预检」。
- **Layer B 的用户级 skill 同样取自 Windows 宿主。** 当 Layer B 会话唯一可用的机器是 WSL 执行宿主时，上游 `skill-tool` 会设置 `hostIsOnlyMachine`，`skill-filesystem` 原本从发行版 home（`/home/<发行版用户>/.dsh/skills`、`~/.agents/skills`）读取用户根，而桌面安装不会填充这些目录。新增的 `wsl-host-skills` 行注册一个附加提供者，经真实上游文件系统提供者读取 Windows 宿主用户根，并把每个候选改标为 WSL 执行宿主 handle 与 `/mnt/<盘符>/…` 路径，使唯一机器的资源检查通过。它同样依赖约定俗成的 `/mnt/<盘符>` 自动挂载；标准会话、可切换宿主会话与非 WSL 执行宿主不受影响。宿主用户 skill 根经上游 provider 监听（chokidar 监听 Windows 目录）；变更在下一次目录收集时生效——下一轮提示或下一次 skill 查找——而不是已打开的对话轮次。宿主根与发行版根同名时宿主副本胜出：它被改标为比发行版同源根低一档的 rank（399 对 400、499 对 500），注册表会为被淘汰的发行版副本记一条 warn。边界：发行版根不被监听（上游从不 watch 执行宿主上的根）；首次收集后才创建的宿主根会经上游为缺失根打开的祖先目录监听被发现；跨两个来源 `.dsh/skills` 仍优先于 `.agents/skills`。自定义 environment-wsl handle 经插件宿主注册表识别，不再只依赖 wsl- 前缀；注册表未挂载时仍回退到 `wsl-<发行版>` 约定与 confined 标记。没有 /mnt/<盘符> 映射的宿主用户根会由 wsl-preflight 在会话里点名（no-wsl-mount-mapping），provider 另记一次日志。从 UNC 路径做工作区迁移仍解析默认的 wsl-<发行版> handle，自定义 handle 不会从 UNC 路径被发现。

## 沙箱

- **根 `ctx.sandbox` 的发行版支路只覆盖能在发行版内运行的命令** —— 宿主平面的
  行（forge 的 Git 状态、worktree、终端控制器的 agent 启动、`ptc-runtime`）把
  会话工作区交给 `ctx.sandbox.confine`；插件把它包成发行版侧 `bwrap` profile，
  由根 `subprocess` 行经常驻 agent 执行，agent 不在时退回一次性
  `wsl.exe --exec`。git 可执行文件归一化为 distro 的 `git`，绝对 Linux 路径
  原样保留；只能宿主运行的程序（如 `powershell.exe`）以
  `SANDBOX_UNAVAILABLE` 拒绝并说明原因。要求实时流（`stdio` 的
  `"pipe"`/`"inherit"`）的调用方直接走一次性路径，每条命令多付约 230 ms 的
  `wsl.exe` 启动；要求独立 control 通道（`stdio.control: "pipe"`，例如
  `ptc-runtime` 的 worker 协议）的调用方被明确拒绝——`wsl.exe` 不转发额外
  文件描述符，control 管道到不了发行版内的程序，与其静默失效不如报错。git 快照的私有 index/object store 位于宿主临时目录，spawn 时
  以 `--bind` 插入 profile——只授调用方自己声明的目录，不是整个临时根；因此
  这些命令在 `workspace-write` 下可写发行版工作区、`/tmp`、`/var/tmp`、`/dev/shm` 与这份
  scratch，仍不授予 `$HOME` 下的工具链缓存（用 `writableRoots`），`enforcement`
  仍是 `partial`。终端控制器的 agent 终端送的是宿主 shell，仍会被拒绝；GUI 里
  用户自己打开的终端不走这条约束。
- **一次性回退路径只有宿主截止时间** —— `wsl.exe` 被杀时不会把 kill 传进
  发行版，因此 Linux 进程树可能比调用活得更久。长命令建议
  `agent: true` 并使用会话 runtime。
- **常驻 agent 丢失时已在途的命令不会重跑** —— 命令尚未到达常驻 agent
  （agent 已死、正在退避、握手失败）时回退到一次性 `wsl.exe`。常驻 agent
  在命令执行途中死亡时，命令可能已经生效：它以「状态未知」失败，并提示先
  检查发行版，不会在一次性路径上再执行一遍。
- **批量读取按发行版共享一个原生 agent**（16 个并发调用 2.4-4.1 ms；
  第一次调用要付出约 70 ms 的准备）。
- **aarch64 只在 CI 中于 qemu 下运行**（身边没有 Windows-on-ARM 机器——
  [COMPATIBILITY.md](COMPATIBILITY.md#scope-decisions)）。`auto` 仍会选择
  包内二进制；`native` 在准备失败时拒绝；`shell` 强制使用 shell agent。
- **托管的 cloud WSL 门禁以发行版的 root 用户跑完整探针套件** ——
  `.github/workflows/cloud-wsl-gate.yml` 以 `-u root` 执行
  `run-all-when-closed.sh`，并只为 root 开启 linger。真实部署使用普通 distro
  用户：非特权 user namespace、用户级 systemd 与 linger 是另一条路径，root
  下通过不等于普通用户下通过。普通用户路径已有一台机器的真机证据：
  2026-12-18 以普通用户 `andy` 在 DSH 沙箱之外运行，`probe:session-sandbox`
  11/11、`probe:sandbox` 42/42（记录：
  `docs/superpowers/probe-runs/2026-12-18-non-root-probes.md`）；
  该门禁本身仍不声称覆盖它（见 #88）。
- **会话 runtime（开启 `sessionSandbox: true` 时）需要 systemd 和带 linger 的 user manager** —— 否则在
  第一条命令时被拒绝并给出补救方法；随包默认 `sessionSandbox: auto` 在缺少 systemd 时自动回退至按命令 `bwrap` 隔离并报告更窄的 `sessionScope`，`false` 始终保持按命令形态。应用硬崩溃
  可能留下过期的 `dsh-wsl-*.scope`；预检会在下一个
  WSL 会话时清扫过期 scope（从不清扫其他活跃会话的）。
- **会话 runtime 随会话的 agent 释放** —— 会话的 agent 被处置（上游的
  `agent/disposed`）时，两个 provider 各自放掉该会话的引用，scope 被停止，
  其中的后台进程一并回收。实测的 Harness（≤ `0.2.2-rc.5`，历史版本线）在关闭
  会话视图时并不处置 agent，而是保留到应用退出，所以每个跑过命令的会话各有一个
  runtime；2026-12-18 对 `0.3.0-rc.4` 发布提交的源码阅读确认形态未变：宿主
  session-controller 没有 close / dispose 方法，`agent/disposed` 只在注册它的
  owner 卸载时发出，带 `stopActivity` 的归档只停止运行中的工作、不释放 agent
  （阅读而非运行时测量）。
  另有一层兜底清扫：runtime 连续 10 分钟没有任何交换、且已没有活跃
  agent 属于该会话（或它从未指明会话）时，该会话结束；会话仍活跃的 runtime
  不设空闲时限。
- **沙箱不管辖 WSL interop** —— 上报为 `enforcement: partial`。
  `interopVisibility: masked` / `disabled` 收窄 `/mnt` 但不是关闭；即使是
  `interopVisibility: "disabled"` 也只是给出 `wsl.conf` 中
  `[interop] enabled=false` 的补救命令（由 `doctor` 打印）——发行版级设置
  仍需手工执行。
  [ARCHITECTURE.md](ARCHITECTURE.md#reported-enforcement)。
- **挂载 profile 不管辖进程权限** —— 受限进程仍可触达围栏外的 socket：
  用户 systemd 管理器（已记录的逃逸）、系统总线与容器守护进程。
  受限行的 `socketIsolation: "session-bus"` 把 `/dev/null` 绑到
  `$XDG_RUNTIME_DIR/bus` 与 `$XDG_RUNTIME_DIR/systemd/private`；`"strict"`
  追加 `/run/dbus/system_bus_socket`、发行版用户可触达的容器 socket，以及
  `/run/WSL` 上的 tmpfs（interop 传输），复制出的 PE 因此连不上 host bridge。
  默认 `off`；遮蔽是收窄而非关闭（同用户 `/proc` 与其他 IPC 仍在；整发行版
  interop 开关仍是 `[interop] enabled=false`），`enforcement` 仍是
  `partial`。`strict` 会打断受限命令内的 `systemctl --user`、D-Bus、容器
  客户端与 Windows 程序启动。由 `pnpm run probe:sandbox` 实测。
- **`denyReads` 挡住什么** —— 名单默认关闭，只在受限模式生效。名单里的目录和文件：
  受限命令直接读不到；模型的读文件、列目录、搜索工具拒绝名单内的目标，改动文件的
  工具在 `workspace-write` 下同样拒绝。条目必须落在发行版自己的文件系统上：落在大小写
  不敏感的挂载上的条目会被拒绝，整份名单随之失效（见下一条）。
  它不处理环境变量里的令牌，也不对文件路由或用户终端生效——GUI 文件树、目录选择器、人开的终端与
  `fs-routing` 行照常读到名单内的路径（`fs-routing` 不设此键）；MCP 服务器、非 WSL 执行主机的 LSP
  和宿主侧工具不在覆盖范围（插件 Layer B 的 WSL `lsp` 隔离组即 `lsp-fs-wsl` / `lsp-subprocess-wsl`
  会按 `environment-wsl-config` 即 `wslEnvironmentPolicy` 的 `denyReads` 以 `FS_READ_DENIED` 拒绝读取并在 `bwrap` 中遮蔽目标）。根 `sandbox-wsl` 行现已支持与 `wsl-shell` / `wsl-fs` 同步的 `denyReads`、
  `socketIsolation` 与 `interopVisibility`（策略面板保存时自动对齐），
  用于约束经 `ctx.sandbox` 传入的发行版命令；不过如前文所述，`ptc-runtime` 因 `stdio.control`
  跨 `wsl.exe` 制限在发行版会话仍被拒绝。名单须同步写入
  `wsl-shell`、`wsl-fs`、`subprocess-wsl`（需要保护根 `ctx.sandbox` 时同步写入 `sandbox-wsl`；需要保护 Layer B WSL LSP 时同步写入 `environment-wsl-config`，策略面板保存会自动对齐这些行），
  手动单行配置时各面互不联动：仅配一行时其余执行面仍可访问目标文件；`doctor` 已提供 `sandbox.deny-reads` 检查行核对配置同步、命令面前置开关及无效条目，而运行时被跳过的条目仍仅记录至应用 debug 日志。命令面无额外提示文本，模型仅能看到空目录或 `Permission denied`。单次 `danger-full-access` 策略会解除变更入口守卫，此时编辑会返回名单文件的前后内容；而搜索守卫无视权限模式，即使在 `danger-full-access` 会话中命中名单目标仍会被拒绝。读取工具的名单校验则遵循部署默认模式而非单次调用：若部署默认为 `danger-full-access`（或 `wsl-fs` 设为 `sandbox: false`），即使某条命令收窄为受限模式，读文件工具仍不设防，模型可先用读文件工具读出内容后再写入受限命令。名单解析失败一律按 fail-closed 拒执行（命令报 `SANDBOX_UNAVAILABLE`，文件工具报 `FS_IO_ERROR`，搜索被拒），命令侧错误信息沿用上游 `SandboxUnavailableError` 模板，修复发行版访问或清空 `denyReads` 才是根本解决之道。无论是否配置 `denyReads`，`enforcement` 均维持 `partial`。详见 [CONFIGURATION.zh.md](CONFIGURATION.zh.md#hidden-paths-denyreads)。
- **`denyReads` 的别名与旁路** —— 第二条会在解析时被拒，其余三条绕得过去：
  - **Windows interop。** 默认配置下（`interopVisibility` 为 `visible`、`socketIsolation`
    为 `off`）受限命令可以启动 Windows 程序，程序经 `\\wsl.localhost\<发行版>\…` 读
    发行版里的文件，这条路不看 bwrap 的挂载命名空间。所以只列路径时名单对命令面不成立。
    要它成立，必须同时设 `interopVisibility: masked`（或在发行版里关闭 interop 并声明
    `disabled`）和 `socketIsolation: strict`：只设 `masked` 时，复制进工作区的 PE 照样
    能跑。缺这一对时 `wsl-shell` 行启动会记一条 warn。文件工具与搜索不受 interop 影响。
  - **大小写不敏感的挂载。** 条目的物理路径若落在大小写不敏感的文件系统上——WSL2 的
    `/mnt/<盘符>`（drvfs/9p），也包括 exFAT、NTFS、CIFS/SMB——换个字母大小写就是同一个
    文件，三个面都拦不住。所以这样的条目会被拒绝，而不是遮上；解析器逐段核对，只换
    ASCII 字母的大小写，挂载点以下每一段都不含 ASCII 字母的路径（例如盘根下名为 `Ä`
    的目录）核对不到。做不了核对的条目（发行版里没有 `stat` 或 `tr`、报不出设备号与
    inode、物理路径含换行、回车或首尾的空格/制表符、核对中途失败）同样拒绝。
  - **硬链接与 bind mount。** 判定按路径比对，认不出名单之外指向同一文件的硬链接和
    bind mount 别名。
  - **`/proc`。** 会话 runtime 不建 PID 命名空间，`/proc` 列出全部进程。WSL 内核
    6.18.58.1 上实测：沙箱内进程读不到外面同用户进程的 `/proc/<pid>/root`、`cwd`、
    `environ`（`cmdline` 与 `fd` 的名单可读），所以被遮蔽的目录经别人的
    `/proc/<pid>/root` 也读不到；更老的 WSL 内核未验证。按命令的 profile
    （`--unshare-pid`）里看不到外面的进程。
- **`denyReads` 的两步判定** —— 判定与实际操作是两步，读、改、搜索三个面都有这个窗口，
  本版不封堵。守卫先取目标的物理路径再比对，之后才真的去读、去写；搜索守卫在 rg 启动
  之前判定，而 rg 会跟随命令行上给出的符号链接。模型若用后台命令在工作区里把一个目录
  在真实目录与指向名单目录的符号链接之间来回切换，有概率让一次读取、变更或搜索落在
  名单内。
  搜索守卫的代价：名单开启后搜索工具只能搜工作目录之内（相对写法不含 `..`、连续斜杠
  和路径中间的 `./` 段，绝对写法等于工作目录或在其内；工作目录经由符号链接到达时
  绝对写法一律被拒），并依赖 rg 默认不跟随遍历中遇到的符号链接——命令行上显式给出的
  符号链接会被跟随，所以显式目标按物理路径判断。拒绝文案里“要搜别处请用命令，命令在
  沙箱里运行”只在受限模式下、并且命令面的前提成立时才对：`danger-full-access` 会话里
  的命令没有遮蔽，默认配置下命令还能经 Windows 程序读。
- **必须安装 `bubblewrap`**，否则两个提供者都会带着安装命令失败；
  会话启动预检会以建议性警告的形式给出同样的文本。
- **`workspace-write` 默认不授予 `$HOME` 下的包管理器缓存** —— npm 的
  `~/.npm`、pnpm 的 store、cargo 的 `~/.cargo/registry` 都在工作区之外，
  安装一个尚未缓存的依赖会以 `EROFS` 失败。用 `writableRoots` 显式授权
  （见 [CONFIGURATION](CONFIGURATION.zh.md#工具链缓存与额外可写目录)）；
  授权目录里的可执行内容可被后续构建使用，这是收窄沙箱，不是关闭它，
  `enforcement` 仍是 `partial`。条目必须是已存在的物理目录；已被工作区、
  `/tmp`、`/dev/shm` 覆盖或嵌套在另一条授权内的条目不绑定。
- **受限命令与默认 Layer B 外层守护进程内看不到 `/dev/kvm` 与 GPU 设备** —— profile 用 bwrap 的 `--dev /dev` 只给基础设备节点
  （2026-12-19 本机实测 14 项：`null`、`zero`、`full`、`random`、`urandom`、`tty`、
  `pts`/`ptmx`、`shm` 与标准流），发行版里承载硬件虚拟化（如 Android 模拟器）的 `/dev/kvm` 以及承载 GPU 的 `/dev/dxg` 与 `/dev/dri`
  （发行版有它们时）不在其中：KVM 加速、CUDA 一类的计算、依赖这些节点的硬件视频编解码，在受限
  命令（`workspace-write`/`read-only`）以及仍受 `environment-wsl-config` 外层 `bwrap` 包装的默认 Layer B `danger-full-access` 会话里找不到设备，在用户自己打开的终端里正常。
  默认仍不向受限进程开放任何额外设备节点（`writableRoots` 只接受目录）。可选配置 `allowDevices: ["kvm"]` 提供**默认关闭的设备透传白名单**（也可在 **设置 → WSL 环境** 策略卡中勾选，带风险提示与确认保存，并同步至 `environment-wsl-config`、`wsl-shell` 与 `sandbox-wsl`）：目前仅接受 `"kvm"` 对应 `/dev/kvm`；挂载前会先在发行版内校验该路径存在、不是符号链接且是物理字符设备，校验通过才用 `--dev-bind` 透传；缺失或不合法时只跳过并向日志输出诊断，不会拖垮守护进程或命令。在 Layer B 下须把 `allowDevices: ["kvm"]` 写到 `environment-wsl-config`（同时保持外层 `bwrap` 开启，例如默认 `sandboxMode: workspace-write`；设成 `danger-full-access` 会直接关闭外层，本来就能访问），但上游内层 `bwrap` 仍会对 `workspace-write` / `read-only` 会话套硬编码的 `--dev /dev`，所以只有 `danger-full-access` 会话能拿到 KVM；Layer A 的 `wsl-shell` / `sandbox-wsl` 也可以配置该键，让 `workspace-write` / `read-only` 命令拿到设备。**风险**：把设备节点交给受限进程会扩大内核攻击面，请只在确实需要 KVM 加速时开启，`enforcement` 仍为 `partial`。不配置时 Layer A 仅 `danger-full-access` 会话可访问这些设备，Layer B 仍可选择将 `environment-wsl-config` 设为 `sandboxMode: danger-full-access`（详见下方 Layer B 双层 `bwrap` 说明），或在你自己打开的终端里跑模拟器。
- **消息本地化按设计仅覆盖特定范围**：预检判定、`bwrap` 修复提示、发行版/工作目录错误以及 Web 客户端界面文案（通过 `client/catalogs.js`）均跟随应用语言设置（[CONFIGURATION.zh.md](CONFIGURATION.zh.md#消息语言)）。`fs-decisions` 中的 `FS_*` 拒绝文案与 `fsio` 复刻保持英文原文（工具层依赖精确字符串匹配）。独立 `scripts/doctor.mjs` 跟随 Windows 区域设置，中文渲染中文、其余语言渲染英文（可通过 `--locale <tag>` / `DSH_WSL_DOCTOR_LOCALE` 覆盖）：固定框架来自自带词典，逐项检查的标题、依据与修复命令按 `locale/doctor/checks.json` 的成对模式匹配后渲染，对不上任何模式的条目保持英文。`--json` 只在给出 `--locale` 覆盖时按该语言渲染，否则语言无关。
- 会话中途被删除的工作区目录会以 runner 错误失败；插件不会重建它。
  配置的 `cwd` 不存在时，报错会指明该目录。

## shell 启动语义（`wsl-shell`）

命令以 `<shell> -lc <command>` 运行——登录 shell（会 source profile 脚本，
因此版本管理器可用）且**非交互**（模型的输出流中没有提示符/插件输出）。
设置 `loginShell: false` 后去掉登录旗标（`<shell> -c <command>`）。

`<shell>` 是 distro 用户的登录 shell（先 `getent passwd`，再 `$SHELL`）。
两条探测都失败时——冷启动的 distro、首个 `wsl.exe` 调用抖动、没有 `getent`
的 musl 系——命令**直接报错**，而不是静默落到 bash；失败不缓存，重试即重探测。
需要钉死就用 `shell:` 指定绝对路径。

- **`~/.zshrc` / `~/.bashrc` 永远不会被读取。** 把机器级的 PATH 设置
  （`fnm`、nvm、cargo）移进 `~/.zprofile` 或 `~/.zshenv`；提示符和补全
  留在 rc 文件里。
- **fnm 的 multishell PATH 在沙箱内无法形成**（`/run` 只读）——
  使用 [CONFIGURATION.zh.md](CONFIGURATION.zh.md) 中的 `zsh/fnm` 回退配置示例。
- **shell agent 的 stdin 载荷不保留 NUL 字节与末尾换行。** 载荷经命令替换
  解码，dash/bash 的变量无法持有 NUL，末尾换行也会被剥掉；native agent
  逐字节原样传递。依赖 NUL 分隔的输入（如 `git check-ignore -z`）需要
  native 后端——默认的 `agentBackend: auto` 在可用时即选 native。
- **不提供模型面 `working_directory` 工具。** 上游自 0.2.3-alpha.1 起移除
   该工具（`ed30d274f1`）：工作区只经 Host 操作移动（`enter_worktree`/
   `exit_worktree`、会话工作区选择），`workingDirectory.set()` 会移动工作区
   写边界。本插件曾以 `wsl-cwd-prompt-tool` 行复活该工具，2026-12-01 裁决
   移除以对齐契约。bash 的 `cd` 仅对当次命令生效；`wsl-cwd-prompt` 的显示
   重写保留，Host 移动后的目录仍以 POSIX 形式呈现。

## Agent 诊断

- **doctor 的 `agent.handshake` 探测的是一个新起的常驻 agent**，而不是
  在跑的那个——存在共享 agent 时，doctorReport 会经
  `mergeLiveResidentStatus` 合入 `WslAgent.status()` 的在驻视角（0.18.0），
  但 CLI 的握手检查仍会标注其探测来源（`probed: a fresh resident`）；
  没有应用侧调用时，`lastError` 仍留在应用日志里。已经死亡的常驻 agent
  会让合并后的检查失败，报告的 verdict 随之变为 blocked；恢复后的常驻
  agent 沿用新探测的结论，读操作不在 native agent 上时合并详情会写明原因。
- **`dsh-wsl-*.scope` 计数是某一时刻的快照**；`--fix` 会执行预检的清扫。
- **取消信号存在残余投递窗口。** 请求被取消后，宿主先等宽限期、确认它
  尚未被应答且没有更新的 ACK，再经第二个 `wsl.exe` 递送 `SIGUSR1`。
  这个 `wsl.exe` 自身的启动需要数百毫秒；若旧命令恰在窗口内完成、下一条
  命令已开始执行，信号可能落在下一条命令上。序列号守卫排除了绝大多数
  误发，但投递延迟无法在宿主侧消除；KILL 帧是不依赖信号的兜底路径。
- **取消后的裸线协议退出码两端不同（宿主执行句柄已归一化）**：直接读取 `RES` 帧时，
  shell agent 因 `wait` 被 `SIGUSR1` 陷阱中断而返回 `138`（`128+10`，忽略 TERM 的命令也如此），
  native agent 回收被信号终止的子进程而返回 `143`（SIGTERM）或 3 秒宽限期后 KILL 的 `137`（SIGKILL）；
  捕获的 stdout/stderr 前缀与 `truncated` 标志两端一致。经宿主 `WslAgent` + `agentExecutionHandle`
  调用时，`kill()` 与调用方 `AbortSignal` 取消的 `result()` 对两者完全对齐（`exitCode: null`、
  `signal: "SIGTERM"`、保留取消前已捕获输出，`aborted` 区分调用方取消），差分测试见
  `test/agent-parity.test.mjs`（`BACKEND-PARITY.md` §3c/§3d）。
- **doctor 的 `git.win-safe` 探针通过 interop 的 `git.exe` 报告 Windows git
  的信任状态** —— 装了 Windows git 时，WSL 变更审查需要那份
  `safe.directory` 白名单（见下文"终端"）。

## doctor 的裁决与补救边界

doctor 的 `verdict` 在生效配置（应用加载的 profile 层叠加在随包 preset
之上）下给出——但它是对机器与配置的裁决，不是对某个会话的：**policy** 与
**data** 类的错误码（见 [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md#地图)）是
逐次调用的决策，doctor 无法预知，`ready` 也不为它们背书。

**无法解析出发行版时，`/wsl-doctor` 仍会按配置全量扫描。** 命令从会话工作
目录取发行版；会话开在 Windows 文件夹上、或 cwd 无法解析时，目标交给生效
配置，而随包预设的 `auto` 会逐个检查所有已安装发行版——在开发机上实测八个
发行版约 4 分钟，而收窄到单个发行版只需数秒。不想要这个结果就传
`--distro <名称>`（CLI 的 `--all` 是同一件事的显式写法）。handler 给未收窄
的运行设 60 秒时限（已解析出发行版时 120 秒），让它带着收窄提示收尾，而不是
一直显示「执行中」直到命令面的整个预算耗尽。

侧边栏保存的是上一次运行的结果，不是实时裁决：时间戳与来源标明它是哪次运行，
后台也不会为已停止的发行版启动探测。doctor 只读取和报告，从不改写用户或发行版
所有的文件。`.wslconfig`、
`/etc/wsl.conf`、WSL1 转换和发行版安装只以补救命令的形式出现——补救文本
携带确切的命令；可自动修复的集合仅限安全且可逆的部分（过期 scope、插件自有的
agent 缓存、`--install` 加确认后的可选软件包、以及同一道确认门后的
Windows git `safe.directory` 白名单）。`--fix-owned` 把运行收窄到插件自有
的两类（过期 scope 与缓存）；侧边栏面板的“修复插件状态”动作正是这次运行，
完整诊断本身只读。因此它永远不会安装软件包或改写 Windows 所有的配置，也不会暗示仅能手动处理的告警
可被自动修复。缓存清理只删除 `$HOME` 下逐段确认不是符号链接的插件自有目录
`~/.local/lib/dsh-wsl/agent`；任何一段父路径是符号链接时拒绝清理并保留缓存，
绝不会沿链接删除目标。裁决从不升级沙箱的安全声明：
`enforcement: partial` 不受影响。

同一逐段检查也保护插件在发行版内写入的自有缓存：native agent 缓存、
environment daemon 缓存与托管 Node 目录在复用或写入前都会逐段拒绝符号链接。
若任一段（包括最终缓存目录）是链接，准备脚本失败而不读取旧目标、不创建目录、
不向链接目标写入；只有物理目录可继续。

## 会话启动建议

- **本插件跟踪的 DSH 版本线没有会话 UI 通知接缝。**（上游讨论
  [#10263](https://github.com/deepseek-ai/deepseek-harness/discussions/10263)，
  最近一次在线核对为 2026-11-06 对 `0.2.2-rc.1`；2026-12-18 在 `0.3.0-rc.4`
  的 api / sdk / core 源码中按名称搜索 notice / banner / toast 无命中——按名称
  搜索，不是运行时检查。）
  `wsl-preflight` 的阻塞裁决进入宿主日志
  和会话的 runtime context（下次组装时对模型可见）——仅供参考，从不安装、
  从不取消。ready 裁决只写日志：“前置项可用”不是模型的动作。对上游的请求见：
  [UPSTREAM-SESSION-NOTICE.md](UPSTREAM-SESSION-NOTICE.md)。
- **runtime context 条目是重复的快照，不是可关闭的通知。**
  移除 `wsl-preflight` 行即可让该探针完全静音。阻塞消息把修复标记为用户操作；
  ready 裁决不再发送。
- **访问方式提醒是插件自有 UI，不是通知接缝。** 只要客户端的会话列表带有
  `agentPreset` 投影，它就渲染在输入框上方；`auto-preset` 设置行提供目标 preset
  与已记录目录，读取失败或抛错时回退到 `wsl` 且视为无记录——显示警示，绝不静默。
  它绝不只凭路径猜测环境。没有 Web 客户端时（CLI、headless），同一状态只通过
  日志到达操作者，通过 runtime context 条目到达模型。
- **创建期环境绑定依赖宿主私有的 controller 形状。** `auto-preset` 包装
  `sessionController.agents.createSession`，使发行版工作区的首次挂载就是 WSL
  preset；0.2.1 用这个请求对象替换了更早的
  `ensureSession(sessionId, cwd, …, presetId)` 帧。宿主将来再改形状时包装会
  失效：会话仍会经 `agent/created` 在创建后切换到 WSL preset，但落在这个窗口内
  开始的首轮可能在宿主环境里运行（此时工作区是 `\\wsl.localhost` 路径：宿主
  shell 与文件工具服务不了它；根 `ctx.sandbox` 已把该路径路由到发行版
  `bwrap`，windows-acl 授权失败不再出现，但宿主环境本身仍是错的那个）。
  挂载时会告警，doctor 的 `session.preset-seam`
  行报告 active/inactive——只在应用内界面可见，独立 CLI 看不到宿主进程状态。

## 端口

- **端口轮询不阻止共享常驻 agent 空闲回收** —— 只要有存活会话在该发行版里工作，
  就每 `portsRefreshMs`（默认 10 s）刷新一次，但扫盘请求带 `touchIdle: false`，
  不会延后常驻 agent 的空闲超时。当常驻 agent 因闲置自行关闭（`retiredIdle`）
  后，后台定时器会暂停该发行版的探测（既不重启常驻进程，也不再后台调用
  `wsl.exe -l --running`），直到下次前台命令或 `resolve()` 调用恢复；最后一个
  会话结束后停止轮询。每个活跃周期仍先向 WSL 确认哪些发行版在运行：已停止的
  发行版不会被探测（探测会把它重新启动起来），`DSH_WSL_PORTS` 读作空。

## 目录选择器

- 发行版层级从发行版内部一次往返完成列举（NUL 分隔，因此含换行的
  目录名也能精确列出——WSL-306）；常驻 agent 不在时用一次性的
  `wsl.exe --exec find`。

## 终端

- 终端路由按会话的工作区坐标进行：WSL 文件夹会话获得发行版 shell，
  Windows 文件夹会话在其自身目录获得 `powershell.exe`。shell 菜单的
  默认条目保持为配置的 profile；不带目录的启动落在发行版内。
- **Windows git 必须信任该共享**（`safe.directory`），否则 WSL 工作区的
  changed-files 卡片会无声消失（发现调用返回 `detected dubious ownership`）。
  Windows 上的一次性补救：
  `git config --global --add safe.directory "//wsl.localhost/*"`，然后重启
  应用。两个替代方案：doctor 的 `git.win-safe` 探针可报告该状态；而
  **没有** Windows git 的机器什么都不用做——提供者把发现请求路由进
  发行版，并把输出转写成 UNC 形式。
- **没有系统级 git 的发行版不会把变更审阅伪装成“无变更”**：快照调用以退出码
  127 报出 git 无法启动、agent PATH 的成因（`~/.local/bin` 下的安装不可见）
  与 bootstrap 安装指引；快照目录缺失则用 git 自身的
  `fatal: cannot change to ...`（退出码 128）失败，而不是静默返回空结果。
  一次性回退路径上的同类 relay 文本（`execvpe(git) failed`、`chdir(...) failed`）
  做同样的翻译。
- **多目录 `GIT_*` 值会被转写而不是跳过——Windows 形态的列表会译坏。**
  git 环境转写对每个 `GIT_*` 值无条件套用单值翻译，列表被折叠进首个盘符的
  挂载点（`C:\a;D:\b` 变成 `/mnt/c/a;D:/b`）；只有 POSIX 形态的冒号列表
  （`/a:/b`）原样透传（当前没有调用方设置列表值）。
- **NEW 标签页的标题显示 `WSL`**，无论它实际运行什么——控制器是在
  `spawnTerminal` 返回之后（即提供者的改写已经执行完之后）才按 composition
  的 profile 盖上 `title: shell.name`，且从不回读启动真正运行的程序
  （spawn spec 没有 display-name 字段），插件因此无法纠正这个默认值
  （[UPSTREAM-TERMINAL-TITLE.md](UPSTREAM-TERMINAL-TITLE.md)）。
  菜单附带宿主候选（`powershell`、`cmd`）：手动选择的 shell 会以自身命名；
  双击重命名也可行。
- **发行版终端空闲时确实会被回收** —— 通过常驻 agent 对被标记的进程计数
  （提示符处恰好一个进程 = `idle`；嵌套 shell 或启动文件拉起的
  `ssh-agent` 按设计读作 `busy`）。阈值是控制器的
  `unattendedTimeoutMs`（2 h）。`terminalIdleReclaim: false` 恢复手动关闭。
  Windows 文件夹的宿主终端保持随包的不回收行为。

## 在运行中的 profile 上启用本插件

- **在运行中的 profile 上启用本 bundle 时，接管会推迟到旧提供者释放，而不是
  失败。** 三个根面接管行（`subprocess`、`fs`、`directoryPicker`）以同名替换
  随包服务。运行中的重组里旧提供者可能仍持有服务注册；本插件的行保持激活，
  等 `internal/service` 报告槽位释放后再注册（`src/service-takeover.ts`），
  所以 cordis 的重复服务错误不再让启用失败。释放之前随包 provider 继续服务，
  `/wsl-doctor` 的 `providers.takeover` 行会点名它；依赖方始终不释放时，重启
  应用即可完成接管（冷启动组合是正确的）。机制与复现：
  [UPSTREAM-SERVICE-SWAP.md](UPSTREAM-SERVICE-SWAP.md)。
- **通过插件管理器升级不再自动回滚；接管可能推迟到重启。** 有 HMR 时
  `updateBundle` 先 `removeBundle` 再安装目标版本：移除旧层的那一刻，本 patch
  里的 `- id: subprocess / disabled: true` 等接管条目随之消失，随包行重新激活
  并注册服务；新层到达时，本插件的行检测到槽位占用后等待释放，管理器看到的是
  成功，不会删除目标版本。若随包 provider 因依赖方未释放而一直不释放，接管在
  下次重启完成，期间 `providers.takeover` 报告仍在服务的随包 provider。宿主侧
  的 remove→install 窗口仍是上游问题
  （[deepseek-harness#12510](https://github.com/deepseek-ai/deepseek-harness/discussions/12510)），
  其他 bundle 仍可能失败；本插件不再触发回滚。
  [#39](https://github.com/Big-Dao/dsh-plugin-wsl-env/issues/39) 记录了
  `0.24.0 → 0.26.2` 的实际表现。
- **面板的一键升级需要宿主的插件管理器提供 `updateBundle`，且从不自动执行。**
  链接安装（linked checkout）或没有 registry 来源的包会被宿主以 `not-updatable`
  拒绝；面板仍显示已安装版本，并指向 Plugins 页。检查本身只读（`listVersions`），
  只有面板的显式 POST 才调用 `updateBundle`。宿主可能回答 `restart-required`
  （无 HMR，或变更触及宿主模块），也可能回滚失败的目标版本；面板会报告这两种结果。
  若升级期间宿主进程重启或连接中断，浏览器可能丢失响应，即使安装已经完成——
  请刷新页面、读取版本卡片后再决定是否重试。

## 宿主的"在应用中打开"

- **原生「在应用中打开」：Windows 原生工作区可用；WSL 工作区仍由插件桥接。**
  上游自 `0.3.0-rc.1`（含 `rc.4`）在编辑器子进程中剔除
  `ELECTRON_RUN_AS_NODE`，所以随包菜单在 Windows 原生目录上按 `C:\...` 正常启动
  应用。`wsl-open-in-app` 行继续为 WSL UNC 工作区提供「在 VS Code 中打开（WSL）」：
  它按宿主 `scrubbedParentEnv()` 的同一规则清理**编辑器子进程**环境（去掉名含
  `KEY`/`PASSWORD`/`SECRET`/`TOKEN` 的变量、`DSH_*` 与 `ELECTRON_RUN_AS_NODE`），
  再把 WSL UNC 工作区转成 `vscode-remote` URI；清理刻意只作用于子进程，从 Host
  进程环境删除会破坏 Windows Job runner 等 Node 模式辅助进程。对以 WSL preset
  打开 Windows 原生目录的会话，`WslFileSystem` 与根路由把 `/mnt/<drive>/...` 的
  宿主可见路径还原为 `C:\...`，因此预览、交付文件和原生打开拿到 Windows 盘符
  路径而不是 `\\wsl.localhost\<distro>\mnt\c\...`；内部 `targetKey` 仍为 UNC。
  两半都不修改 `app.asar`；历史背景见 [UPSTREAM-OPEN-IN-APP.md](UPSTREAM-OPEN-IN-APP.md)。
- **远端执行主机工作区的原生「在应用中打开」走 WSL UNC。** 客户端显示适配器
  把工作区和文件路径显示为 `/home/...` 的同时，会在调用官方
  `/open-in-app/open` 与 `desktopFiles` 的 `open`/`applications` 前，把它们
  还原为 `\\wsl.localhost\<distro>\...`。这样 VS Code、资源管理器及默认关联
  应用打开的是真实 WSL 目录或文件，而不是空占位目录；本地 Windows 路径和
  普通 WSL UNC 不受影响。`distro` 由 remote-workspace resolve 路由返回，
  自定义 execution-host 句柄也一样可映射。`wsl-open-in-app` 的「在 VS Code
  中打开（WSL）」仍面向 WSL UNC 会话并使用 `vscode-remote` URI。
- **发行版自有路径在预览里的相对 Markdown 图片不再渲染**（`/mnt/<drive>` 外的
  WSL 路径）：路由的 `processPath` 对这些目标返回 UNC 宿主拼写，这是
  `session.openWorkspacePath` / `workspacePathApplications` 校验所要求的形态
  （issue #37）；客户端 `fileMediaUrl` 拒绝 `\\` 开头的路径，因此 Markdown
  预览中的相对图片无法解析。聊天侧因 cwd 本就是 UNC，此前已有同一缺口。
  GUI change feed、`stat.absolutePath` 与预览头部的路径标签的 UNC 形态也源于同一拼写。

## 侧栏终端字体

- **终端字体属于 DSH 全局用户设置，非插件配置**：在 `0.2.2-rc.2`（历史版本线）上实测，并于 2026-12-18 在 `0.3.0-rc.4` 源码中确认（`ui-theme` 仍声明 `terminalFontFamily`，侧栏终端渲染 `theme.fontFamilies.terminal`）：侧栏终端渲染 `ui-theme.terminalFontFamily`（空值回退至内置 `ui-monospace`/Consolas 栈），该字段保存在 profile 的 `cordis.patch.yml`。建议直接在 **设置 → 通用 → 字体 → 终端字体** 中设置而避免手改 profile（Desktop 致命错误恢复流程会将损坏的 profile patch 重命名为 `.bak-*` 导致手工条目丢失）。若希望该配置在恢复后仍保留，可将完整 `ui-theme` 行写入 `$DSH_HOME/cordis.patch.yml`（home 层不会被重命名，但整行替换 `config` 时须重述保留字段）。插件不管理渲染层字体，也不修改此设置。

## Layer B 远程工作区

- 当前 pin 为 `0.4.1-alpha.2`。Layer B 是新建 WSL 工作区的默认模式，也是一次性
  Layer A 工作区迁移的目标；它仍需要启用官方
  `@deepseek-ai/dsh-client-ui-exec-host` bundle 来提供 `exec-host` 注册表与
  `exec-host-policy` 路由；插件只补充 WSL provider、占位路由，不再自带这些
  官方通用行。官方 bundle 自带远程工作区入口并负责工作区创建。
  未启用官方 bundle 时新 WSL 工作区保持 Layer A，
  自动迁移不运行；旧 Layer A 会话与打开时修复到 A 的 pre-WSL `standard` 会话继续
  使用 WSL-ENV 接口（Layer A），B 占位目标在缺少官方 bundle 时不可用。迁移行仍会挂载以保留状态、
  回滚与请求队列：`officialBundleAvailable: false` 会显示在状态中，面板给出启用官方
  bundle 的引导，已迁移工作区仍可回滚，retry 请求留在队列中等待 bundle 可用。
  一个会话不混用两个执行面。
- **迁移是一次性的，且工作区迁移本身不改写已有会话。** 它只改写默认环境的目录资源；
  session log、header 与 `agentPreset` 保持不变，旧 Layer A 会话继续使用其 Layer A
  provider。需要修复的会话模式（包括 pre-WSL `standard` 与按 cwd 判定的不合法 A/B）
  由 `session-modes` 服务在打开/解析时单独修复（见下条），不是工作区迁移。旧会话可能
  在下一个 turn 把新占位目录视为额外目录，
  这是已知副作用，而不是二次迁移。只有至少包含一个 WSL UNC 目录资源的工作区才进入
  迁移判定；普通 Windows 工作区归为 `notApplicable`，不写入 journal，也不计入
  doctor/面板告警。`wsl-<distro>` handle 按大小写不敏感匹配到注册的规范 handle
  （精确匹配优先，多个歧义变体明确跳过）。
- **会话模式修复在打开/解析时自动运行。** 修复判断使用会话的有效/记录 preset
  （projection、`presetForSession`、header 或默认 preset），不只看 header 是否
  `standard`；目标按会话 cwd 决定，不看工作区类型。pre-WSL host 会话按 cwd 转到 A
  （不在 `windowsWorkspaces` 的 WSL UNC）或 B 占位（B，需官方 bundle 可用）；不合法的已知 A/B 也按 cwd 校正
  （例如 A 在 Windows 本地或 B 占位、B 在 WSL UNC 或已批准路径）。`windowsWorkspaces`
  批准的 WSL UNC 保留 host/A 会话，B 会话修复到宿主 preset；`wslWindowsWorkspaces`
  批准的 Windows 路径保留 host/A 会话，B 会话修复到 A。修复追加一次
  `agent-preset/selected` 事件，header 不被改写（pre-WSL `standard` 保持
  `standard`），会话 ID、标题与历史保留；转换审计写入
  `$DSH_HOME/data/dsh-plugin-wsl-env/session-mode-conversions.json`。已有合法 A/B 会话
  （包括与工作区类型不匹配的）只标记、不转换。以下情况不自动改写：运行中 turn；目标
  不可用（preset 缺失，或 B 的官方 bundle 未启用）；自定义/其他 preset；
  `repairLegacySessions: false`（同时关闭自动修复与显式修复 POST）。未修复或修复失败
  时，pre-WSL 会话仍可能触发宿主 `standard` 预设对 WSL UNC 的 sandbox 错误（例如
  `GetNamedSecurityInfoW failed (Win32 1)`）；待修复/失败状态显示在界面，恢复与诊断见
  [DIAGNOSTICS.zh.md](DIAGNOSTICS.zh.md)，完整 cwd/preset 判定表见
  [MIGRATION.zh.md](MIGRATION.zh.md#layer-b-迁移)。
- **自定义 `remoteWorkspaceStore` 不在模式识别契约内。** B 占位识别按路径后缀布局
  匹配：路径中包含 `\data\client-ui-exec-host\workspaces\<16-hex>\<name>` 段序列
  （大小写不敏感、斜杠归一化，不限定根目录）。不满足该布局的自定义 store 下的 B 会话可能被错误分类（例如当作 `invalid`
  并指向宿主目标），自动修复不保证正确；依赖自动修复时请让自定义 store 保持该后缀
  布局。
- **Electron Node ↔ Linux Node V8 兼容由默认配置处理**：未配置时 rc.4
  `dsh-exec-host` 的 `node:v8` 帧可能因 Windows Electron Host 与官方 Linux
  Node V8 不一致而失败。插件提供 `environment-wsl-config.daemonRuntime:
  electron`，默认组合启用；使用与 Host 匹配的 Linux Electron Node 模式并严格
  校验 V8。当前固定 44.11.5 官方校验和，已有缓存时直接复用；首次缺失时由
  Host 流式下载、校验并写入 WSL，面板与运行环境准备记录报告各阶段，常见网络/
  磁盘/校验错误带重试建议。该路径需要额外约 220 MB Linux Electron；真实
  真机仅验证 Windows x64 + Ubuntu + linux-x64，其他发行版、架构与 Desktop
  升级场景仍需验证。官方 Linux Electron 依赖 glibc：Alpine（musl）不能运行
  Electron 运行时；在必须使用 `daemonRuntime: electron` 的 rc.4 Desktop 上
  Alpine 仍需改用 glibc 发行版。托管 Node 引导已支持 musl x86_64
  （`linux-x64-musl`），供非 Electron 主机或 `daemonRuntime: node` 使用，但该
  构建仍需发行版提供 `libstdc++`/`libgcc_s`（Alpine 先 `apk add libstdc++`）。最新真机运行在已有缓存上显示“运行环境已就绪”，但完整首次
  下载进度与失败重试的真实桌面路径仍待专项验收。
- **2026-12-20 真机验证了 Layer B 的核心闭环**：Layer B 组合注册 `wsl-ubuntu`；
  创建占位/工作区/会话并绑定 host；`bash pwd/hostname/ls` 经匹配的
  Electron daemon 执行，实际创建并运行 `hello.py`；右侧工作区文件树显示
  真实 `/home/...` 路径，可列出并预览文件，cold session 有 marker 路径回退。
  自动测试覆盖客户端显示适配与预设强制。最新重启后的真机补充确认：
  `hello.py` 预览标签副标题为真实 `/home/andy/Tests/remote-wsl/hello.py`；
  `Ctrl+P` 立即发现 WSL 新文件并预览，删除后已打开文件自动显示不存在且
  搜索列表移除；同一目录的提交复用唯一工作区、显示阶段与就绪状态、成功后
  自动打开新 Layer B 会话，新会话 header 仍为 `wsl-exec-host` 且绑定日志正确。
  预览元数据映射只在客户端 `file` resource provider 做显示转换，不得全局改写
  Host `processPath`（那会破坏 Session/Workspace attach）。外围消费者与多发行版
  仍需继续验收。
- **部分本地工具不会自动变成远端工具**：`pwsh`、桌面控制等仅本地 Host 工具在
  绑定 `wsl-ubuntu` 的会话中会被拒绝，模型应使用 bound `bash`、host-bound 文件
  工具或已桥接的终端工具。上游 composer 预设选择器没有按工作区过滤选项的客户端
  seam，因此模式菜单仍会显示其他预设；插件客户端会把占位工作区的创建/选择重定向
  到 Layer B preset（WSL UNC 上显式选 Layer B preset 会被拒绝）。要把不适用选项
  从菜单隐藏，需要上游选择器提供过滤 seam。
- **已在 DSH `0.4.1-alpha.1` 上接通的 Layer B 能力**：
  - 后台命令与任务管理（`bash run_in_background` + `tool-jobs`）、子代理执行主机
    继承（`subagent` / `subagent_fork`）由上游 `0.4.1-alpha.1` 原生支持；
  - 侧栏 Office 文档预览（`remote:officeKit.render`）与原生 Office 帧转发预览
    （`remote:officePreview.open`）均支持可选 `hostId` 与绝对 `path` 并经
    `workspaceFiles` 读取字节；`client/remote-workspace-display.js` 可选包装两者
    （含延迟挂载）以映射占位路径并保留 `hostId`、视图身份、流式帧与 `Blob` 原样透传；
  - `tool-cua`（`@deepseek-ai/dsh-tool-cua`）在 Layer A `preset-wsl` 中保持与上游
    `standard` 一致开启，在 Layer B `preset-wsl-exec-host` 中显式 `disabled: true`；
  - `wsl_doctor` 已声明 `host: "independent"` 并随 `preset-wsl-exec-host` 挂载；
  - `enter_worktree`、`exit_worktree` 与 `ctx.worktrees` 通过 `run-code-guard` 在 WSL 执行主机上
    桥接至插件侧 WSL worktree 桥：Git 经 exec-host daemon 在发行版内运行，worktree 池固定在当前
    远程工作区仓库的 `.agents/worktrees`；`workingDirectory.set` 同步原子切换本地占位子路径
    `<localRoot>/<pool>/<branch>` 与发行版 host cwd，并写入 `plugin:worktree/created` /
    `entered` 记录（Windows 盘上不创建额外目录），从而使预启动工作树选择/创建、缺失恢复、
    返回项目与归档清理均能跟随 Layer B WSL 工作区。创建与恢复使用会话沙箱策略的写模式，
    只读会话拒绝；显式校验 worktree 名称/`from`、禁用 Git hooks/fsmonitor/filters、
    拒绝在非 WSL 主机执行。当前限制：仅限当前远程工作区仓库及单层 `.agents/worktrees`；
  - `present` 与 `document_render` 通过 `run-code-guard` 在 WSL 执行主机上提升为
    `host: "independent"` 并经由路由后的 `ctx.fs` 读取（非 WSL `ssh-*` 执行主机
    继续拒绝）；
  - `document_convert` 与 `document_recalculate` 通过 `run-code-guard` 在 WSL 执行主机上提升为
    `host: "independent"` 并包装 `execute`：校验上游 OfficeKit 输出位于 `officeKit.outputDirectory`
    内后映射为 `/mnt/<drive>/...`，再经 exec-host daemon 探测确认文件可见可读且字节数一致；
    WSL 会话拒绝显式 Windows 盘符/外部分享 UNC 输入；盘符被 `interopVisibility`
    遮蔽或挂载不可读时 fail-closed。文档解析仍由 Windows 宿主 OfficeKit
    完成（与 `document_render` 相同，不在 WSL bwrap 内隔离）；
  - `lsp` 通过 Layer B preset 内的 `lsp-wsl` 隔离组提供：上游 `dsh-lsp` / `dsh-lsp-stdio` /
    `dsh-tool-lsp` 复用协议与生命周期，插件的 `lsp-fs-wsl` 把远程工作区占位路径映射为发行版 POSIX
    目标并经 exec-host daemon 只读读取源文件，`lsp-subprocess-wsl` 以 `wsl.exe -d <distro> --cd
    <linux cwd> --exec bwrap ...` 在发行版内启动语言服务器（只读根 + 私有 `/tmp`，显式 env 经
    `WSLENV` 转发）。默认配置 `clangd` 与 `typescript-language-server`，裸命令在发行版 PATH 解析，
    因此需要在发行版内安装对应语言服务器；`run-code-guard` 在 WSL 主机上放行并提升 `lsp`，非 WSL
    主机继续拒绝。`lsp-fs-wsl` 与 `lsp-subprocess-wsl` 通过共享 `lsp-confinement` 缓存将
    `interopVisibility`、`networkIsolation: none`、`denyReads` 与 `socketIsolation`（含 `Balanced` /
    `Strict` 姿态）完整镜像至只读 `bwrap` profile（过滤私有 `/tmp` 下掩蔽路径；掩蔽未解析、过期或探测失败时 fail-closed），
    且 `lsp-fs-wsl` 会拒绝读取被遮蔽路径及指向被遮蔽目标的符号链接（`FS_READ_DENIED`）；LSP 工作区同时跟随
    worktree 占位子路径与 `run-code-guard` 透传的 `host.cwd` 切换。验收现状：已在 `ubuntu` 真实
    `bwrap` profile（`denyReads` + `maskInterop` + `maskWindowsDrive` + `unshareNet`）内经 `wsl.exe` 真实发行版探针完成真实
    `/usr/bin/clangd` 与 `typescript-language-server@6.1.0` 的 `initialize`、`publishDiagnostics` / `tsserver` hover 与
    `denyReads`/`/mnt` 内核遮蔽验证；本工作站未单独跑实时桌面 GUI 的 LSP 会话（hosted Cloud Gate 桌面门禁独立覆盖）；
  - `tool-terminal`（`terminal_*`）与 `user_terminal_*`（8 个持久终端工具）通过
    `run-code-guard` 在 WSL 执行主机上提升为 `host: "independent"`，Agent 终端
    经 `wsl.exe` + `bwrap` 沙箱（`danger-full-access` 下不套沙箱）路由进 WSL，
    `terminal_open` 的 POSIX `cwd` 会自动转换为占位相对路径或 WSL UNC；非 WSL
    `ssh-*` 执行主机继续拒绝；
  - 官方内置 `timeline_*`（`timeline_tree` / `timeline_tasks` / `timeline_pull` /
    `timeline_read` / `timeline_reply`）仅读写会话日志与内存投影、不触达宿主文件
    系统，在上游补齐 `host: "independent"` 前由 `run-code-guard` 在 WSL 执行主机上
    临时提升为 `host: "independent"`，并通过 `ToolsService.selectBaseRoot` 覆盖加载前
    已全局注册的 `timeline_*` 与 `terminal_*` / `user_terminal_*`；非 WSL `ssh-*`
    继续拒绝，上游原生声明 `host` 后自动退让；
  - 设置页安全策略面板同步写入 `environment-wsl-config` 的全部 8 个共享键及外层 `sandboxMode`，插件在
    `execHosts.define()` 边界为 WSL 的 `workspace-write` 运行补回
    `additionalWritableRoots`（发行版工具链缓存与 linked worktree 共享 `.git`）；
  - **Layer B 双层 `bwrap` 与 `danger-full-access` 的关系**：插件默认以 `environment-wsl-config` 的外层 `bwrap`（`sandboxMode: workspace-write`，绑定 `$HOME` 以及已注册且校验为物理非符号链接目录的 `$HOME` 外 Layer B 工作区，并在守护进程空闲时自动回收重启以挂载新增工作区）包装发行版共享守护进程，而上游 `daemon.js` 再按会话权限套内层 `bwrap`。因此即使会话切到 `danger-full-access`（跳过内层），默认外层仍会隐藏 `/dev/kvm` 与 GPU 节点、因 `NoNewPrivs: 1` 阻断 `sudo` 并使未绑定路径保持只读（未注册的 `$HOME` 外路径需加入 `writableRoots` 或关闭外层）。若仅需 `/dev/kvm` 且想保留外层围栏，可在 **设置 → WSL 环境** 策略卡开启 `allowDevices: ["kvm"]` 或在 `environment-wsl-config` 中改配（仅对 `danger-full-access` 会话可见）；在 **设置 → WSL 环境** 策略卡或 `cordis.patch.yml` 中将 `environment-wsl-config` 设为 `sandboxMode: danger-full-access`（手改须保留 `daemonRuntime: electron`）可关闭外层 `bwrap`：`workspace-write` / `read-only` 会话仍受上游守护进程内层 `bwrap`、JS 文件围栏与注入的 `writableRoots` 保护，但仅靠外层生效的加固（`denyReads`、`socketIsolation`、`interopVisibility: masked`、`networkIsolation: none`、`readonlySubpaths`）不再作用于 Layer B，且 `doctor` 会持续提示 `environment.unconfined`。
  - 会话头「在 VS Code 中打开（WSL）」（`vscode-remote://wsl+...`）继续覆盖 Layer B
    占位工作区（从 `localPath` 取回占位路径）。自 `0.4.0-alpha.2` 起，Layer B 通过
    显式 `hostId` 原生预览 POSIX 链接，`windows-paths` 仅对 Layer A 注入映射盘提示并
    在远端会话跳过预览条拉取与渲染。
- **`run_code` 经 `ptc-runtime-wsl` 在发行版内运行**：该行包装根 `ptcRuntime`，在目标发行版内
  启动上游 Node PTC worker（使用发行版自带的 Node；worker 包与启动器按内容寻址部署到
  `~/.cache/dsh-wsl/ptc`），在 Layer A 与 Layer B 上均受会话策略的 `bwrap` profile 约束；
  `environment-wsl-config` 保持沙箱开启时，Layer B 的 `danger-full-access` 调用仍在守护进程
  外层 profile 内运行，且只要某个可写授权覆盖 `$HOME/.cache/dsh-wsl`，该目录就会被重新
  绑定为只读。限制：受限模式需要可用的 `bwrap`（缺失时与其他受限路径一样 fail-closed）；
  发行版需要 Node（托管引导可以代为安装）；上游 worker 包无法解析时该行保持未激活，
  `run_code` 继续被拒绝。隔离与其他 WSL `bwrap` profile 一样上报
  `enforcement: "partial"`——WSL 到 Windows 的 interop 不在其内。
- **仍受上游边界约束、按安全策略 fail-closed 拒绝的能力**：
  `load_workspace_dependencies`（Windows 宿主载荷），以及 `ptc-runtime-wsl` 未挂载或
  其 worker 包无法解析时的 `run_code`。
  多发行版/架构真机矩阵仍在补齐中。
- **未声明 `ToolDefinition.host` 的第三方插件工具会在策略前被上游拒为 `HOST_UNSUPPORTED`**：
  `dsh-plugin-wsl-env` 不会自动提升第三方工具为 `host: "independent"`，也不会全局改写
  `workingDirectory.get(session)`。`wsl_doctor` 会在 `exec-host.tool-surface` 中一并列出这些工具
  （未声明 `host` 的内置工具同样会被拒、被列出）；在自己维护的插件补齐 `host` 声明
  （以及在需要工作区路径时读取 `workingDirectory.host(session)`）之前，
  请切回本地主机或改用 `preset-wsl`（Layer A）。
- **远程 turn 变更摘要支持真实 git 仓库和非 git 回退。** Git 仓库快照通过单次
  `git update-index -z --index-info` 批量灌入已追踪条目，并保留零拷贝
  `objects/info/alternates` 复用仓库对象（与上游 `dsh-workspace-changes` 一致，
  不再每回合全仓 `repack` 到 `/tmp`）；未提交改动仍留存在私有 scratch 中，
  同一回合内若既删除 `.git` 又修改原本干净的已提交文件，会以 `changeCaptureError`
  显式报告。非 git 目录在 `/tmp/dsh-wsl-snapshot-*` 内使用私有 bare gitdir/index
  捕获，不向用户项目写 `.git`；真实 daemon 自动测试覆盖修改/新增、before blob、
  hunk、`.gitignore`、binary、FIFO/Unix socket、符号链接（`findBlob` 归类为 `other`）
  与记录器 dispose 清理。非 git 快照默认内置 10,000 个未忽略文件与 128 MiB 体积
  护栏，超限时拒绝并清理 scratch；异常退出遗留的 `/tmp/dsh-wsl-snapshot-*` 目录会在
  宿主机首次初始化时按 24 小时阈值机会性回收（单次最多 64 个）。最新真机（`60381`）在非 git 的 `remote-wsl`
  项目由 bound bash 创建两行临时文件后，诊断到 `record-appended`、Session 产生
  `workspace/changes`，消息出现“已编辑 +2 -0”卡片，右侧“第5轮改动”显示
  `@@ -1,0 +1,2 @@` 与 `+alpha`/`+beta`，项目无 `.git`。活动记录期间会保留其
  before/after scratch 供 diff/恢复读取，记录释放时应清理；rc.4 的 `WorkspaceChanges` 接口只提供
  `summary` 与 `diff`，没有 restore/revert 方法，插件已两者对齐。捕获失败时
  `session-modes` 快照附带 `changeCaptureError`，`SessionModeBanner` 会显式提示
  改动摘要捕获失败，不会将失败伪装为“没有改动”。
- **有持久 systemd 用户 scope 时，Layer B 的 `bash` 命令与 daemon 共享发行版的
  PID 视图。** 官方 rc.4 daemon 给每条命令再套的 `bwrap` 固定带
  `--unshare-pid`；在持久 scope 内新建 PID 命名空间会让用户管理器的本地传输
  认证失败，导致 `systemctl --user` / `systemd-run --user` 报
  `No data available`。插件只在 scope 可用时把一个 `bwrap` 包装器放在 daemon
  的 PATH 首位；仅当调用者是官方 daemon 自身的命令执行器时去掉
  `--unshare-pid`，其余挂载 profile 不变，用户自己的 `bwrap` 调用原样透传。
  清理依赖该 scope 的 cgroup。没有持久 scope、按命令回退时仍使用原生
  `--unshare-pid`。
  因此有 scope 时命令可以用 `ps` 看见同发行版其他进程，这是与 Layer A 会话
  运行时相同的取舍。
- Full B2–B5 capabilities（后台 jobs、真正远程的 Host-only 工具、
  完全在发行版内隔离的 Office 解析、真实语言服务器桌面验收、嵌套/非 WSL 主机 worktree）仍未完成；多发行版/x86_64 的 Layer B 运行时引导已对 8 个真实发行版实测（见 [COMPATIBILITY.zh.md](COMPATIBILITY.zh.md)），
  物理 aarch64 与各发行版的完整桌面端到端矩阵仍未验收。Layer A 会在这些缺口闭合前继续
  随包提供；目前不能把 Layer B 宣称成完整替代 Layer A。

- 「WSL 环境」客户端面板会读取 `/api/wsl-env/status` 的可选 `remoteWorkspaces`
  摘要，显示已注册 WSL hosts、Electron 运行环境最后阶段、文件/bound 工具桥接及
  每个 Session 最近的 `workspaceChanges` 阶段/错误。数据来自内存，不执行额外
  探测，不显示文件内容或凭据；旧 Host 缺少该字段时不渲染此区域。Electron 运行环境
  `phase: "error"` 时额外显示错误详情、「重试下载」按钮（`POST ?action=runtime-retry`）
  与镜像源提示；重试 `POST` 等待该次共享准备完成后返回最新 `remoteWorkspaces` 快照
  （下载进度期间可点面板「刷新」重读列表查看已下载 MB），共享准备任务本身不受客户端
  断开影响而继续运行；`electronSource` 镜像修改仍需手动编辑 `cordis.patch.yml` 并重启 DSH。

- **0.4.1 权限 `Auto` 模式与 WSL 预设可见性：** DSH `0.4.1-alpha.1` 的 `Auto`
  权限模式构建在 `danger-full-access + ask` 之上，在 WSL 会话中会与
  `danger-full-access` 一样绕过 `bwrap` 限制与 `denyReads` 路径隐藏（且 Windows
  互操作本就在 Linux `bwrap` 边界之外）。本插件仅在
  `permission.confirmation.content` 插槽的 `key: "danger-full-access"` 上注册
  WSL 边界提示，因为上游 `auto-review` 已在 priority `0` 占用 `key: "auto"`，而
  `ui-slots` 会拒绝同一键控插槽上重复的 `(key, priority)` 注册。两个随包 WSL 预设
  （`wsl-exec-host` 与 `wsl`）均声明 `availability: hidden` 并使用中性环境名称，
  由 WSL 工作区自动选用而不作为顶层任务模式暴露；`chat` 与 `minimal` 作为非工作区
  模式保持原样不干预。
