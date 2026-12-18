# 下一版 DSH 跟版清单（2026-12-18 准备）

目的：上游下一次发版（rc.5 或更高）把 pin 抬过去时，照这张清单做，
不临场排查。依据是 2026-12-18 对 harness `master`（`9e7a095561`，rc.4 已合入）
的审计与九份升级指南的审阅，结论记在 `docs/PEER-PARITY.md`
「Next-line review (2026-12-18)」。

## 何时启动

上游 `next` dist-tag 越过 `0.3.0-rc.4`，或周度 peer-canary 报
`--strict-upgrades` / preset parity 红。**不要提前对 master 适配**：
master 不是发布线，行为可能再变。

## 抬 pin 时的步骤

1. **抬版本**：`devDependencies` 的 16 个 `dsh-*`、`pnpm-workspace.yaml`
   覆盖表、`peerDependencies` 下限与 `engines.dsh`，一起动；
   `docs/PEER-PARITY.md` 加一节本次 pin bump 的对拍记录。
2. **重生成预设**：`pnpm run preset:sync --write`——它只在 `parityDiffs`
   为空时才落盘。预期变化：`delegation` 组解散（三个 `tool-subagent*`
   行升为顶层）、`workflow-ptc` 与 `tool-workflow` 移除、新增
   `progress-updates`。快照改名为
   `test/fixtures/standard.patch.dsh-<version>.yml`。
3. **删掉 ptc 残留**：`src/` 里对 `ptc-runtime` worker 的拒绝
   （`stdio.control` 路径）、`cordis.patch.yml` 的相关注释，以及
   LIMITATIONS 中英里两处「`ptc-runtime` workers 在发行版会话被拒绝」
   的段落——上游已移除该工具，拒绝逻辑成了死代码。
4. **exec-host 改名收尾**：`examples/` 的可选 exec-host 示例与
   `docs/EXEC-HOST-TOOLS*.md` 仍写 rc.4 的 `tool-exec-host` 行与
   `ctx.toolExecHosts`，改为 `exec-host-policy` / `ctx.execHostPolicy`。
   `wsl_doctor` 的双形状读取**保留下限所允许的旧形状**；只有当
   `engines.dsh` 下限 ≥ 含改名的那一版，才删掉 `selectionOf` 回退分支
   （并同步 `test/wsl-doctor-tool.test.mjs`）。审计 12 两种形状都认。
5. **全套门禁**：`pnpm run build && pnpm test`；
   `node scripts/check-upstream-contract.mjs --upstream <发布线源码树>
   --strict-upgrades` 必须全绿——指南已全部审阅，剩下的红只能是预设或接缝。
6. **接缝登记表**：对照 `docs/UPSTREAM-SEAMS.md`，`workflow-ralph-removal`
   影响第 20/25 行（沙箱拒绝与挂载顺序）；若有新审计或探测器，补行。

## 不做什么

- 不为 `progress-updates` 写任何适配，除非它在 WSL 预设下被证明有问题；
  它只是标准预设的一行，`preset:sync` 会原样包进来。
- 不在抬 pin 之前改 `examples/` 和文档里的 `tool-exec-host` 名字：
  文档必须与**当前 pin** 一致（R8 的教训）。
