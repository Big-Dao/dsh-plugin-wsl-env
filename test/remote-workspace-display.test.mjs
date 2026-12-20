import assert from "node:assert/strict";
import test from "node:test";
import { localToRemotePath, remoteToLocalPath } from "../client/remote-workspace-display.js";
test("remote workspace display paths map placeholder prefix to native WSL path and back", () => {
  /** @type {{localPath:string,remoteCwd:string}} */
  const m = { localPath: "C:\\Users\\you\\.dsh\\remote-workspaces\\0123456789abcdef\\proj", remoteCwd: "/home/you/proj" };
  assert.equal(localToRemotePath(m, m.localPath), "/home/you/proj");
  assert.equal(localToRemotePath(m, m.localPath + "\\src\\index.ts"), "/home/you/proj/src/index.ts");
  assert.equal(remoteToLocalPath(m, "/home/you/proj"), m.localPath);
  assert.equal(remoteToLocalPath(m, "/home/you/proj/src/index.ts"), m.localPath + "\\src\\index.ts");
  assert.equal(localToRemotePath(m, "C:\\other\\folder"), "C:\\other\\folder");
  assert.equal(remoteToLocalPath(m, "/other/path"), "/other/path");
});
