# 插件市场索引

[English](README.md) · 中文

社区 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
插件索引的源清单与发布产物。Harness 桌面端可在插件页的 **Discover**
标签页浏览此类索引（需先打开实验性 **Custom plugin indexes**
bundle），并从索引安装所列的精确版本。格式与规则见 Harness 的
[插件市场索引格式](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.zh.md)
agent note（中文版）。

Pages workflow 运行后，索引发布在
`https://big-dao.github.io/dsh-plugin-wsl-env/index.json` ——
应用内 **Add index source** 填这个地址即可。

## 文件

| 文件 | 作用 |
|---|---|
| `plugins.txt` | 源清单：每行一个 npm 包名或 https Git 仓库地址。 |
| `index.json` | 生成的 format-1 索引，每次再生后提交。图标过大无法内联时落在旁边的 `icons/`。 |
| `index.html` | 给人看的落地页；应用读的是 `index.json`，不是这个页面。 |

## 再生索引

索引由 Harness 的参考生成器
[`@deepseek-ai/dsh-plugin-market-generator`](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/plugin-market-generator)
生成，它需要一个 Harness checkout。在本插件仓库根目录执行：

```sh
scripts/market-regen.sh
```

脚本会克隆或更新一个浅克隆的 Harness checkout（默认
`~/.cache/dsh-market/deepseek-harness`；可用 `--checkout <dir>` 或
`DSH_MARKET_CHECKOUT` 覆盖），经 corepack 用 pnpm 安装生成器，然后对
`plugins.txt` 运行。它不执行任何插件代码 —— 生成器只拉取 manifest
与 tarball，与上游文档声明的边界一致。运行成功后提交 `index.json`
（如出现 `icons/` 一并提交）；触及 `market/` 的推送会由 `Market pages`
workflow 部署新索引。

索引未再生前保持陈旧：所列版本、dist-tags、GitHub stars 与
npm 周下载量排序值都是生成时的快照。卡片展示的内容 —— 标题、描述、
图标、作者 —— 来自各插件 locale 的 `meta` 字段与 manifest，
不来自本仓库。
