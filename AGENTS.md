# AGENTS.md — dsh-plugin-wsl-env

- 结论先行、简洁中文；修改 `src/` 或 `client/` 后运行 `pnpm run build && pnpm test`，禁止手改 `lib/` 或 `client.js`。
- 维护隔离/执行逻辑时保持驻留 agent 与 `executeOneShot`（`src/wsl-shell.ts`）行为一致；跨协议修改须同步 `src/agent-protocol.ts`、`agent/wsl-agent.sh` 与 `agent/native/crate/`。
- 双语文档先改中文再对齐英文；对外契约保持 `enforcement: "partial"`，文件失败关闭为 `FS_IO_ERROR`。
- 桌面联调前运行 `pnpm run sync:windows` 并重启 DSH；推送后用 `git ls-remote` 确认。
