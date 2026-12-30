/**
 * Assertion checks for the session-preset decision. Pure module, no peers, so this
 * runs everywhere including CI.
 *
 * Not covered here: the frame in which the decision is applied while a session is
 * created, and the retry loop around `select()`. Those need a boot.
 *
 *   node test/preset-choice.test.mjs
 */
import assert from "node:assert/strict";
import {
  isDefaultPresetChoice,
  isNonWorkspacePreset,
  isWindowsAccessWorkspace,
  shouldAdoptWslPreset,
} from "../lib/preset-choice.js";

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

const DISTRO_CWD = "\\\\wsl.localhost\\ubuntu\\home\\you\\project";
const WINDOWS_CWD = "C:\\Users\\you\\project";

check("a distro workspace with no preset of its own adopts the WSL preset", () => {
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: undefined, fallback: "host" }), true);
});

check("a distro workspace still on the registry default adopts it", () => {
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: "host", fallback: "host" }), true);
});

check("an explicit choice is left alone", () => {
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: "wsl", fallback: "host" }), false);
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: "other", fallback: "host" }), false);
});

check("a Windows workspace keeps its environment", () => {
  assert.equal(shouldAdoptWslPreset({ cwd: WINDOWS_CWD, current: undefined, fallback: "host" }), false);
  assert.equal(shouldAdoptWslPreset({ cwd: WINDOWS_CWD, current: "host", fallback: "host" }), false);
});

check("a missing workspace is not a distro workspace", () => {
  assert.equal(shouldAdoptWslPreset({ cwd: undefined, current: undefined, fallback: "host" }), false);
  assert.equal(shouldAdoptWslPreset({}), false);
});

check("a workspace under a Windows-access directory keeps the host environment", () => {
  const windows = ["\\\\wsl.localhost\\ubuntu\\home\\you\\legacy"];
  assert.equal(
    shouldAdoptWslPreset({ cwd: "\\\\wsl.localhost\\ubuntu\\home\\you\\legacy", current: "host", fallback: "host", windowsAccess: windows }),
    false,
  );
  assert.equal(
    shouldAdoptWslPreset({ cwd: "\\\\wsl.localhost\\ubuntu\\home\\you\\legacy\\pkg", current: undefined, fallback: "host", windowsAccess: windows }),
    false,
  );
});

check("a sibling whose name shares a prefix is not the reserved directory", () => {
  const windows = ["\\\\wsl.localhost\\ubuntu\\home\\you\\legacy"];
  assert.equal(
    shouldAdoptWslPreset({ cwd: "\\\\wsl.localhost\\ubuntu\\home\\you\\legacy-tools", current: undefined, fallback: "host", windowsAccess: windows }),
    true,
  );
});

check("the Windows-access comparison ignores share case, separators and trailing slashes but keeps Linux path case", () => {
  const windows = ["\\\\WSL.LOCALHOST\\Ubuntu\\home\\you\\legacy\\"];
  assert.equal(
    shouldAdoptWslPreset({ cwd: "\\\\wsl.localhost\\ubuntu\\home\\you\\legacy\\src", current: "host", fallback: "host", windowsAccess: windows }),
    false,
  );
  const mixedCase = ["\\\\wsl.localhost\\ubuntu\\home\\you\\Legacy"];
  assert.equal(
    shouldAdoptWslPreset({ cwd: "\\\\wsl.localhost\\ubuntu\\home\\you\\legacy\\src", current: "host", fallback: "host", windowsAccess: mixedCase }),
    true,
    "ext4 is case-sensitive: Legacy and legacy are different directories",
  );
  const drive = ["C:\\Users\\You\\Legacy"];
  assert.equal(
    isWindowsAccessWorkspace("C:\\Users\\you\\legacy\\src", drive),
    true,
    "Windows drive paths remain case-insensitive",
  );
});

check("the Windows-access comparison folds dot segments and equivalent UNC shares", () => {
  const windows = ["\\\\wsl.localhost\\ubuntu\\home\\you\\legacy"];
  assert.equal(
    isWindowsAccessWorkspace("\\\\wsl.localhost\\ubuntu\\home\\you\\legacy\\sub\\..\\src", windows),
    true,
    ".. folds back into the reserved tree",
  );
  assert.equal(
    isWindowsAccessWorkspace("\\\\wsl.localhost\\ubuntu\\home\\you\\legacy\\..\\other", windows),
    false,
    ".. escaping the reserved directory does not match",
  );
  assert.equal(
    isWindowsAccessWorkspace("\\\\wsl$\\ubuntu\\home\\you\\legacy", ["\\\\wsl.localhost\\ubuntu\\home\\you\\legacy"]),
    true,
    "the legacy wsl$ share is the same world as wsl.localhost",
  );
  assert.equal(
    isWindowsAccessWorkspace("\\\\wsl.localhost\\ubuntu\\home\\you\\other", ["\\\\wsl.localhost\\ubuntu\\home\\you\\legacy"]),
    false,
    "an unrelated sibling is not the same directory",
  );
});

check("other WSL workspaces still adopt the distro environment", () => {
  const windows = ["\\\\wsl.localhost\\ubuntu\\home\\you\\legacy"];
  assert.equal(
    shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: "host", fallback: "host", windowsAccess: windows }),
    true,
  );
});

check("isWindowsAccessWorkspace compares whole segments only", () => {
  assert.equal(isWindowsAccessWorkspace(DISTRO_CWD, []), false);
  assert.equal(isWindowsAccessWorkspace(DISTRO_CWD, ["", "  "]), false);
  assert.equal(
    isWindowsAccessWorkspace("\\\\wsl.localhost\\ubuntu\\home\\you", ["\\\\wsl.localhost\\ubuntu\\home"]),
    true,
  );
});

check("isWindowsAccessWorkspace ignores malformed settings entries", () => {
  const malformed = /** @type {any} */ ([42, null, undefined, {}]);
  assert.equal(isWindowsAccessWorkspace(DISTRO_CWD, malformed), false, "no throw, no match");
  assert.equal(
    isWindowsAccessWorkspace(DISTRO_CWD, /** @type {any} */ ([42, DISTRO_CWD])),
    true,
    "a valid entry beside a malformed one still matches",
  );
});

check("an absent preset id is not an explicit choice", () => {
  assert.equal(isDefaultPresetChoice(undefined, "host"), true);
  assert.equal(isDefaultPresetChoice(undefined, undefined), true);
});

check("an explicit default id is automatic, not a pick of another environment", () => {
  assert.equal(isDefaultPresetChoice("host", "host"), true);
});

check("a non-default explicit id is an operator choice", () => {
  assert.equal(isDefaultPresetChoice("wsl", "host"), false);
  assert.equal(isDefaultPresetChoice("other", "host"), false);
});

check("a missing registry default cannot be matched", () => {
  assert.equal(isDefaultPresetChoice("host", undefined), false);
});

check("chat and minimal are non-workspace presets and never adopt WSL", () => {
  assert.equal(isNonWorkspacePreset("chat"), true);
  assert.equal(isNonWorkspacePreset("minimal"), true);
  assert.equal(isNonWorkspacePreset("ptc"), false);
  assert.equal(isDefaultPresetChoice("chat", "chat"), false);
  assert.equal(isDefaultPresetChoice("minimal", "minimal"), false);
  assert.equal(isDefaultPresetChoice(undefined, "chat"), false);
  assert.equal(isDefaultPresetChoice(undefined, "minimal"), false);
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: "chat", fallback: "chat" }), false);
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: "minimal", fallback: "minimal" }), false);
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: undefined, fallback: "chat" }), false);
  assert.equal(shouldAdoptWslPreset({ cwd: DISTRO_CWD, current: undefined, fallback: "minimal" }), false);
});

console.log(`\n${passed} checks passed`);
