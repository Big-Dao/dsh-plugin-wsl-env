/**
 * Probe: drive the WSL filesystem backend's mutation path end to end.
 *
 * The interesting surface is not reading — the UNC share is an ordinary
 * filesystem to Node — but *publication*: `dsh-fs-local` publishes a write by
 * staging a private temp file and renaming it over the target, and on Windows it
 * additionally copies the replaced file's DACL onto the temp first. The WSL
 * share has no Windows security descriptors, so that step is what this probe
 * pins down, together with the POSIX mode bits the share is known to drop.
 *
 * Runs inside a probe-only profile that binds `ctx.fs` to the distro. The
 * desktop app ships no `dsh` command, so the probe runner starts its bundled
 * CLI through `env.sh`'s `$APP`/`$CLI`:
 *
 *   ELECTRON_RUN_AS_NODE=1 "$APP/DeepSeek Harness.exe" --expose-internals "$CLI" \
 *     --profile wslfs --patch <this dir>/wslfs-probe.yml --no-open --port 0
 *
 * It writes its findings beside itself and exits the process.
 *
 * @module dsh-plugin-wsl/test/probe/fs-probe
 */

import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { distroHome, inDistro, windowsPath } from "./env.mjs";

/**
 * Type-only imports: the seams this probe drives through the harness context.
 * @import { Context } from "@deepseek-ai/cordis";
 * @import { FsEditRequest, FsTarget, FsVersion, FsWriteIntent } from "@deepseek-ai/dsh-fs";
 * @import { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
 */

/**
 * What a refused mutation throws: the backend's `FsError`, spelled as the
 * ordinary `Error` surface plus its stable `code`.
 * @typedef {Error & {code?: string}} CodedError
 */

export const inject = ["fs"];

/** Where the report lands: beside this module, in the spelling this process uses. */
const OUT = join(dirname(fileURLToPath(import.meta.url)), "fs-probe.txt");

/**
 * A name that stays in the distro no matter what the default workdir is. The
 * probe resolves it RELATIVE, so the answer comes from the provider's default —
 * which the profile deliberately leaves empty.
 */
const RELATIVE = "dsh-wsl-probe-relative.txt";

/**
 * The file's POSIX mode as the distro sees it, or a marker when unreadable.
 * @param {string} linuxPath - absolute POSIX path inside the distro.
 * @returns {string} the octal mode, or an `unreadable (...)` marker.
 */
function modeOf(linuxPath) {
  try {
    return inDistro("stat", "-c", "%a", linuxPath);
  } catch (error) {
    return `unreadable (${(/** @type {CodedError} */ (error))?.message ?? error})`;
  }
}

/**
 * Run the mutation probe and write its report beside this module.
 * @param {Context} ctx - the probe profile's context, `ctx.fs` bound to the distro.
 */
export async function apply(ctx) {
  /** @type {string[]} */
  const lines = [];
  const say = (/** @type {string} */ line) => lines.push(line);
  const record = (/** @type {string} */ name, /** @type {boolean} */ ok, /** @type {string} */ detail = "") => say(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : `  — ${detail}`}`);

  // Every mutation runs under an explicit file-effect policy. A real tool
  // resolves this from the calling session (`ctx.sandboxPolicy.resolve({ session })`,
  // whose `workspaceRoot` is the session cwd); the probe has no session, so it
  // names the scratch directory's world path directly. Passing it explicitly is
  // also what makes the fence assertions below meaningful rather than incidental.
  // The scratch directory is the probe's own, named under the distro user's home.
  // The distro is asked for that home rather than assumed, so nothing here depends
  // on the user name that owns this checkout.
  const HOME = distroHome();
  const DIR = `${HOME}/.dsh-fsprobe`;
  const FILE = `${DIR}/probe.txt`;
  /** @type {SandboxExecutionPolicy} */
  const POLICY = { mode: "workspace-write", workspaceRoot: windowsPath(DIR) };
  const OUTSIDE = `${HOME}/dsh-fsprobe-outside.txt`;
  const write = (/** @type {FsTarget} */ target, /** @type {string} */ content, /** @type {FsWriteIntent | undefined} */ intent, /** @type {SandboxExecutionPolicy | undefined} */ policy = POLICY) => ctx.fs.writeText(target, content, { createMode: 0o644, ...(intent === undefined ? {} : { expected: intent }) }, undefined, policy);
  const edit = (/** @type {FsTarget} */ target, /** @type {{oldString: string, newString: string}} */ request, /** @type {{kind: string, version: string} | undefined} */ expected, /** @type {SandboxExecutionPolicy | undefined} */ policy = POLICY) => ctx.fs.editText(target, /** @type {FsEditRequest} */ (request), /** @type {{version: FsVersion} | undefined} */ (expected), undefined, policy);

  /**
   * Run one probe step, recording a thrown error instead of aborting the run.
   * @param {string} name - the step's report name.
   * @param {() => string | undefined | Promise<string | undefined>} body - the step to run.
   * @returns {Promise<boolean>} whether the step passed.
   */
  const step = async (name, body) => {
    try {
      const detail = await body();
      record(name, true, detail ?? "");
      return true;
    } catch (error) {
      record(name, false, `${(/** @type {CodedError} */ (error))?.code ?? (/** @type {CodedError} */ (error))?.name ?? "Error"}: ${(/** @type {CodedError} */ (error))?.message ?? String(error)}`);
      return false;
    }
  };

  /**
   * Assert that one mutation is refused with the fence's structured code.
   * @param {string} name - the step's report name.
   * @param {() => unknown | Promise<unknown>} body - the mutation that must be refused.
   * @returns {Promise<boolean>} whether the refusal carried `FS_SANDBOX_DENIED`.
   */
  const refuses = async (name, body) => step(name, async () => {
    try {
      await body();
    } catch (error) {
      if ((/** @type {CodedError} */ (error))?.code !== "FS_SANDBOX_DENIED") throw new Error(`wrong code ${(/** @type {CodedError} */ (error))?.code}: ${(/** @type {CodedError} */ (error))?.message}`);
      return /** @type {CodedError} */ (error).code;
    }
    throw new Error("the fenced mutation was accepted");
  });

  say("== WslFileSystem mutation probe ==");
  say(`scratch: ${DIR}`);
  say(`policy: ${POLICY.mode} under ${POLICY.workspaceRoot}`);
  // This probe owns the scratch file, so it starts from absence: the creation
  // guard below must be about what THIS run does, not about what a previous run
  // left behind. A stale file made the whole creation sequence report false
  // failures once already.
  try {
    inDistro("rm", "-f", FILE);
  } catch {
    /* absence is re-derived by the steps that need it */
  }
  say(`mode before the run: ${modeOf(FILE)}`);
  say("");

  /** @type {FsTarget} */
  let target;
  if (!(await step("resolve an absent path", async () => {
    target = await ctx.fs.resolve(FILE);
    return `displayPath=${target.displayPath}`;
  }))) {
    finish(lines);
    return;
  }

  // The default workdir: the profile configures no `cwd`, so a relative path has
  // to resolve against the distro user's home. The expected value is asked of
  // the distro directly rather than read back from the plugin, so this is a
  // cross-check of the fallback and not a restatement of it. The old default
  // (`process.cwd()`) would have produced `/mnt/c/...` here instead.
  await step("a relative path resolves against the distro's home", async () => {
    const home = inDistro("sh", "-c", 'printf %s "$HOME"');
    if (!home.startsWith("/")) throw new Error(`the distro reported no home (got ${JSON.stringify(home)})`);
    const relative = await ctx.fs.resolve(RELATIVE);
    const expected = `${home}/${RELATIVE}`;
    if (relative.displayPath !== expected) {
      throw new Error(`displayPath=${relative.displayPath}, expected ${expected}`);
    }
    return relative.displayPath;
  });

  // `restrictToDistro` is a configuration fence, not a sandbox decision, and it
  // must not borrow the sandbox's code: that code is what makes the file tools
  // offer a wider permission, which cannot lift this fence.
  await step("restrictToDistro refuses another distro with its own code", async () => {
    try {
      await ctx.fs.resolve("\\\\wsl.localhost\\definitely-not-this-one\\home");
    } catch (error) {
      if ((/** @type {CodedError} */ (error))?.code !== "FS_OUTSIDE_DISTRO") {
        throw new Error(`wrong code ${(/** @type {CodedError} */ (error))?.code} (${(/** @type {CodedError} */ (error))?.message})`);
      }
      return /** @type {CodedError} */ (error).code;
    }
    throw new Error("a path in another distro was accepted");
  });

  // The fence, before any real mutation: all three modes against the same two
  // targets. `danger-full-access` is the approved escalation and must write.
  await refuses("workspace-write refuses a target outside its root", async () => {
    const outside = await ctx.fs.resolve(OUTSIDE);
    await write(outside, "denied\n", undefined);
  });
  await refuses("read-only refuses a target inside the workspace", async () => {
    await write(target, "denied\n", undefined, { ...POLICY, mode: "read-only" });
  });
  await step("danger-full-access is not fenced", async () => {
    const outside = await ctx.fs.resolve(OUTSIDE);
    await write(outside, "escalated\n", undefined, { ...POLICY, mode: "danger-full-access" });
    const text = await ctx.fs.readText(outside);
    if (text !== "escalated\n") throw new Error(`unexpected content ${JSON.stringify(text)}`);
    inDistro("rm", "-f", OUTSIDE);
    return "wrote and removed the escalated target";
  });

  await step("writeText createIfAbsent (new file)", async () => {
    const outcome = await write(target, "alpha\n", { kind: "createIfAbsent" });
    return `operation=${outcome.operation} version=${outcome.version}`;
  });
  say(`mode after create: ${modeOf(FILE)}`);

  /** @type {FsVersion} */
  let version;
  await step("stat exposes a version", async () => {
    const info = await ctx.fs.stat(target);
    version = /** @type {FsVersion} */ (info?.version);
    return `type=${info?.type} size=${info?.size} version=${version}`;
  });

  await step("readText returns the created content", async () => {
    const text = await ctx.fs.readText(target);
    if (text !== "alpha\n") throw new Error(`unexpected content ${JSON.stringify(text)}`);
    return JSON.stringify(text);
  });

  // Make the file executable the way a user would, then check every later
  // mutation still leaves it executable. This is the assertion the share's
  // ignored host-side `chmod` used to break silently.
  await step("chmod 755 inside the distro", async () => {
    inDistro("chmod", "755", FILE);
    const mode = modeOf(FILE);
    if (mode !== "755") throw new Error(`mode is ${mode}, expected 755`);
    return mode;
  });

  // `chmod` moves ctime, and the version is dev:ino:size:mtime:ctime, so the
  // guard has to be refreshed from the state the mutation actually sees — which
  // is exactly what a model does by re-reading before an edit.
  await step("re-stat after the chmod", async () => {
    const info = await ctx.fs.stat(target);
    version = /** @type {FsVersion} */ (info?.version);
    return `version=${version}`;
  });

  await step("editText with the version guard (replaceIfVersion)", async () => {
    const outcome = await edit(target, { oldString: "alpha", newString: "beta" }, { kind: "replaceIfVersion", version });
    version = outcome.version;
    return `version=${version}`;
  });
  await step("content after edit is the edited text", async () => {
    const text = await ctx.fs.readText(target);
    if (text !== "beta\n") throw new Error(`unexpected content ${JSON.stringify(text)}`);
    return JSON.stringify(text);
  });
  await step("edit preserved the executable bit", async () => {
    const mode = modeOf(FILE);
    if (mode !== "755") throw new Error(`mode is ${mode}, expected 755`);
    return mode;
  });

  await step("writeText with the version guard (replaceIfVersion)", async () => {
    const outcome = await write(target, "gamma\n", { kind: "replaceIfVersion", version });
    version = outcome.version;
    return `operation=${outcome.operation} version=${version}`;
  });
  await step("content after overwrite is the new text", async () => {
    const text = await ctx.fs.readText(target);
    if (text !== "gamma\n") throw new Error(`unexpected content ${JSON.stringify(text)}`);
    return JSON.stringify(text);
  });
  await step("overwrite preserved the executable bit", async () => {
    const mode = modeOf(FILE);
    if (mode !== "755") throw new Error(`mode is ${mode}, expected 755`);
    return mode;
  });

  await step("createIfAbsent on an existing file is still refused", async () => {
    try {
      await write(target, "delta\n", { kind: "createIfAbsent" });
    } catch (error) {
      if ((/** @type {CodedError} */ (error))?.code !== "FS_NOT_OBSERVED") throw new Error(`wrong code ${(/** @type {CodedError} */ (error))?.code}: ${(/** @type {CodedError} */ (error))?.message}`);
      return /** @type {CodedError} */ (error).code;
    }
    throw new Error("the guarded create was accepted");
  });

  await step("a stale version is still refused", async () => {
    try {
      await edit(target, { oldString: "gamma", newString: "delta" }, { kind: "replaceIfVersion", version: "stale" });
    } catch (error) {
      if ((/** @type {CodedError} */ (error))?.code !== "FS_STALE_VERSION") throw new Error(`wrong code ${(/** @type {CodedError} */ (error))?.code}: ${(/** @type {CodedError} */ (error))?.message}`);
      return /** @type {CodedError} */ (error).code;
    }
    throw new Error("the stale edit was accepted");
  });

  finish(lines);
}

/**
 * Write the report and end the run; absence of the file is the failure signal.
 * @param {string[]} lines - the report lines collected so far.
 */
function finish(lines) {
  const failed = lines.filter((line) => line.startsWith("FAIL")).length;
  lines.push("", failed === 0 ? "RESULT: all steps passed" : `RESULT: ${failed} step(s) failed`);
  try {
    writeFileSync(OUT, `${lines.join("\n")}\n`, "utf8");
  } catch {
    /* the missing report is itself the signal */
  }
  process.exit(0);
}
