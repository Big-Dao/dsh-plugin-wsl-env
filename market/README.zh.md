# 插件市场索引

[English](README.md) · 中文

社区 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
插件索引的源清单与发布产物。Harness 桌面端可在 Plugins 页面的 **Discover**
标签页浏览此类索引（需先启用实验性 **Custom plugin indexes**
bundle），并从索引直接安装指定版本。格式与规范见 Harness 的
[插件市场索引格式](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/implemented/feature/2026-10-02-plugin-market-index-format.zh.md)
agent note（中文版）。

Pages 工作流运行后，索引将发布至
`https://big-dao.github.io/dsh-plugin-wsl-env/index.json`——在应用内
**Add index source** 中填入该地址即可。

## 文件

| 文件 | 说明 |
|---|---|
| `plugins.txt` | 源清单：每行记录一个 npm 包名或 https Git 仓库地址。 |
| `index.json` | 生成的 format-1 索引文件，每次重新生成后提交；体积过大的图标会外置到旁边的 `icons/` 目录。 |
| `index.html` | 面向人工浏览的引导页面；桌面应用读取的是 `index.json`。 |

## 重新生成索引

索引由 Harness 参考生成器
[`@deepseek-ai/dsh-plugin-market-generator`](https://github.com/deepseek-ai/deepseek-harness/tree/master/apps/plugin-market-generator)
生成，运行需访问一份 Harness 仓库检出目录。在插件仓库根目录执行：

```sh
scripts/market-regen.sh
```

脚本会克隆或更新一份浅克隆的 Harness 仓库（默认位于
`~/.cache/dsh-market/deepseek-harness`，可通过 `--checkout <dir>` 或
`DSH_MARKET_CHECKOUT` 覆盖），通过 Corepack 使用 pnpm 安装生成器（宿主没有
Corepack 时按 Harness 仓库锁定的版本回退到 `npx -y pnpm@<version>`），并对
`plugins.txt` 执行生成。整个过程不执行任何插件代码——生成器仅读取 manifest
与 tarball，符合上游文档声明的安全边界。执行完成后提交 `index.json`
（以及新产生的 `icons/`）；凡涉及 `market/` 的推送均会触发 `Market pages`
工作流部署更新后的索引。

发版流程会自动做这件事：`Release` 工作流在 npm 开始提供新版本后运行同一脚本，
索引有变化就以 `Regenerate the market index for <version>` 提交到 `main`，
继而触发 `Market pages` 部署。手动重新生成仍可用于刷新 GitHub stars 与 npm 周下载量
这类排序快照。

未重新生成前，索引保持上次构建时的快照状态（所列版本、dist-tags、GitHub stars 与
npm 周下载量均非实时数据）。索引卡片展示的标题、描述、图标和作者均来源于各插件
locale 目录中的 `meta` 字段与 manifest，而不从本仓库硬编码。
