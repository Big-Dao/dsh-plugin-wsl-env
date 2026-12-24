/**
 * Assertion checks for the root-plane routing filesystem's pure predicates
 * and path helpers. The class itself needs the DSH peers and a live distro —
 * covered by the probes and the GUI.
 *
 *   node test/fs-routing.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import {
  distroContains,
  targetIsDistro,
  inputIsDistro,
  inputIsExplicitHostPath,
  rawPathRoutesToDistro,
  WslRoutingFileSystem,
} from "../lib/fs-routing.js";
import { WslFileSystem } from "../lib/wsl-filesystem.js";
import { linuxJoin } from "../lib/paths.js";

const { check, runChecks } = createCheckHarness();

check("targetIsDistro reads the target identity", () => {
  assert.equal(targetIsDistro("\\\\wsl.localhost\\ubuntu\\home\\x"), true);
  assert.equal(targetIsDistro("\\\\wsl$\\debian\\srv"), true);
  // The extended-length spelling a Windows API hands back for the same share
  // must route to the distro too: left as a "host path" it is served over 9P
  // behind the distro backend's back.
  assert.equal(targetIsDistro("\\\\?\\UNC\\wsl.localhost\\ubuntu\\home\\x"), true);
  assert.equal(targetIsDistro("C:\\proj\\a.ts"), false);
  assert.equal(targetIsDistro("/home/x"), false);
});

check("distroContains checks the distro coordinate and normalizes segments", () => {
  const parent = "\\\\wsl.localhost\\ubuntu\\home\\you\\proj";
  assert.equal(distroContains(parent, "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\a.ts"), true);
  assert.equal(distroContains(parent, parent), true, "a target contains itself");
  assert.equal(distroContains(parent, "\\\\wsl.localhost\\ubuntu\\home\\you\\proj2\\a.ts"), false, "a sibling prefix is not contained");
  assert.equal(distroContains(parent, "\\\\wsl.localhost\\debian\\home\\you\\proj\\a.ts"), false, "another distro is never contained");
  assert.equal(distroContains(parent, "C:\\proj\\a.ts"), false, "a host path is not in the distro");
  assert.equal(distroContains(parent, "\\\\wsl.localhost\\ubuntu\\home\\you\\proj\\..\\other"), false, "dot-dot segments escape");
  assert.equal(distroContains("\\\\wsl.localhost\\ubuntu\\", "\\\\wsl.localhost\\ubuntu\\etc\\hosts"), true, "the distro root contains");
  assert.equal(distroContains("\\\\wsl.localhost\\Ubuntu\\home", "\\\\wsl.localhost\\ubuntu\\home\\x"), true, "the distro name is case-insensitive on the parent");
  assert.equal(distroContains(parent, "\\\\wsl.localhost\\UBUNTU\\home\\you\\proj\\a.ts"), true, "the distro name is case-insensitive on the child too");
});

check("inputIsDistro names the distro for UNC inputs only", () => {
  assert.equal(inputIsDistro("\\\\wsl.localhost\\ubuntu\\home\\x"), true);
  assert.equal(inputIsDistro("\\\\?\\UNC\\wsl.localhost\\ubuntu\\home\\x"), true);
  assert.equal(inputIsDistro(undefined), false);
  assert.equal(inputIsDistro("C:\\proj"), false);
  // The client's resource addresses normalize UNC to forward slashes; the
  // routing must recognize that spelling on every host.
  assert.equal(inputIsDistro("//wsl.localhost/ubuntu/home/x", "win32"), true);
  assert.equal(inputIsDistro("//wsl.localhost/ubuntu/home/x", "linux"), true);
  assert.equal(inputIsDistro("//server/share/x", "win32"), false, "a non-WSL share is not a distro");
});

check("inputIsDistro reads POSIX absolutes as distro coordinates on a Windows host", () => {
  assert.equal(inputIsDistro("/home/x", "win32"), true, "a POSIX absolute has no host meaning on Windows; it is the displayPath coordinate");
  assert.equal(inputIsDistro("/home/x", "linux"), false, "on a POSIX host the same spelling is a host path");
  assert.equal(inputIsDistro("src/a.ts", "win32"), false, "a relative stays with the cwd's coordinate");
  assert.equal(inputIsDistro("C:\\proj", "win32"), false);
  assert.equal(inputIsDistro("\\\\wsl.localhost\\ubuntu\\home\\x", "linux"), true, "a UNC names the distro on every host");
});

check("inputIsExplicitHostPath names explicit host coordinates, not WSL or relative paths", () => {
  assert.equal(inputIsExplicitHostPath("Z:\\home\\alice\\a.md", "win32"), true);
  assert.equal(inputIsExplicitHostPath("c:/Users/alice/a.md", "win32"), true);
  assert.equal(inputIsExplicitHostPath("\\\\server\\share\\a.md", "win32"), true);
  assert.equal(inputIsExplicitHostPath("//server/share/a.md", "win32"), true, "the client normalizes UNC to forward slashes");
  assert.equal(inputIsExplicitHostPath("\\\\?\\UNC\\server\\share\\a.md", "win32"), true);
  assert.equal(inputIsExplicitHostPath("\\\\wsl.localhost\\ubuntu\\home\\x", "win32"), false);
  assert.equal(inputIsExplicitHostPath("//wsl.localhost/ubuntu/home/x", "win32"), false);
  assert.equal(inputIsExplicitHostPath("\\\\?\\UNC\\wsl.localhost\\ubuntu\\home\\x", "win32"), false);
  assert.equal(inputIsExplicitHostPath("/home/x", "win32"), false, "a POSIX absolute is the distro coordinate on Windows");
  assert.equal(inputIsExplicitHostPath("/home/x", "linux"), false);
  assert.equal(inputIsExplicitHostPath("docs\\a.md", "win32"), false, "a relative path inherits its cwd");
  assert.equal(inputIsExplicitHostPath("C:relative", "win32"), false, "drive-relative is not an explicit absolute host path");
  assert.equal(inputIsExplicitHostPath(undefined, "win32"), false);
  assert.equal(inputIsExplicitHostPath("", "win32"), false);
});

check("rawPathRoutesToDistro gives explicit host paths the host even under a WSL cwd", () => {
  const cwd = "\\\\wsl.localhost\\ubuntu\\home\\alice\\project";
  assert.equal(rawPathRoutesToDistro("Z:\\home\\alice\\a.md", cwd, "win32"), false, "a mapped drive is a host coordinate");
  assert.equal(rawPathRoutesToDistro("D:/work/a.md", cwd, "win32"), false);
  assert.equal(rawPathRoutesToDistro("\\\\server\\share\\a.md", cwd, "win32"), false);
  assert.equal(rawPathRoutesToDistro("//server/share/a.md", cwd, "win32"), false);
  assert.equal(rawPathRoutesToDistro("docs\\a.md", cwd, "win32"), true, "a relative path inherits the WSL cwd");
  assert.equal(rawPathRoutesToDistro("docs/a.md", cwd, "win32"), true);
  assert.equal(rawPathRoutesToDistro("/home/alice/a.md", cwd, "win32"), true);
  assert.equal(rawPathRoutesToDistro("\\\\wsl.localhost\\ubuntu\\home\\a.md", "F:\\project", "win32"), true, "a WSL UNC wins over a host cwd");
  assert.equal(rawPathRoutesToDistro("\\\\wsl$\\ubuntu\\home\\a.md", "F:\\project", "win32"), true);
  assert.equal(rawPathRoutesToDistro("\\\\?\\UNC\\wsl.localhost\\ubuntu\\home\\a.md", cwd, "win32"), true);
  assert.equal(rawPathRoutesToDistro("//wsl.localhost/ubuntu/home/a.md", cwd, "win32"), true);
  assert.equal(rawPathRoutesToDistro("Z:\\home\\a.md", "F:\\project", "win32"), false, "an explicit host path stays on the host");
  assert.equal(rawPathRoutesToDistro("relative.md", undefined, "win32"), false);
  assert.equal(rawPathRoutesToDistro("relative.md", "F:\\project", "win32"), false);
  assert.equal(rawPathRoutesToDistro("/home/a.md", "/proj/linux", "linux"), false, "on a POSIX host /home/x is a host path");
});

check("linuxJoin resolves UNC absolutes, POSIX absolutes, and relatives", () => {
  assert.equal(linuxJoin("/home/andy/proj", "src/a.ts"), "/home/andy/proj/src/a.ts");
  assert.equal(linuxJoin("/home/andy/proj", "\\\\wsl.localhost\\ubuntu\\etc\\hosts"), "/etc/hosts");
  assert.equal(linuxJoin("/home/andy/proj", "/etc/hosts"), "/etc/hosts", "a POSIX absolute wins over the root");
  assert.equal(linuxJoin("/home/andy/proj", ""), "/home/andy/proj");
  assert.equal(linuxJoin("/home/andy/proj", "."), "/home/andy/proj", "dot segments normalize to the root");
  assert.equal(linuxJoin("/", "etc"), "/etc", "the root mount joins without a double slash");
});

check("drive-mounted targets answer Windows paths while distro paths keep UNC", () => {
  const router = Object.create(WslRoutingFileSystem.prototype);
  const wslFs = Object.create(WslFileSystem.prototype);
  const drive = {
    targetKey: "\\\\wsl.localhost\\ubuntu\\mnt\\c\\Users\\andyz\\proj\\on-app.dsh",
    displayPath: "/mnt/c/Users/andyz/proj/on-app.dsh",
  };
  const home = {
    targetKey: "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\main.ts",
    displayPath: "/home/andy/proj/main.ts",
  };
  assert.equal(router.processPath(drive), "C:\\Users\\andyz\\proj\\on-app.dsh");
  assert.equal(wslFs.processPath(drive), "C:\\Users\\andyz\\proj\\on-app.dsh");
  assert.equal(router.processPath(home), home.targetKey);
  assert.equal(wslFs.processPath(home), home.targetKey);
  assert.equal(router.processPath({ targetKey: "C:\\Users\\andyz\\proj", displayPath: "C:\\Users\\andyz\\proj" }), "C:\\Users\\andyz\\proj");
  assert.equal(router.processPath({ targetKey: "\\\\wsl.localhost\\ubuntu\\mnt\\wsl\\x", displayPath: "/mnt/wsl/x" }), "\\\\wsl.localhost\\ubuntu\\mnt\\wsl\\x");

  // The session filesystem's synchronous host-path mapping must round-trip a
  // Windows-native file the same way (this seam does not need a live distro).
  const hostMapper = Object.create(WslFileSystem.prototype);
  for (const [key, value] of Object.entries({
    wslConfig: { distro: "", cwd: "", wslPath: "wsl.exe", restrictToDistro: true },
    resolvedDistro: "ubuntu",
    resolvedHome: "/home/andy",
    resolvedHomes: new Map([["ubuntu", "/home/andy"]]),
  })) Object.defineProperty(hostMapper, key, { value, writable: true });
  assert.equal(hostMapper.processPathFromHostPath(drive.targetKey), "C:\\Users\\andyz\\proj\\on-app.dsh");
  assert.equal(hostMapper.processPathFromHostPath("C:\\Users\\andyz\\proj\\on-app.dsh"), "C:\\Users\\andyz\\proj\\on-app.dsh");
  assert.equal(hostMapper.processPathFromHostPath(home.targetKey), home.targetKey);
  assert.equal(hostMapper.processPathFromHostPath("\\\\wsl.localhost\\ubuntu\\mnt\\wsl\\x"), "\\\\wsl.localhost\\ubuntu\\mnt\\wsl\\x");
});

check("remote placeholder cwd maps to its distro UNC cwd for POSIX resolve and lstat", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "dsh-fs-routing-placeholder-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-Debian",
    cwd: "/home/u/project",
    directory: "project",
  }));
  try {
    /** @type {Array<{ op: string, path: string, cwd?: string }>} */
    const seen = [];
    const fakeDistro = {
      resolve: async (/** @type {string} */ path, /** @type {{ cwd?: string } | undefined} */ opts) => { seen.push({ op: "resolve", path, cwd: opts?.cwd }); return { targetKey: "k", displayPath: path }; },
      lstat: async (/** @type {string} */ path, /** @type {{ cwd?: string } | undefined} */ opts) => { seen.push({ op: "lstat", path, cwd: opts?.cwd }); return { type: "file", version: "1" }; },
    };
    const router = Object.create(WslRoutingFileSystem.prototype);
    router.remoteWorkspaceStore = store;
    router.routeContext = { get: () => undefined };
    router.distroBackend = fakeDistro;
    await router.resolve("\\\\wsl.localhost\\Debian\\home\\u\\project\\a.md", { cwd: placeholder });
    await router.lstat("\\\\wsl.localhost\\Debian\\home\\u\\project\\a.md", { cwd: placeholder });
    assert.deepEqual(seen, [
      { op: "resolve", path: "\\\\wsl.localhost\\Debian\\home\\u\\project\\a.md", cwd: "\\\\wsl.localhost\\Debian\\home\\u\\project" },
      { op: "lstat", path: "\\\\wsl.localhost\\Debian\\home\\u\\project\\a.md", cwd: "\\\\wsl.localhost\\Debian\\home\\u\\project" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await runChecks("fs-routing");
