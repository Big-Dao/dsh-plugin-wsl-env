/**
 * Assertion checks for the root-plane routing filesystem's pure predicates
 * and path helpers. The class itself needs the DSH peers and a live distro —
 * covered by the probes and the GUI.
 *
 *   node test/fs-routing.test.mjs
 */
import assert from "node:assert/strict";
import { distroContains, targetIsDistro, inputIsDistro } from "../lib/fs-routing.js";
import { linuxJoin } from "../lib/paths.js";

let passed = 0;
/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Defers one check; the loop at the bottom runs each through `runCheck`.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => checks.push([name, fn]);
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const runCheck = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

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

check("linuxJoin resolves UNC absolutes, POSIX absolutes, and relatives", () => {
  assert.equal(linuxJoin("/home/andy/proj", "src/a.ts"), "/home/andy/proj/src/a.ts");
  assert.equal(linuxJoin("/home/andy/proj", "\\\\wsl.localhost\\ubuntu\\etc\\hosts"), "/etc/hosts");
  assert.equal(linuxJoin("/home/andy/proj", "/etc/hosts"), "/etc/hosts", "a POSIX absolute wins over the root");
  assert.equal(linuxJoin("/home/andy/proj", ""), "/home/andy/proj");
  assert.equal(linuxJoin("/home/andy/proj", "."), "/home/andy/proj", "dot segments normalize to the root");
  assert.equal(linuxJoin("/", "etc"), "/etc", "the root mount joins without a double slash");
});

for (const [name, fn] of checks) await runCheck(name, fn);

console.log(`\n${passed} fs-routing checks pass`);
