/**
 * Assertion checks for the shell-family flag selection. `lib/wsl.js` imports
 * only Node builtins and `paths.js`, so this runs without the DSH peers.
 *
 *   node test/shell.test.mjs
 */
import assert from "node:assert/strict";
import { execProgramFailure, shellArgs, workdirFailure, wslErrorCode } from "../lib/wsl.js";
import { toLinuxPath } from "../lib/paths.js";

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

check("regression: a UNC workdir converts to the distro path before reaching the agent's chdir", () => {
  // The agent carries the workdir as a frame field, so the conversion the
  // one-shot argv() performs inline has to happen at the call site. A raw UNC
  // reaching chdir fails every shell call from a GUI session — this pins the
  // conversion the executor relies on.
  assert.equal(
    toLinuxPath("\\\\wsl.localhost\\ubuntu\\home\\andy\\proj"),
    "/home/andy/proj",
  );
});

check("the POSIX family gets login + command when asked", () => {
  for (const shell of ["/bin/sh", "/usr/bin/bash", "/bin/dash", "/usr/bin/zsh", "/bin/ksh", "/bin/ash"]) {
    assert.deepEqual(shellArgs(shell, true), ["-lc"], `${shell} should accept -lc`);
  }
});

check("the POSIX family drops -l when login semantics are off", () => {
  assert.deepEqual(shellArgs("/usr/bin/zsh", false), ["-c"]);
  assert.deepEqual(shellArgs("/bin/bash", false), ["-c"]);
});

check("non-POSIX shells never get -l, even when login is requested", () => {
  // csh/tcsh signal login through argv[0]; fish/nu/xonsh take other flags.
  for (const shell of ["/usr/bin/fish", "/bin/csh", "/bin/tcsh", "/usr/bin/nu", "/usr/bin/xonsh", "/usr/bin/pwsh"]) {
    assert.deepEqual(shellArgs(shell, true), ["-c"], `${shell} must not receive -l`);
  }
});

check("a bare name without a directory still resolves its family", () => {
  assert.deepEqual(shellArgs("bash", true), ["-lc"]);
  assert.deepEqual(shellArgs("fish", true), ["-c"]);
});

check("case does not change the family", () => {
  assert.deepEqual(shellArgs("/usr/bin/ZSH", true), ["-lc"]);
});

check("a WSL error code is found however it is encoded", () => {
  // A missing distro puts this on stdout: exit 255, empty stderr. Some builds
  // encode it UTF-16LE, which reads back as UTF-8 with a NUL between every byte.
  assert.equal(wslErrorCode("Wsl/Service/WSL_E_DISTRO_NOT_FOUND", ""), "WSL_E_DISTRO_NOT_FOUND");
  const utf16 = Buffer.from("Wsl/Service/WSL_E_DISTRO_NOT_FOUND", "utf16le").toString("utf8");
  assert.equal(wslErrorCode("", utf16), "WSL_E_DISTRO_NOT_FOUND");
});

check("output without a WSL error code reports none", () => {
  assert.equal(wslErrorCode("hello", "world"), undefined);
  assert.equal(wslErrorCode(undefined, undefined), undefined);
  assert.equal(wslErrorCode("WSL_E_", ""), undefined);
});

check("a WSL error code counts only at the end of a line", () => {
  // The launcher ends a diagnostic line with its code, bare or after a prose
  // line. A command may QUOTE one — a log it reads, a fixture it prints — and
  // text after the code makes the line the command's own.
  assert.equal(wslErrorCode("Error: Wsl/Service/WSL_E_DISTRO_NOT_FOUND (retrying)", ""), undefined);
  assert.equal(wslErrorCode("retrying: WSL_E_DISTRO_NOT_FOUND, attempt 2", ""), undefined);
  assert.equal(
    wslErrorCode("There is no distribution with the supplied name.\r\nError code: Wsl/Service/WSL_E_DISTRO_NOT_FOUND\r\n", ""),
    "WSL_E_DISTRO_NOT_FOUND",
    "the launcher's prose-then-code shape is still recognised",
  );
  assert.equal(wslErrorCode("", "wsl.exe: WSL_E_DISTRO_NOT_FOUND"), "WSL_E_DISTRO_NOT_FOUND");
});

check("the relay's workdir failure is recognised", () => {
  const stderr = "<3>WSL (269223 - Relay) ERROR: CreateProcessCommon:809: chdir(/definitely/not/here) failed 2";
  assert.equal(workdirFailure("hi", stderr), "/definitely/not/here");
  // Read as UTF-16 the same line arrives with NULs between the bytes.
  const utf16 = Buffer.from(stderr, "utf16le").toString("utf8");
  assert.equal(workdirFailure("", utf16), "/definitely/not/here");
});

check("against the directory the launch asked for, only its own relay line counts", () => {
  const stderr = "<3>WSL (269223 - Relay) ERROR: CreateProcessCommon:809: chdir(/definitely/not/here) failed 2";
  assert.equal(workdirFailure("", stderr, "/definitely/not/here"), "/definitely/not/here", "the requested directory is the relay's verdict");
  assert.equal(workdirFailure("", stderr, "/definitely/not/here/"), "/definitely/not/here", "a trailing separator names the same directory");
  // A command that prints a captured relay line — `cat build.log 1>&2`, a
  // failing test's fixture dump — ran where it asked; the line is its output.
  assert.equal(workdirFailure("", stderr, "/home/andy/proj"), undefined, "a line naming another directory is output");
  assert.equal(workdirFailure(stderr, "", "/definitely/not/here"), undefined, "only stderr is the relay's channel");
});

check("a command's own chdir message is not mistaken for the relay's", () => {
  assert.equal(workdirFailure("done", "chdir(/x) failed"), undefined);
  assert.equal(workdirFailure("", "CreateProcessCommon: chdir(/x) failed"), undefined);
  assert.equal(workdirFailure("hi", ""), undefined);
});

check("the relay's missing-program line is recognised, UTF-16 included", () => {
  const stderr = "<3>WSL (269223 - Relay) ERROR: CreateProcessCommon:881: execvpe(rg) failed: No such file or directory";
  assert.equal(execProgramFailure("", stderr), "execvpe(rg) failed: No such file or directory");
  const utf16 = Buffer.from(stderr, "utf16le").toString("utf8");
  assert.equal(execProgramFailure("", utf16), "execvpe(rg) failed: No such file or directory");
});

check("a program's own message is not mistaken for the relay's", () => {
  assert.equal(execProgramFailure("", "rg: not found"), undefined);
  assert.equal(execProgramFailure("execvpe(rg) failed: Permission denied", ""), undefined);
  assert.equal(execProgramFailure(undefined, undefined), undefined);
});

check("a relay line that names its source file is recognised through both tokens", () => {
  // Newer builds print the source file before the call: two
  // `CreateProcessCommon` tokens on one line, and the verdict follows the second.
  const stderr = "<3>WSL (1234.5678) ERROR: CreateProcessCommon.cpp:1164 - CreateProcessCommon: chdir('/mnt/c/nope') failed - No such file or directory";
  assert.equal(workdirFailure("", stderr), "'/mnt/c/nope'", "the chdir after the last CreateProcessCommon is the verdict");
  assert.equal(execProgramFailure("", "<3>WSL (1234.5678) ERROR: CreateProcessCommon.cpp:1164 - CreateProcessCommon: execvpe(rg) failed: No such file or directory"), "execvpe(rg) failed: No such file or directory");
});

check("a hostile stderr full of relay tokens is scanned in linear time", () => {
  // The callers hand over the WHOLE collected stderr of a command run in the
  // distro, and a build script may print anything there. The regexes these
  // scans replaced backtracked quadratically — 400 KB of `CreateProcessCommon`
  // took seconds, 200 KB of `execvpe(` took as long — on the host's event
  // loop. The walk must stay far inside the budget whatever the text holds.
  const hostile = `<3>WSL ${"CreateProcessCommon ".repeat(20_000)}`;
  const startedWorkdir = performance.now();
  assert.equal(workdirFailure("", hostile), undefined, "no chdir( means no verdict");
  const workdirMs = performance.now() - startedWorkdir;
  const startedExec = performance.now();
  assert.equal(execProgramFailure("", "execvpe(".repeat(25_000)), undefined, "no ') failed:' means no verdict");
  const execMs = performance.now() - startedExec;
  assert.ok(workdirMs < 1000, `the workdir scan took ${workdirMs.toFixed(0)} ms`);
  assert.ok(execMs < 1000, `the execvpe scan took ${execMs.toFixed(0)} ms`);
});

console.log(`\n${passed} checks passed`);
