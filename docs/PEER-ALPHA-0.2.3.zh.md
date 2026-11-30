# P0.1 peer 核对：0.2.3-alpha.3 线适配发现（2026-11-30）

[English](PEER-ALPHA-0.2.3.md)

状态：**scratch 验证发现；2026-12-01 已应用**。承接
[下一步计划](NEXT-STEPS-PLAN.zh.md) P0.1。本机应用已升级到 0.2.3-alpha.3；
§2 配方与 §4 适配清单已落工作树并同步运行镜像，`pnpm test` 全链绿，
desktop profile 已切 link: 镜像。§5/§6 保留为升级前写就的应用约束记录。
中文页为权威。

## 1. 触发与两个升级阻塞

用户请求升级本机到 0.2.3-alpha.3。核对发现两个硬阻塞：

1. **peer 不匹配**（宿主自带 semver 7.8.5 实测）：插件 peer 下限
   `>=0.2.2-rc.5` **不匹配** `0.2.3-alpha.3`（`satisfies` = false；预发布版
   在更高 tuple 上被 semver 排除）。宿主严格校验 peer → 直接升级会拒载插件，
   WSL 路由失效。
2. **无公开 alpha.3 Windows 安装器**：GitHub release `dsh-v0.2.3-alpha.3`
   （2026-11-28）仅源码 zip/tar.gz + attestation；CDN
   `download.deepseek.com/dsh-desk/bin/win-x64/{alpha,nightly,stable}/…0.2.3-alpha.3…exe`
   全 404；内置更新器 `nightly.yml` 实际服务 stable 0.2.2-rc.5。升级桌面应用
   需从源码构建或内部/CI 构建。

## 2. 完整 alpha 线配方（npm 核对）

alpha.3 是一次**完整框架迁移**，不只是 dsh-* bump：

| 包 | rc.5（现状） | alpha.3 线 | 依据 |
|---|---|---|---|
| `@deepseek-ai/dsh-*`（含 dsh-sandbox-policy） | 0.2.2-rc.5 | **0.2.3-alpha.3** | alpha dist-tag |
| `@deepseek-ai/cordis` | 4.1.0 | **4.2.0-alpha.2** | dsh-fs alpha.3 peer `~4.2.0-alpha.2` |
| `@deepseek-ai/cordis-plugin-include` | 1.1.0 | **1.2.0-alpha.2** | next dist-tag |
| `@deepseek-ai/cordis-plugin-loader` | 1.1.0 | **1.2.0-alpha.2** | next dist-tag |
| `@deepseek-ai/schemastery` | 3.19.0 | **3.20.0-alpha.2** | dsh-tools alpha.3 dep `~3.20.0-alpha.2` |

**只 bump dsh-* 会构建失败**：canary `--tag alpha`（仅移 dsh-*）报 TS2883
（schemastery 3.20.0-alpha.2 的 `Schema` 类型不可移植，14 个 src 文件的
`Config` 推断类型需注解）。对齐 cordis/schemastery 后该错误消失。

## 3. scratch 验证结果（完整配方）

在 scratch 树（不动工作树）应用完整配方后跑 `scratchSteps`：

| 步骤 | 结果 |
|---|---|
| `pnpm install` | **PASS** |
| `pnpm run lint:build`（src/ strict 构建） | **PASS**——**插件源码对 alpha 线构建干净**，TS2883 消失 |
| `pnpm run lint:types`（test/** + types/*.d.ts） | **FAIL**——24 个 TS 错误，全在测试文件 |
| `pnpm run test:unit` | 未跑（lint:types 先失败，scratchSteps 止步） |

**lint:types 失败明细**（cordis-plugin-include 1.2 API 变更）：

| 文件 | 错误数 | 原因 |
|---|---|---|
| test/composition.test.mjs | 14 | `entryListSchema` 导出变更（TS2614/2339）；`applyEntryPatches` 返回 `PatchResult`（不再是数组，无 `.filter`/`.find`）；隐式 any（TS7006） |
| test/cwd-prompt.test.mjs | 3 | 同上 |
| test/cwd-prompt-tool.test.mjs | 2 | 同上 |
| test/locales-examples.test.mjs | 1 | `entryListSchema` 无该导出成员 |
| test/bundle-mount.test.mjs | 1 | 同上 |

错误码分布：TS2339×9、TS7006×10、TS2614×4、TS2345×1。**无 src/ 错误**。

## 4. 适配清单

1. **cordis-plugin-include 1.2 API 迁移**（5 个测试文件）：
   `entryListSchema` 导出形状变更（按 TS2614 提示改为默认导入或新路径）；
   `applyEntryPatches` 返回 `PatchResult` 对象——把数组式 `.filter`/`.find`/
   索引改为新 API；补类型注解消除隐式 any。
2. **peer-floor 单测断言**（test/peers.test.mjs）：硬编码 `>=0.2.2-rc.5`
   的正则/期望随 floor 抬高更新（首轮验证已见 2 处 FAIL）。
3. **重跑 test:unit**：types 修复后跑完整单测，确认 cordis 4.2 + include/
   loader 1.2 下**根文件系统经 Loader 挂载**恢复正常（旧 include/loader 1.1.0
   时 bundle-mount "composed row is an entry" 0≠14、composition 路由挂载
   false——疑为 include/loader 版本错配，1.2 对齐后待确认），并收集其余运行时 delta。
4. **src/ 预期改动小**：lint:build 已干净；运行时适配以测试与组合面为主。

## 5. 应用约束与 floor 政策（待裁决）

- **运行应用是 rc.5，升级暂缓**：alpha-only peer（`>=0.2.3-alpha.3`、
  cordis `~4.2.0-alpha.2`）**不匹配 rc.5**。若现在 bump 工作树并
  `sync:windows`，rc.5 宿主拒载插件 → 弄坏运行会话。故 **bump + 适配 +
  sync 留到升级时**；工作树/镜像保持 rc.5。
- **floor 政策**：抬到 alpha-only（放弃 rc.5）还是用跨线 range（同时容纳
  rc.5 与 alpha.3）？cordis `~4.2.0-alpha.2` 与 4.1.0 无法用 tilde 跨线；
  跨线需 union range 且代码须两线兼容。建议升级时切 alpha-only（与目标
  应用一致），rc.5 支持由旧插件版本承载。
- 适配可在分支/scratch 先行完成并验证，升级时合并 + sync。

## 6. 下一步

1. 在分支/scratch 完成 §4 适配（include 1.2 API + peer 断言），重跑
   `pnpm test` 全链对 alpha 线绿。
2. 明确 alpha.3 桌面安装器来源（源码构建 / 内部 feed）。
3. 升级时：应用 peer bump + 适配 → `pnpm run build` → `sync:windows` →
   升级应用 → 重启 → 闭合探针套件验证。
4. 更新 [PEER-PARITY](PEER-PARITY.md) 与计划 P0.1 状态。

## 参考

- [下一步计划](NEXT-STEPS-PLAN.zh.md)（P0.1）、
  [environment-wsl 重构设计](ENVIRONMENT-WSL-REFACTOR.zh.md)
- [peer 对拍](PEER-PARITY.md)、[迁移政策](MIGRATION.zh.md)、
  [peer-canary 脚本](../scripts/peer-canary.mjs)
- 上游 release：[dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)
