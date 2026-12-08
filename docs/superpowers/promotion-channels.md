# 推广渠道核对表（C2，2026-12-08 核对）

三个 DSH 生态目录的数据来源、刷新方式与当前状态。核对目的是让「发现」这一层的
信息与仓库一致，而不是猜哪家平台更有效。

| 目录 | 数据来源 | 刷新方式 | 2026-12-08 状态 | 我们做了什么 |
|---|---|---|---|---|
| [dsh-plugin.org](https://dsh-plugin.org/plugins/big-dao/dsh-plugin-wsl-env)（Plugin Hub） | 爬 GitHub `dsh-plugin` topic + manifest | 维护者定期重扫；数据勘误走 Issue | 已收录，但显示 `v0.33.0`、`last push 2026-12-05`、topics 缺 `bubblewrap` 等 | 提了重扫请求 [#1053](https://github.com/dshplugin/dsh-plugin-hub/issues/1053) |
| [dsh.deepseek404.com](https://dsh.deepseek404.com/detail.php?id=Big-Dao%2Fdsh-plugin-wsl-env)（dsh-plugin-shop） | 目录数据 + npm/GitHub 快照 | 站点定期同步 | 有详情页；卡片显示 Stars 10 / 更新 20 天前（快照滞后） | 观察，无提交入口；数据以 npm 为准，商店安装的是包本身 |
| [DSH Market Pro](https://dsh-market-pro.com/)（awesome-dsh-plugin-pro 目录） | 人工维护的 curated 目录（PR 审核） | PR → 维护者合并 | 未收录 | 按「作者自荐」规则提了 PR [#201](https://github.com/bruc3van/awesome-dsh-plugin-pro/pull/201)，同时因列表满 30 条移除了最旧一条 |
| 自建索引 | `market/index.json`（本仓库生成） | Release 工作流的 `market-index` job 自动重建 | 已含 0.35.0 | 已完成（A2） |

## 仓库侧

- GitHub topics 补齐 `bubblewrap`、`sandbox`、`wsl2-sandbox`（原 11 个 → 14 个），
  通过 API 设置并读回确认。
- 仓库 description 与 npm `description` 一致，无需改。
- README 首屏已有 22 秒演示、详情页有单图、doctor 有反馈引导 —— 新访客的
  发现→评估路径已经完整。

## 待观察

- Hub 重扫后是否显示 `v0.35.0`（预期随维护者重扫更新；若一周后仍旧，再跟进 Issue）。
- shop 快照是否随其同步周期更新。
- Market Pro PR 的审核结果。

本文只记录核对结论与动作，不记录渠道效果；效果归 E1/E2 的周度指标。

## C5：跨生态收录（2026-12-08）

选目录的标准：要么是 WSL 侧的选编列表（开发者会先在那里找工具），要么是 DSH 生态里
**人工审核**的清单（自动爬 topic 的目录已经在 C2 覆盖）。每个都是「作者提 PR →
维护者审核」，所以只提能站得住的一条事实描述，不写宣传话。

| 目录 | 规模 | 提交 | 说明 |
|---|---|---|---|
| [sirredbeard/awesome-wsl](https://github.com/sirredbeard/awesome-wsl) | 6.6k★ | [#138](https://github.com/sirredbeard/awesome-wsl/pull/138) | 加到 **WSL-Specific Development Tools**；该节已有 AI coding agent 类条目，位置匹配 |
| [0xsline/awesome-deepseek-harness](https://github.com/0xsline/awesome-deepseek-harness) | 1.4k★ | [#922](https://github.com/0xsline/awesome-deepseek-harness/pull/922) | 加到 **Security & Governance**（中英两个 README 各一行，按 contributing.md 的「一行、无徽章」要求） |
| [beancookie/awesome-dsh-plugin](https://github.com/beancookie/awesome-dsh-plugin) | 203★ | [#342](https://github.com/beancookie/awesome-dsh-plugin/pull/342) | 加到 **工具与能力 / Tools & Capabilities**，按字母序插入；两侧条目数校验一致 |

没投的：`imsai-sh/awesome-deepseek-harness-plugins`（11k+ 条，主要是自动目录 + 独立网站流程，
等人工清单的结果出来再看）、`Dominic789654/…`（10k+ 条，同样以抓取为主）、`libukai/…`（指南型，
插件是附带章节）。自动抓取类目录不需要 PR，只要 topic 在，下一轮抓取就会带上。

## 提交 PR 时踩到的三个坑

1. **默认分支不一定是 `master`**：awesome-wsl 是 `main`，第一次按 `master` 建 PR 被拒。
2. **同名仓库可能是别人的 fork**：`Big-Dao/awesome-dsh-plugin` 是另一个 org 仓库的 fork，
   往上推分支会污染它，PR 也无法跨仓库比较；用 API `POST /forks {name: …}` 建同名可控的 fork。
3. **浅克隆推不动**：`--depth 1` 的克隆在 push 时可能报 `did not receive expected object`，
   提交 PR 用 `--depth 50` 或不加深度。
