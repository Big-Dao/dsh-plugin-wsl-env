/**
 * Regression checks for #174 item 5: forward-slash UNC classification and
 * leading-separator normalization across paths and windows-path-core.
 *
 *   node --test test/fs-paths-174.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { isRelativeWorldPath, isWorldPathUnder, toLinuxPath, toWorldPath, uncToPosix } from "../lib/paths.js";
import { mappedWindowsPath, parseWslUnc } from "../lib/windows-path-core.js";

const MAPPING = { drive: "Z:", root: "Z:\\", distro: "Ubuntu-24.04", unc: "\\\\wsl.localhost\\Ubuntu-24.04" };

test("a forward-slash foreign UNC is absolute, not relative and not a Linux path", () => {
  assert.equal(isRelativeWorldPath("//server/share/dir"), false);
  assert.equal(isRelativeWorldPath("//server/share"), false);
  assert.equal(isRelativeWorldPath("//wsl.localhost/ubuntu/home"), false);
  assert.equal(toWorldPath("//server/share/dir", { distro: "ubuntu", cwd: "/home/andy" }), "\\\\server\\share\\dir");
  assert.equal(toWorldPath("//server/share/dir/", { distro: "ubuntu", cwd: "/home/andy" }), "\\\\server\\share\\dir\\");
  assert.equal(toLinuxPath("//server/share/dir"), "//server/share/dir", "a foreign share cannot be mapped into the distro and is left unchanged");
  assert.equal(toLinuxPath("\\\\server\\share\\dir"), "\\\\server\\share\\dir");
  assert.equal(uncToPosix("//server/share/dir"), undefined);
  assert.equal(isWorldPathUnder("//server/share/a.txt", "//server/share"), true);
  assert.equal(isWorldPathUnder("//server/share-smash/a.txt", "//server/share"), false);
});

test("forward-slash WSL UNC keeps the existing distro behavior", () => {
  assert.equal(toWorldPath("//wsl.localhost/ubuntu/home/andy", { distro: "ubuntu" }), "\\\\wsl.localhost\\ubuntu\\home\\andy");
  assert.deepEqual(uncToPosix("//wsl.localhost/ubuntu/home/andy"), { distro: "ubuntu", linuxPath: "/home/andy" });
  assert.equal(toLinuxPath("//wsl.localhost/ubuntu/home/andy"), "/home/andy");
});

test("uncToPosix folds a leading double slash and duplicate separators", () => {
  assert.deepEqual(uncToPosix("\\\\wsl.localhost\\ubuntu\\\\home\\andy"), { distro: "ubuntu", linuxPath: "/home/andy" });
  assert.deepEqual(uncToPosix("//wsl.localhost/ubuntu//home//andy"), { distro: "ubuntu", linuxPath: "/home/andy" });
  assert.deepEqual(uncToPosix("\\\\wsl.localhost\\ubuntu"), { distro: "ubuntu", linuxPath: "/" });
  assert.deepEqual(uncToPosix("//wsl.localhost/ubuntu/"), { distro: "ubuntu", linuxPath: "/" });
});

test("windows-path-core rejects foreign forward-slash UNC and folds WSL duplicates", () => {
  assert.equal(mappedWindowsPath("//server/share/x.md", MAPPING), undefined);
  assert.equal(mappedWindowsPath("//server/share/x.md", MAPPING, "\\\\wsl.localhost\\Ubuntu-24.04\\home"), undefined);
  assert.equal(mappedWindowsPath("//wsl.localhost/Ubuntu-24.04/home/alice/a.md", MAPPING), "Z:\\home\\alice\\a.md");
  assert.deepEqual(parseWslUnc("//wsl.localhost/Ubuntu-24.04//home//alice"), { distro: "Ubuntu-24.04", linuxPath: "/home/alice" });
});
