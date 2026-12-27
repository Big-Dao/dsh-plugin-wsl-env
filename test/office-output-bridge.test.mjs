/** @file Tests for the WSL bridge of document_convert/document_recalculate outputs. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isExplicitHostInputPath,
  isWindowsDrivePath,
  mapOfficeOutputForWsl,
  officeOutputContains,
  interopMountDrive,
  OfficeOutputBridgeError,
} from "../lib/office-output-bridge.js";
import { apply } from "../lib/run-code-guard.js";

const OUTPUT_DIR = "C:\\Users\\u\\.dsh\\office-kit\\outputs";
const OUTPUT_FILE = `${OUTPUT_DIR}\\session-abc\\report.pdf`;
const MAPPED_FILE = "/mnt/c/Users/u/.dsh/office-kit/outputs/session-abc/report.pdf";

test("office output mapping accepts only files inside the Windows drive output directory", () => {
  assert.equal(isWindowsDrivePath("C:\\Users\\u\\x.pdf"), true);
  assert.equal(isWindowsDrivePath("C:/Users/u/x.pdf"), true);
  assert.equal(isWindowsDrivePath("/home/u/x.pdf"), false);
  assert.equal(officeOutputContains(OUTPUT_DIR, OUTPUT_FILE), true);
  assert.equal(officeOutputContains(OUTPUT_DIR.toLowerCase(), OUTPUT_FILE.toUpperCase()), true);
  assert.equal(officeOutputContains(OUTPUT_DIR, OUTPUT_DIR), false);
  assert.equal(officeOutputContains(OUTPUT_DIR, "C:\\Users\\u\\.dsh\\office-kit\\outputs-evil\\x.pdf"), false);
  assert.equal(officeOutputContains(OUTPUT_DIR, "C:\\Users\\u\\.dsh\\office-kit\\outputs\\..\\secret.pdf"), false);
  assert.equal(officeOutputContains("\\\\server\\share\\outputs", OUTPUT_FILE), false);

  const base = { operation: "convert", path: "/home/u/report.docx", file: OUTPUT_FILE, format: "pdf", bytes: 42, missingFonts: [] };
  const mapped = mapOfficeOutputForWsl(base, OUTPUT_DIR);
  assert.equal(mapped.file, MAPPED_FILE);
  assert.equal(mapped.operation, "convert");
  assert.equal(mapped.bytes, 42);
  assert.equal(base.file, OUTPUT_FILE, "the original result is not mutated");
  assert.throws(
    () => mapOfficeOutputForWsl({ ...base, file: "C:\\Users\\u\\.dsh\\office-kit\\outputs-evil\\x.pdf" }, OUTPUT_DIR),
    (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_OUTPUT_OUTSIDE_STORE",
  );
  assert.throws(
    () => mapOfficeOutputForWsl({ ...base, file: "\\\\server\\share\\x.pdf" }, OUTPUT_DIR),
    (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_OUTPUT_UNMAPPABLE",
  );
});

test("host input detection rejects Windows drive and foreign UNC paths, not WSL paths", () => {
  assert.equal(isExplicitHostInputPath("C:\\Users\\u\\a.docx"), true);
  assert.equal(isExplicitHostInputPath("C:/Users/u/a.docx"), true);
  assert.equal(isExplicitHostInputPath("\\\\server\\share\\a.docx"), true);
  assert.equal(isExplicitHostInputPath("\\\\wsl.localhost\\Ubuntu\\home\\u\\a.docx"), false);
  assert.equal(isExplicitHostInputPath("//wsl$/Ubuntu/home/u/a.docx"), false);
  assert.equal(isExplicitHostInputPath("/home/u/a.docx"), false);
  assert.equal(isExplicitHostInputPath("sub/a.docx"), false);
  assert.equal(isExplicitHostInputPath(undefined), false);
  assert.equal(interopMountDrive("/mnt/c/Users/u/a.docx"), "c");
  assert.equal(interopMountDrive("/mnt/C"), "c");
  assert.equal(interopMountDrive("/mnt/cdrom/a"), undefined);
  assert.equal(interopMountDrive("/home/u"), undefined);
});

/**
 * Build a fake execution-host registry whose probe reports the given files as
 * visible regular files with the given byte size. Anything absent throws ENOENT.
 */
function fakeExecHosts(/** @type {Map<string, { size: number } | null>} */ visibleFiles) {
  return {
    handle(/** @type {string} */ name) { return name; },
    define(/** @type {(args: any, env: any) => Promise<any>} */ fn, /** @type {{ result?: unknown }} */ _options) {
      return async (/** @type {unknown} */ _handle, /** @type {{ path: string }} */ args) => fn(args, {
        fs: {
          async stat(/** @type {string} */ path) {
            const entry = visibleFiles.get(path);
            if (entry === undefined) {
              const error = /** @type {Error & { code?: string }} */ (new Error("not found"));
              error.code = "ENOENT";
              throw error;
            }
            if (entry === null) {
              const error = /** @type {Error & { code?: string }} */ (new Error("permission denied"));
              error.code = "EACCES";
              throw error;
            }
            return { isFile: () => true, isDirectory: () => false, size: entry.size };
          },
        },
      });
    },
  };
}

function setup(visibleFiles = new Map([[MAPPED_FILE, { size: 42 }]])) {
  const root = mkdtempSync(join(tmpdir(), "dsh-office-bridge-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/project", directory: "project" }));
  /** @type {any[]} */
  const registered = [];
  const tools = {
    register(/** @type {any} */ tool) { registered.push(tool); return () => {}; },
    include() { return () => {}; },
  };
  /** @type {Function | undefined} */
  let hook;
  const execHosts = fakeExecHosts(visibleFiles);
  const ctx = {
    inject: (/** @type {readonly string[]} */ deps, /** @type {(scope: any) => void} */ cb) => {
      if (deps.includes("tools")) cb({ get: (/** @type {string} */ name) => name === "tools" ? tools : undefined });
    },
    effect: () => {},
    on: (/** @type {string} */ name, /** @type {Function} */ fn) => { if (name === "tools/pre-execute") hook = fn; },
    get: (/** @type {string} */ name) => {
      if (name === "workingDirectory") return {
        host: (/** @type {{ id?: string }} */ session) => session.id === "ssh"
          ? { id: "ssh-build", cwd: "/srv/app" }
          : session.id === "win"
            ? undefined
            : { id: "wsl-ubuntu", cwd: "/home/u/project" },
        get: (/** @type {{ id?: string }} */ session) => session.id === "win" ? "C:\\proj" : session.id === "ssh" ? "C:\\proj" : placeholder,
      };
      if (name === "execHosts") return execHosts;
      if (name === "officeKit") return { outputDirectory: OUTPUT_DIR };
      return undefined;
    },
  };
  return {
    root, store, placeholder, registered, tools, ctx,
    hook: () => hook,
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function makeResult(overrides = {}) {
  return {
    operation: "convert",
    path: "/home/u/project/report.docx",
    file: OUTPUT_FILE,
    format: "pdf",
    bytes: 42,
    missingFonts: [],
    ...overrides,
  };
}

test("document_convert is promoted and maps output to /mnt for WSL execution-host sessions", async () => {
  const env = setup();
  try {
    apply(/** @type {any} */ (env.ctx), { remoteWorkspaceStore: env.store });
    /** @type {any[]} */
    const calls = [];
    env.tools.register({
      name: "document_convert",
      execute: async (/** @type {any} */ args) => {
        calls.push(args);
        return makeResult();
      },
    });
    const convert = env.registered[0];
    assert.equal(convert.host, "independent");
    const execWsl = { agent: { session: { id: "wsl", header: { cwd: env.placeholder } } }, signal: new AbortController().signal };
    const result = await convert.execute({ input: "report.docx", format: "pdf" }, execWsl);
    assert.equal(result.file, MAPPED_FILE);
    assert.equal(result.operation, "convert");
    assert.equal(result.bytes, 42);
    assert.equal(calls.length, 1);

    // An explicit same-distro UNC input is allowed and forwarded unchanged.
    await convert.execute({ input: "\\\\wsl.localhost\\Ubuntu\\home\\u\\report.docx", format: "pdf" }, execWsl);
    assert.equal(calls.length, 2);

    // A local (non-execution-host) session keeps the upstream Windows path.
    const execWin = { agent: { session: { id: "win", header: { cwd: "C:\\proj" } } }, signal: new AbortController().signal };
    const local = await convert.execute({ input: "report.docx", format: "pdf" }, execWin);
    assert.equal(local.file, OUTPUT_FILE);

    // Non-WSL execution hosts are refused rather than mapped.
    const execSsh = { agent: { session: { id: "ssh", header: { cwd: "C:\\proj" } } }, signal: new AbortController().signal };
    await assert.rejects(
      () => convert.execute({ input: "report.docx", format: "pdf" }, execSsh),
      (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_HOST_UNSUPPORTED",
    );

    const hook = env.hook();
    assert.ok(hook !== undefined);
    const next = async () => ({ kind: "allow" });
    assert.equal((await hook({ name: "document_convert", agent: execWsl.agent }, next)).kind, "allow");
    const sshDenied = await hook({ name: "document_convert", agent: execSsh.agent }, next);
    assert.equal(sshDenied.kind, "deny");
  } finally {
    env.cleanup();
  }
});

test("WSL office bridge rejects explicit host inputs and hidden drives before executing", async () => {
  const env = setup();
  try {
    apply(/** @type {any} */ (env.ctx), { remoteWorkspaceStore: env.store });
    let calls = 0;
    env.tools.register({
      name: "document_recalculate",
      execute: async () => {
        calls += 1;
        return makeResult({ operation: "recalculate", format: "xlsx", file: `${OUTPUT_DIR}\\session-abc\\report.xlsx` });
      },
    });
    const recalc = env.registered[0];
    assert.equal(recalc.host, "independent");
    const execWsl = { agent: { session: { id: "wsl", header: { cwd: env.placeholder } } }, signal: new AbortController().signal };

    await assert.rejects(
      () => recalc.execute({ input: "C:\\Users\\u\\secret.xlsx", format: "xlsx" }, execWsl),
      (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_INPUT_HOST_PATH",
    );
    await assert.rejects(
      () => recalc.execute({ input: "\\\\server\\share\\secret.xlsx", format: "xlsx" }, execWsl),
      (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_INPUT_HOST_PATH",
    );
    await assert.rejects(
      () => recalc.execute({ input: "/mnt/c/Users/u/hidden.xlsx", format: "xlsx" }, execWsl),
      (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_INPUT_HIDDEN",
    );
    assert.equal(calls, 0, "refused inputs never reach the upstream tool");

    // A masked output drive makes the produced file invisible: fail closed.
    await assert.rejects(
      () => recalc.execute({ input: "report.xlsx", format: "xlsx" }, execWsl),
      (error) => error instanceof OfficeOutputBridgeError
        && error.code === "OFFICE_OUTPUT_HIDDEN"
        && !String(error.message).includes("C:\\"),
    );
    assert.equal(calls, 1);
  } finally {
    env.cleanup();
  }
});

test("WSL office bridge rejects outputs outside the store, size mismatches, and steps back for native host declarations", async () => {
  const visible = new Map([[MAPPED_FILE, { size: 42 }]]);
  const env = setup(visible);
  try {
    apply(/** @type {any} */ (env.ctx), { remoteWorkspaceStore: env.store });
    let file = "C:\\Users\\u\\.dsh\\office-kit\\outputs-evil\\report.pdf";
    let bytes = 42;
    env.tools.register({
      name: "document_convert",
      execute: async () => makeResult({ file, bytes }),
    });
    const convert = env.registered[0];
    const execWsl = { agent: { session: { id: "wsl", header: { cwd: env.placeholder } } }, signal: new AbortController().signal };

    await assert.rejects(
      () => convert.execute({ input: "report.docx", format: "pdf" }, execWsl),
      (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_OUTPUT_OUTSIDE_STORE",
    );

    file = OUTPUT_FILE;
    bytes = 43;
    await assert.rejects(
      () => convert.execute({ input: "report.docx", format: "pdf" }, execWsl),
      (error) => error instanceof OfficeOutputBridgeError && error.code === "OFFICE_OUTPUT_CHANGED",
    );

    // A native upstream host declaration is left untouched (no promotion or wrapping).
    const native = { name: "document_convert", host: "bound", execute: async () => makeResult() };
    env.tools.register(native);
    assert.equal(env.registered[1], native);
    assert.equal(env.registered[1].host, "bound");
  } finally {
    env.cleanup();
  }
});
