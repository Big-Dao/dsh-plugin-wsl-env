/**
 * Assertion checks for the pure path-translation layer. No test framework and
 * no DSH imports, so this runs anywhere Node runs:
 *
 *   node test/paths.test.mjs
 */
import assert from "node:assert/strict";
import { hostJoinedPosixPath, isAnotherDistrosUnc, isHostAsarPath, isRelativeWorldPath, isUnderDistro, isWorldPathUnder, isWslUnc, linuxMountToWindows, linuxPathContains, normalizeLinuxPath, toDisplayPath, toLinuxPath, toWorldPath, uncToPosix, windowsToLinuxMount } from "../lib/paths.js";

const UNC = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
let passed = 0;
/**
 * Runs one check now, printing its verdict; a throw fails the process exit code.
 * @param {string} name - the check's name.
 * @param {() => void | Promise<void>} fn - the check's assertions.
 */
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

check("isWslUnc accepts both share spellings", () => {
  assert.equal(isWslUnc(UNC), true);
  assert.equal(isWslUnc("\\\\wsl$\\ubuntu\\home"), true);
  assert.equal(isWslUnc("C:\\Users"), false);
  assert.equal(isWslUnc("/home/andy"), false);
  // The client's resource addresses normalize UNC to forward slashes.
  assert.equal(isWslUnc("//wsl.localhost/ubuntu/home/andy/proj"), true);
  assert.equal(isWslUnc("//wsl$/ubuntu/home"), true);
  assert.equal(isWslUnc("//server/share/file"), false, "a non-WSL UNC is not a distro identity");
  assert.equal(isWslUnc("/wsl.localhost/ubuntu/home"), false, "a single slash is a POSIX path, not a share");
});

check("the extended-length UNC spelling names the same distro share", () => {
  // Windows APIs hand this form back for a UNC path (Node's
  // `fs.realpath.native`): it must read as the distro, not as a host path the
  // distro would be routed around for.
  const extended = "\\\\?\\UNC\\wsl.localhost\\ubuntu\\home\\andy\\proj";
  assert.equal(isWslUnc(extended), true);
  assert.deepEqual(uncToPosix(extended), { distro: "ubuntu", linuxPath: "/home/andy/proj" });
  assert.equal(isWslUnc("//?/UNC/wsl$/ubuntu/home"), true, "either separator style");
  assert.equal(toLinuxPath(extended), "/home/andy/proj");
  assert.equal(isAnotherDistrosUnc(extended, "debian"), true, "the cross-distro fences see it too");
  assert.equal(isAnotherDistrosUnc(extended, "ubuntu"), false);
  // An extended-length DRIVE path is the host's own, and stays one.
  assert.equal(isWslUnc("\\\\?\\C:\\Users\\andy"), false);
});

check("uncToPosix extracts distro and Linux path", () => {
  assert.deepEqual(uncToPosix(UNC), { distro: "ubuntu", linuxPath: "/home/andy/proj" });
  assert.deepEqual(uncToPosix("\\\\wsl.localhost\\ubuntu"), { distro: "ubuntu", linuxPath: "/" });
  assert.equal(uncToPosix("C:\\Users"), undefined);
  assert.deepEqual(uncToPosix("//wsl.localhost/ubuntu/home/andy/proj"), { distro: "ubuntu", linuxPath: "/home/andy/proj" });
  assert.deepEqual(uncToPosix("//wsl.localhost/ubuntu"), { distro: "ubuntu", linuxPath: "/" });
});

check("isUnderDistro is case-insensitive and scoped", () => {
  assert.equal(isUnderDistro(UNC, "ubuntu"), true);
  assert.equal(isUnderDistro(UNC, "Ubuntu"), true);
  assert.equal(isUnderDistro(UNC, "debian"), false);
});

check("windowsToLinuxMount maps drive paths", () => {
  assert.equal(windowsToLinuxMount("C:\\Users\\andyz\\Documents"), "/mnt/c/Users/andyz/Documents");
  assert.equal(windowsToLinuxMount("/home/andy"), undefined);
});

check("linuxMountToWindows restores Windows drive paths and leaves other mounts alone", () => {
  assert.equal(linuxMountToWindows("/mnt/c/Users/andyz/Documents"), "C:\\Users\\andyz\\Documents");
  assert.equal(linuxMountToWindows("/mnt/d/"), "D:\\");
  assert.equal(linuxMountToWindows("/mnt/c"), "C:\\");
  assert.equal(linuxMountToWindows("/mnt/c/Users/andyz/Documents/"), "C:\\Users\\andyz\\Documents");
  assert.equal(linuxMountToWindows("/home/andy"), undefined);
  assert.equal(linuxMountToWindows("/mnt/wsl/docker-desktop-data"), undefined);
  assert.equal(linuxMountToWindows("/mnt/cdrom/file"), undefined);
  assert.equal(linuxMountToWindows("C:\\Users"), undefined);
});

check("toLinuxPath handles every coordinate system", () => {
  assert.equal(toLinuxPath(UNC), "/home/andy/proj");
  assert.equal(toLinuxPath("/home/andy/proj"), "/home/andy/proj");
  assert.equal(toLinuxPath("C:\\Users\\andyz\\x"), "/mnt/c/Users/andyz/x");
  assert.equal(toLinuxPath("src/a.ts", { cwd: "/home/andy/proj" }), "/home/andy/proj/src/a.ts");
});

check("toLinuxPath resolves a relative path against a UNC cwd", () => {
  assert.equal(toLinuxPath("src/a.ts", { cwd: UNC }), "/home/andy/proj/src/a.ts");
});

check("toLinuxPath normalizes dot segments and duplicate slashes", () => {
  assert.equal(toLinuxPath("/a//b/../c"), "/a/c");
  assert.equal(toLinuxPath("x/../y", { cwd: "/w" }), "/w/y");
  assert.equal(toLinuxPath("\\\\wsl.localhost\\ubuntu\\a\\..\\b"), "/b");
});

check("toWorldPath maps Linux paths onto the UNC share", () => {
  assert.equal(toWorldPath("/home/andy/proj", { distro: "ubuntu" }), UNC);
  assert.equal(toWorldPath(UNC, { distro: "ubuntu" }), UNC);
  assert.equal(toWorldPath("C:\\Users\\andyz\\x", { distro: "ubuntu" }), "C:\\Users\\andyz\\x");
});

check("toWorldPath resolves a relative path against a Linux cwd", () => {
  assert.equal(toWorldPath("src/a.ts", { distro: "ubuntu", cwd: "/home/andy/proj" }), `${UNC}\\src\\a.ts`);
});

check("isRelativeWorldPath isolates the only input that needs a base", () => {
  // A provider resolves its default workdir only when the answer can matter;
  // every absolute form must short-circuit before an in-distro query.
  assert.equal(isRelativeWorldPath("src/a.ts"), true);
  assert.equal(isRelativeWorldPath("./src"), true);
  assert.equal(isRelativeWorldPath("/home/andy"), false);
  assert.equal(isRelativeWorldPath(UNC), false);
  assert.equal(isRelativeWorldPath("C:\\Users\\andyz"), false);
  assert.equal(isRelativeWorldPath(""), false);
  // A UNC share outside WSL is absolute in its own right: treating it as
  // relative would spend a `wsl.exe` home query on input that never needs one.
  assert.equal(isRelativeWorldPath("\\\\server\\\\share\\\\dir"), false);
});

check("toWorldPath passes a foreign UNC share through verbatim", () => {
  // Joining it onto the default workdir would name a file that exists nowhere.
  // The `//server/share` spelling is deliberately not covered: it is ambiguous
  // with a POSIX path, and the model-facing input convention here is Linux
  // paths plus Windows spellings.
  assert.equal(toWorldPath("\\\\server\\\\share\\\\dir", { distro: "ubuntu", cwd: "/home/andy" }), "\\\\server\\\\share\\\\dir");
});

check("a distro home is a usable base in both directions", () => {
  const home = "/home/andy";
  const world = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\a.ts";
  assert.equal(toWorldPath("proj/a.ts", { distro: "ubuntu", cwd: home }), world);
  assert.equal(toLinuxPath("proj/a.ts", { cwd: home }), "/home/andy/proj/a.ts");
});

check("toDisplayPath shows Linux paths inside the distro only", () => {
  assert.equal(toDisplayPath(UNC, "ubuntu"), "/home/andy/proj");
  assert.equal(toDisplayPath(UNC, "debian"), UNC);
  assert.equal(toDisplayPath("C:\\Users\\andyz", "ubuntu"), "C:\\Users\\andyz");
});

check("round-trip Linux -> world -> display is stable", () => {
  const linux = "/home/andy/proj/src/a.ts";
  const world = toWorldPath(linux, { distro: "ubuntu" });
  assert.equal(toDisplayPath(world, "ubuntu"), linux);
});

check("uncToPosix round-trips paths a shell would otherwise split", () => {
  // `WslFileSystem.publish` hands these paths back to the distro as separate
  // argv elements, so a space, a quote or a `$` has to survive untouched.
  const tricky = "\\\\wsl.localhost\\ubuntu\\home\\andy\\my project\\a'b\"c$d\\src";
  assert.deepEqual(uncToPosix(tricky), { distro: "ubuntu", linuxPath: "/home/andy/my project/a'b\"c$d/src" });
  assert.equal(toWorldPath("/home/andy/my project/a'b\"c$d/src", { distro: "ubuntu" }), tricky);
});

check("uncToPosix keeps a distro name that is not a bare word", () => {
  assert.deepEqual(uncToPosix("\\\\wsl.localhost\\Ubuntu-24.04\\home"), { distro: "Ubuntu-24.04", linuxPath: "/home" });
});

check("isWorldPathUnder compares UNC targets case-insensitively", () => {
  const root = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";
  assert.equal(isWorldPathUnder(`${root}\\src\\a.ts`, root), true);
  assert.equal(isWorldPathUnder(root, root), true);
  // Only the SHARE is folded; the Linux path behind it is case-sensitive (ext4).
  assert.equal(isWorldPathUnder("\\\\WSL.LOCALHOST\\UBUNTU\\home\\andy\\proj", root), true);
  assert.equal(isWorldPathUnder(root.toUpperCase(), root), false, "/home/andy/proj and /HOME/ANDY/PROJ are two directories");
  assert.equal(isWorldPathUnder("\\\\wsl.localhost\\ubuntu\\home\\andy\\Proj\\a.ts", root), false, "a same-spelled directory in another case is not under the grant");
  assert.equal(isWorldPathUnder("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj2\\a.ts", root), false);
  assert.equal(isWorldPathUnder("\\\\wsl.localhost\\ubuntu\\home\\andy", root), false);
  assert.equal(isWorldPathUnder("C:\\Users\\andyz\\x", root), false);
});

check("isWorldPathUnder maps a Linux grant onto the target's share", () => {
  // A distro-side grant ("/tmp") and a target reached through the share are the
  // same place; without the distro, no containment is claimed.
  assert.equal(isWorldPathUnder("\\\\wsl.localhost\\ubuntu\\tmp\\x", "/tmp", { distro: "ubuntu" }), true);
  assert.equal(isWorldPathUnder("\\\\wsl.localhost\\ubuntu\\tmp\\x", "/tmp"), false);
  assert.equal(isWorldPathUnder("\\\\wsl.localhost\\ubuntu\\tmp\\x", "/tmp", { distro: "debian" }), false);
});

check("isWorldPathUnder keeps POSIX semantics for POSIX pairs", () => {
  assert.equal(isWorldPathUnder("/home/andy/proj/a.ts", "/home/andy/proj"), true);
  assert.equal(isWorldPathUnder("/home/andy/proj", "/home/andy"), true);
  assert.equal(isWorldPathUnder("/home/andyson/a.ts", "/home/andy"), false);
  assert.equal(isWorldPathUnder("/home/andy/a.ts", "/"), true);
  assert.equal(isWorldPathUnder("/home/andy", "/Home"), false);
});

check("isWorldPathUnder treats a drive root as a root, not a prefix", () => {
  assert.equal(isWorldPathUnder("C:\\Users\\andyz\\x", "C:\\"), true);
  assert.equal(isWorldPathUnder("C:\\ish", "C:\\"), true); // a genuine child of the drive root
  assert.equal(isWorldPathUnder("D:\\x", "C:\\"), false);
  // The sibling trap a bare-prefix comparison would fall for.
  assert.equal(isWorldPathUnder("C:\\Users\\andyson\\x", "C:\\Users\\andy"), false);
  assert.equal(isWorldPathUnder("C:\\Users\\andy", "C:\\Users\\andy"), true);
});

check("isWorldPathUnder refuses to guess across vocabularies", () => {
  assert.equal(isWorldPathUnder("/home/andy", "C:\\"), false);
  assert.equal(isWorldPathUnder("relative/x", "/home/andy"), false);
  assert.equal(isWorldPathUnder("", "/home/andy"), false);
});

check("isAnotherDistrosUnc names the cross-distro workdir the shell must refuse", () => {
  // The bug this guards: toLinuxPath strips the UNC's distro name, so without
  // this predicate a debian workspace's commands ran in the pinned ubuntu.
  assert.equal(isAnotherDistrosUnc("\\\\wsl.localhost\\debian\\home\\x", "ubuntu"), true);
  assert.equal(isAnotherDistrosUnc("\\\\wsl$\\debian\\x", "ubuntu"), true, "both share spellings count");
  assert.equal(isAnotherDistrosUnc("\\\\wsl.localhost\\ubuntu\\home\\andy", "ubuntu"), false);
  assert.equal(isAnotherDistrosUnc("\\\\wsl$\\UBUNTU\\x", "ubuntu"), false, "the distro name compares case-insensitively");
  assert.equal(isAnotherDistrosUnc("/home/andy", "ubuntu"), false, "a Linux path is not a foreign distro");
  assert.equal(isAnotherDistrosUnc("C:\\Users\\andyz", "ubuntu"), false, "a Windows drive path is not a foreign distro");
});

check("a bare UNC resolves to the distro root", () => {
  assert.deepEqual(uncToPosix("\\\\wsl.localhost\\ubuntu"), { distro: "ubuntu", linuxPath: "/" });
});

check("toLinuxPath accepts drive paths, posix absolutes, and relative words", () => {
  assert.equal(toLinuxPath("C:\\Users\\x"), "/mnt/c/Users/x", "a drive path rides its mount");
  assert.equal(toLinuxPath("/home/u"), "/home/u", "a posix absolute is already linux");
  assert.equal(toLinuxPath("rel"), "/rel", "a relative word bases on the root");
  assert.equal(toLinuxPath("./rel", { cwd: "/home/u" }), "/home/u/rel", "a dotted relative bases on the cwd");
});

check("isWorldPathUnder compares drive roots with their separator", () => {
  assert.equal(isWorldPathUnder("C:\\a\\b.ts", "C:\\a"), true);
  assert.equal(isWorldPathUnder("C:\\ab\\c.ts", "C:\\a"), false, "a prefix must end at a separator");
  assert.equal(isWorldPathUnder("C:\\a\\b.ts", "C:\\"), true, "a drive root keeps its separator in the key");
  assert.equal(isWorldPathUnder("/home/andy/ws/../secret", "/home/andy/ws"), false, "dot-dot segments fold before containment check");
  assert.equal(isWorldPathUnder("C:\\a\\..\\secret", "C:\\a"), false, "drive dot-dot segments fold before containment check");
  assert.equal(isWorldPathUnder("\\\\wsl$\\ubuntu\\home\\andy\\a", "\\\\wsl.localhost\\ubuntu\\home\\andy"), true, "legacy wsl$ and wsl.localhost shares normalize identically");
});

check("normalizeLinuxPath folds separators, dot and dot-dot", () => {
  assert.equal(normalizeLinuxPath("/a//b/./c/../d"), "/a/b/d");
  assert.equal(normalizeLinuxPath("/"), "/");
  assert.equal(normalizeLinuxPath("/a/../../x"), "/x");
});

check("linuxPathContains treats the root as containing everything", () => {
  assert.equal(linuxPathContains("/a/b", "/a"), true);
  assert.equal(linuxPathContains("/a/b", "/a/b"), true);
  assert.equal(linuxPathContains("/ab", "/a"), false);
  assert.equal(linuxPathContains("/x", "/"), true);
});

check("isHostAsarPath matches Windows drive paths inside .asar archives only", () => {
  assert.equal(isHostAsarPath("C:\\Program Files\\DSH\\resources\\app.asar\\node_modules\\@deepseek-ai\\dsh-doc\\skills"), true);
  assert.equal(isHostAsarPath("D:/apps/DSH/resources/app.ASAR/skills/doc.md"), true);
  assert.equal(isHostAsarPath("C:\\DSH\\resources\\app.asar"), true);
  assert.equal(isHostAsarPath("skills\\doc.md", "C:\\DSH\\resources\\app.asar"), true);
  assert.equal(isHostAsarPath("..\\secret.txt", "C:\\DSH\\resources\\app.asar"), false, "dot-dot escaping the archive must not match");
  assert.equal(isHostAsarPath("C:\\DSH\\resources\\app.asar\\..\\secret.txt"), false, "inline dot-dot escaping the archive must not match");
  assert.equal(isHostAsarPath("C:\\DSH\\resources\\.asar\\file.txt"), false, "a bare .asar dotfile segment is ignored");
  assert.equal(isHostAsarPath("C:\\Users\\andy\\project\\src\\a.ts"), false);
  assert.equal(isHostAsarPath("\\\\wsl.localhost\\ubuntu\\home\\andy\\app.asar\\x"), false, "WSL UNC paths stay on the distro substrate");
  assert.equal(isHostAsarPath("/mnt/c/DSH/resources/app.asar/skills"), false, "POSIX paths stay on the distro substrate");
  assert.equal(isHostAsarPath(""), false);
});

check("hostJoinedPosixPath reads a win32-joined Linux displayPath back as Linux", () => {
  // What upstream skill-filesystem hands resolve() after path.join on Windows.
  assert.equal(hostJoinedPosixPath("\\home\\andy\\proj\\.agents\\skills\\archify-probe\\SKILL.md"), "/home/andy/proj/.agents/skills/archify-probe/SKILL.md");
  assert.equal(hostJoinedPosixPath("\\mnt\\c\\Users\\andyz\\.agents\\skills\\archify\\SKILL.md"), "/mnt/c/Users/andyz/.agents/skills/archify/SKILL.md");
  // Everything that already named a coordinate is returned untouched.
  assert.equal(hostJoinedPosixPath("C:\\Users\\andyz\\.agents\\skills"), "C:\\Users\\andyz\\.agents\\skills");
  assert.equal(hostJoinedPosixPath("\\\\wsl.localhost\\ubuntu\\home\\andy\\x"), "\\\\wsl.localhost\\ubuntu\\home\\andy\\x");
  assert.equal(hostJoinedPosixPath("/home/andy/x"), "/home/andy/x");
  assert.equal(hostJoinedPosixPath("sub\\dir"), "sub\\dir", "relative input keeps its separators for the cwd join");
  assert.equal(hostJoinedPosixPath(""), "");
});

check("a win32-joined Linux displayPath resolves to the distro UNC identity again", () => {
  const joined = hostJoinedPosixPath("\\home\\andy\\proj\\.agents\\skills\\archify-probe\\SKILL.md");
  assert.equal(toWorldPath(joined, { distro: "ubuntu" }), "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj\\.agents\\skills\\archify-probe\\SKILL.md");
  const mount = hostJoinedPosixPath("\\mnt\\c\\Users\\andyz\\.agents\\skills\\archify\\SKILL.md");
  assert.equal(uncToPosix(toWorldPath(mount, { distro: "ubuntu" }))?.linuxPath, "/mnt/c/Users/andyz/.agents/skills/archify/SKILL.md");
});

console.log(`\n${passed} checks passed`);
