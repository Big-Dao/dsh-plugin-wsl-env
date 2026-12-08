# 推广基线（E1）

每周一行，全部取公开数据：npm 的下载统计、GitHub 仓库计数、npm `latest`。这里
没有遥测，也不需要插件侧埋点；「哪个渠道带来了人」只能从各平台后台和 GitHub
traffic 看，见文末的 E2 约定。

| 日期 | npm 周下载 | npm 30 天下载 | Stars | Forks | Open issues | npm latest | 备注 |
|---|---|---|---|---|---|---|---|
| 2026-12-08 | 1838 | 6663 | 16 | 0 | 3 | 0.35.0 | 0.35.0 发布；修复 WSL 会话技能发现；演示/社交图/目录提交当周完成 |

## 记录方式

```sh
pnpm run promo:baseline            # 追加今天这一行
node scripts/promotion-baseline.mjs --dry-run   # 只看不清
```

脚本只读公开接口，缺一个接口就失败而不是写半行。日期按 UTC+08。

## 已知的口径问题

- **npm 下载量含镜像与 CI**：日曲线有 50–560 的尖峰（例如版本发布日），周值比日值稳，
  但绝对值不等于用户数。看趋势，不看单点。
- **Hub 的 `Version` 与 `last push` 是快照**：滞后一到数天，它不能当发版证据用
  （2026-12-08 它仍显示 0.33.0，已提重扫请求 #1053）。
- **dsh-plugin-shop 的 Stars/更新时间是缓存**：比 GitHub 更旧，不用来对比。

## E2：渠道归因约定

发布到站外的链接统一带 `?ref=<channel>`，`<channel>` 取值固定，便于对照 GitHub
traffic 的 referrers：

| channel | 用在 |
|---|---|
| `npm` | README 顶部与 package 内的回链 |
| `hub` | 上游 Discussions #8644 / #11251 的评论 |
| `juejin` | 掘金文章 |
| `zhihu` | 知乎回答 |
| `bilibili` | B 站视频简介 |
| `v2ex` | V2EX 分享创造 |
| `reddit` | Reddit 帖子 |
| `hn` | Show HN |
| `x` | X 帖子 |

每月看一次 GitHub → Insights → Traffic 的 referrers 与 popular content，把「带来
有效访问」的渠道留下、连续两个月为零的渠道停掉。归因只用于取舍渠道，不用于对外宣称
用户数。
