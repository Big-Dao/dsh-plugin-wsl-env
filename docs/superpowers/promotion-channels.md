# 推广渠道核对表（C2，2026-12-08 核对；C6 全量盘点见文末）

DSH 生态目录的数据来源、刷新方式与状态。核对目的是让「发现」这一层的信息与仓库一致，
而不是猜哪家平台更有效。

## C2：三个目录（2026-12-08）

| 目录 | 数据来源 | 刷新方式 | 2026-12-08 状态 | 我们做了什么 |
|---|---|---|---|---|
| [dsh-plugin.org](https://dsh-plugin.org/plugins/big-dao/dsh-plugin-wsl-env)（Plugin Hub） | 爬 GitHub `dsh-plugin` topic + manifest | 维护者定期重扫；数据勘误走 Issue | 已收录，但显示 `v0.33.0`、`last push 2026-12-05`、topics 缺 `bubblewrap` 等 | 提了重扫请求 [#1053](https://github.com/dshplugin/dsh-plugin-hub/issues/1053)，维护者已重扫 |
| [dsh.deepseek404.com](https://dsh.deepseek404.com/detail.php?id=Big-Dao%2Fdsh-plugin-wsl-env)（dsh-plugin-shop） | 目录数据 + npm/GitHub 快照 | 站点定期同步 | 有详情页；卡片显示 Stars 10 / 更新 20 天前（快照滞后） | 观察，无提交入口；数据以 npm 为准 |
| [DSH Market Pro](https://dsh-market-pro.com/)（awesome-dsh-plugin-pro 目录） | 人工维护的 curated 目录（PR 审核） | PR → 维护者合并 | 未收录 | 按「作者自荐」规则提了 PR [#201](https://github.com/bruc3van/awesome-dsh-plugin-pro/pull/201)，12-10 合并 |
| 自建索引 | `market/index.json`（本仓库生成） | Release 工作流的 `market-index` job 重建 | 已含 0.35.0 | 已完成（A2）；12-29 发现部署停更，见 C6 |

## C5：跨生态收录（2026-12-08）

选目录的标准：要么是 WSL 侧的选编列表，要么是 DSH 生态里**人工审核**的清单。

| 目录 | 规模 | 提交 | 说明 |
|---|---|---|---|
| [sirredbeard/awesome-wsl](https://github.com/sirredbeard/awesome-wsl) | 6.6k★ | [#138](https://github.com/sirredbeard/awesome-wsl/pull/138) | PR 12-27 被关，但维护者已把条目手动加进 README（12-29 核对） |
| [0xsline/awesome-deepseek-harness](https://github.com/0xsline/awesome-deepseek-harness) | 1.4k★ | [#922](https://github.com/0xsline/awesome-deepseek-harness/pull/922) | 12-16 合并 |
| [beancookie/awesome-dsh-plugin](https://github.com/beancookie/awesome-dsh-plugin) | 205★ | [#342](https://github.com/beancookie/awesome-dsh-plugin/pull/342) → [#377](https://github.com/beancookie/awesome-dsh-plugin/pull/377) | #342 由作者本人 12-27 关闭，12-29 重提为 #377 |

## C6：多市场全量盘点（2026-12-29）

用 `gh search repos` 扫 topic `dsh-plugin` 与「awesome dsh / dsh plugin market」关键词，
共盘出 30+ 个 awesome 列表与 20+ 个市场站/索引，逐个核对数据源。结论：**头部渠道早已覆盖，
长尾多数靠 topic 自动抓取**；真正需要动手的是少数人工审核列表与自建索引的部署。

### 已收录（无需动作）

| 渠道 | ★ | 证据 | 备注 |
|---|---|---|---|
| [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)（awesome-dsh-plugin.com） | 27.2k | `data/plugins/Big-Dao__dsh-plugin-wsl-env.yml`，分类 `wsl`；PR #21610 已于 12-07 合并 | **dsh-market 的唯一目录源**，也是 Sanqi-normal、realguan 等下游的源 |
| [dsh-market](https://github.com/dsh-market/dsh-market)（创意工坊） | 15.6k | 目录即上面的注册表 | 无需单独提交 |
| [bruc3van/awesome-dsh-plugin-pro](https://github.com/bruc3van/awesome-dsh-plugin-pro)（dsh-market-pro.com） | 550 | `data/featured.json` + SHOWCASE.md | featured / editor's picks |
| [dshplugin/dsh-plugin-hub](https://github.com/dshplugin/dsh-plugin-hub)（dsh-plugin.org 主站） | 622 | [详情页](https://dsh-plugin.org/plugins/big-dao/dsh-plugin-wsl-env)，v0.44.0 | 主站 topic 每日抓取；**hub 一键安装目录另需 README 收录声明**，见下 |
| dsh.deepseek404.com（dsh-plugin-shop） | — | [详情页](https://dsh.deepseek404.com/detail.php?id=Big-Dao%2Fdsh-plugin-wsl-env) | topic 自动 |
| mydsh.dev（uluckystar） | 5 | `api/plugin/meta?repo=Big-Dao/dsh-plugin-wsl-env` → ok | topic 自动 |
| Dominic789654/awesome-deepseek-harness | 475 | `docs/categories/harnesses-and-runtimes.md:1055` + `data/catalog.json` | 自动 |
| dshworks/awesome-dsh-plugins | 39 | `data/plugins.json`，status verified | 自动 + 人工验证 |
| cccakeee/awesome-dsh-plugins | 14 | `data/verified-plugins.csv:3054` | 自动 |
| fendouai/awesome-deepseek-harness | 73 | `data/integrations.json[944]`（stars 2、中文描述为英文，已过期） | 本轮提修正 PR |
| sirredbeard/awesome-wsl | 6.6k | README 已含条目 | 见 C5 |
| 0xsline/awesome-deepseek-harness | 1.4k | PR #922 已合并 | 见 C5 |
| 其他自动源 | — | dsh-plugin.market（0326）、losebird、bradeGithub、REALOIYO、chnjames、AwesomeHou、YELEBAI | 均 topic/npm 自动，已含 |

### 本轮提交（2026-12-29，账号 Big-Dao）

| 渠道 | ★ | 提交 | 状态 |
|---|---|---|---|
| beancookie/awesome-dsh-plugin | 205 | [PR #377](https://github.com/beancookie/awesome-dsh-plugin/pull/377)（重提 #342，两个 README 各一行） | open；该列表 10 月后未合并任何 PR，120 个积压 |
| imsai-sh/awesome-deepseek-harness-plugins（deepseek1024.com） | 441 | [PR #1343](https://github.com/imsai-sh/awesome-deepseek-harness-plugins/pull/1343)（`catalog/plugins/big-dao--dsh-plugin-wsl-env.json`） | open；静态校验通过后**自动合并** |
| AdamPlatin123/dsh-plugin-radar | 1510 | [PR #2187](https://github.com/AdamPlatin123/dsh-plugin-radar/pull/2187)（PLUGINS.md 单插件表加一行） | open |
| walkinglabs/awesome-deepseek-harness-plugins | 64 | [PR #196](https://github.com/walkinglabs/awesome-deepseek-harness-plugins/pull/196)（双语 README 各一行） | open；该列表 12-27 仍在合并 |
| kejixiaoliang/awesome-dsh-plugins | 99 | [PR #348](https://github.com/kejixiaoliang/awesome-dsh-plugins/pull/348)（`plugins/infrastructure-dev.md` + 英文描述） | open |
| Herdeny/awesome-dsh-plugins-2027 | 12 | [PR #28](https://github.com/Herdeny/awesome-dsh-plugins-2027/pull/28)（双语 README + recent-additions） | open；自荐需热度证据，正文已附 |
| fendouai/awesome-deepseek-harness | 73 | [PR #162](https://github.com/fendouai/awesome-deepseek-harness/pull/162)（修正过期条目） | open |
| TimeMachineLab/awesome-deepseek-harness-zh | 28 | [issue #19](https://github.com/TimeMachineLab/awesome-deepseek-harness-zh/issues/19)（推荐项目模板） | open |
| leenkcool/Blue-Whale-Harness | 214 | [issue #353](https://github.com/leenkcool/Blue-Whale-Harness/issues/353)（catalog-intake） | open |
| awesome-deepseekharness/awesome-deepseek-harness | 61 | [PR #300](https://github.com/awesome-deepseekharness/awesome-deepseek-harness/pull/300) | **被 pr-spam-guard 自动关闭**，见下 |

### 仓库侧修复

- **自建 Pages 索引停在三版之前**：`release.yml` 的 `market-index-commit` 用 `GITHUB_TOKEN` 提交
  `market/index.json`，而 GITHUB_TOKEN 的 push 不触发其他工作流，`pages-market.yml` 的
  `push: market/**` 因此在 0.43.0–0.45.0 三次发版后都保持沉默。已手动 dispatch 一次部署到
  0.45.0；根因修复见 PR #183（独立最小权限 job 显式 `gh workflow run`，附守卫测试）。
- **dsh-plugin.org 精选目录的硬门槛**：该站[提交页](https://dsh-plugin.org/zh/submit)要求 README
  原样包含「本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。」
  并含 `dsh plugin --profile web add <包名>`。PR #184 补齐两者；合并后再按其模板提
  「[插件提交]」issue（category 建议「工具与能力 tools」）。

### 本轮踩到的坑

1. **反刷机器人按账号 14 天内的 PR 总量判定**：awesome-deepseekharness 的 `pr-spam-guard.yml`
   在 opened 后 14 秒关闭了 #300——账号 14 天内 14 个 PR、其中 6 个投向 awesome-* 列表，
   触发 awesomeBlast(≥5) + volumeBlast(≥10)。**此后 14 天不要再从 Big-Dao 向 awesome-* 列表提
   PR**；#300 等窗口过期后重提，或联系维护者说明误判。并行 agent 同时投稿前先查这条。
2. **同名 fork 可能指向另一个仓库**：`Big-Dao/awesome-dsh-plugin` 是 awesome-dsh-plugin org 的
   fork、`Big-Dao/awesome-deepseek-harness` 是 0xsline 的、`Big-Dao/awesome-deepseek-harness-plugins`
   是 imsai-sh 的。用 `gh api repos/Big-Dao/<name> --jq .parent.full_name` 核对 parent 后再推，
   冲突时用 `POST /forks {name: <别名>}` 建别名 fork。
3. **大仓库要 sparse + blobless 克隆**：dsh-plugin-radar 有上千个快照文件，普通克隆在 tmpfs 上
   写满；`--depth 50 --filter=blob:none --sparse` 再 `sparse-checkout set --no-cone '/文件'` 即可，
   PR diff 只含目标文件。
4. **issue 模板要求的标签可能不存在于仓库**：`--label` 失败会让 `gh issue create` 中止，
   去掉标签重建即可（其他投稿者的 issue 也无标签）。

### 待观察

- imsai #1343 是否自动合并；Hub 一键安装目录在 PR #184 合并 + 提 issue 后是否出现。
- losebird `registry/curated/`、NanmiCoder（无流程）、dsh-plugins/dsh-plugin-market（0★）
  三个低价值入口本轮跳过；jqueryscript 要求 ≥30★（当前 28）未投。
- 外部表单 cordis.run/submit（web-casa）与 dshplugin.dev/submit（arkyu2077）需浏览器提交，未做。

本文只记录核对结论与动作，不记录渠道效果；效果归 E1/E2 的周度指标
（[promotion-baseline.md](promotion-baseline.md)）。
