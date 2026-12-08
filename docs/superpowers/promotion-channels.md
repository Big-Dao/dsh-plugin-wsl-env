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
