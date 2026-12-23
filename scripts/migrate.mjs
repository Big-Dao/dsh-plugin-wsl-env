#!/usr/bin/env node
import { appendMigrationRequest, readMigrationJournal, workspaceMigrationPaths } from "../lib/workspace-migration-state.js";

const paths = workspaceMigrationPaths();
const [command, workspaceId] = process.argv.slice(2);

if (command === "list") {
  const journal = readMigrationJournal(paths.state);
  if (journal === undefined) {
    console.log("no workspace migration state");
    process.exit(0);
  }
  for (const entry of Object.values(journal.entries)) {
    console.log(`${entry.state}\t${entry.workspaceId}\t${entry.title}\t${entry.reason ?? ""}`);
  }
  process.exit(0);
}

if (command === "retry" || command === "rollback") {
  if (typeof workspaceId !== "string" || workspaceId.length === 0) {
    console.error(`usage: dsh-wsl-migrate ${command} <workspaceId>`);
    process.exit(2);
  }
  appendMigrationRequest(paths.requests, { action: command, workspaceId, requestedAt: new Date().toISOString() });
  console.log(`queued ${command} for ${workspaceId}; restart DeepSeek Harness to apply`);
  process.exit(0);
}

console.error("usage: dsh-wsl-migrate list | retry <workspaceId> | rollback <workspaceId>");
process.exit(2);
