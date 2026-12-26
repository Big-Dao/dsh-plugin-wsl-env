/**
 * Windows drive bridge: pure WSL ↔ mapped-drive conversion, cache/probe
 * failure semantics, prompt and route wiring, and the browser preview model.
 *
 *   node --test test/windows-paths.test.mjs
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  WINDOWS_PATHS_CONTEXT,
  WINDOWS_PATHS_PATH,
  WindowsPathMapCache,
  apply,
  createWindowsPathsHandler,
  detectWindowsWslDrives,
  mappedWindowsPath,
  mappingForDistro,
  parseMappedDriveRecord,
  parseWslDriveMappings,
  probeWindowsMappedDrives,
  windowsPathGuidance,
} from "../lib/windows-paths.js";
import { parseWslUnc } from "../lib/windows-path-core.js";
import { rawPathRoutesToDistro } from "../lib/fs-routing.js";
import {
  linkedFilePath,
  mappedMarkdownLinks,
  markdownFileLinks,
  parseWindowsPathView,
} from "../client/windows-link-model.js";
import { createWindowsPathStore, createWindowsPathsPreview } from "../client/windows-paths.js";

const FILE = "/home/alice/project/demo/docs/guide.md";
const CWD = "\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\project\\demo";
const DOC_WIN = "Z:\\home\\alice\\project\\demo\\docs\\guide.md";
const Z = { drive: "Z:", root: "Z:\\", distro: "Ubuntu-24.04", unc: "\\\\wsl.localhost\\Ubuntu-24.04" };
const D = { drive: "D:", root: "D:\\", distro: "Debian", unc: "\\\\wsl.localhost\\Debian" };

/** A PowerShell child stand-in with controllable streams and exit. */
const fakeChild = () => {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  return child;
};

test("parseWslDriveMappings accepts PowerShell's single-or-array JSON and only WSL roots", () => {
  const json = JSON.stringify([
    { DeviceID: "z:", ProviderName: "\\\\wsl.localhost\\Ubuntu-24.04" },
    { DeviceID: "D:", ProviderName: "\\\\wsl$\\Debian\\" },
    { DeviceID: "Q:", ProviderName: "\\\\server\\share" },
    { DeviceID: "R:", ProviderName: "\\\\wsl.localhost\\Ubuntu-24.04\\home" },
    { DeviceID: "bad", ProviderName: "\\\\wsl.localhost\\Ubuntu-24.04" },
  ]);
  assert.deepEqual(parseWslDriveMappings(`\uFEFF${json}`), [
    D,
    { drive: "Z:", root: "Z:\\", distro: "Ubuntu-24.04", unc: "\\\\wsl.localhost\\Ubuntu-24.04" },
  ]);
  assert.equal(parseWslDriveMappings("").length, 0);
  assert.equal(parseWslDriveMappings("not json").length, 0);
  assert.equal(parseWslDriveMappings("{}").length, 0);
  assert.equal(parseMappedDriveRecord(null), undefined);
  assert.equal(parseMappedDriveRecord({ DeviceID: "Z:", ProviderName: "https://example.com" }), undefined);
});

test("mappedWindowsPath handles POSIX, host-joined, UNC, relative and mapped inputs", () => {
  assert.equal(mappedWindowsPath(FILE, Z), DOC_WIN);
  assert.equal(mappedWindowsPath("\\home\\alice\\a b\\guide.md", Z), "Z:\\home\\alice\\a b\\guide.md");
  assert.equal(mappedWindowsPath("\\\\wsl.localhost\\Ubuntu-24.04\\home\\alice\\a.md", Z), "Z:\\home\\alice\\a.md");
  assert.equal(mappedWindowsPath("\\\\wsl$\\ubuntu-24.04\\home\\alice\\a.md", Z), "Z:\\home\\alice\\a.md");
  assert.equal(mappedWindowsPath("//wsl.localhost/Ubuntu-24.04/home/alice/a.md", Z), "Z:\\home\\alice\\a.md");
  assert.equal(mappedWindowsPath("docs\\report.md", Z, CWD), "Z:\\home\\alice\\project\\demo\\docs\\report.md");
  assert.equal(mappedWindowsPath("./docs/../README.md", Z, CWD), "Z:\\home\\alice\\project\\demo\\README.md");
  assert.equal(mappedWindowsPath("/", Z), "Z:\\");
  assert.equal(mappedWindowsPath("\\\\wsl.localhost\\Debian\\home\\x.md", Z), undefined, "another distribution");
  assert.equal(mappedWindowsPath("Z:\\home\\already.md", Z), undefined, "already mapped stays with the normal renderer");
  assert.equal(mappedWindowsPath("C:\\native.md", Z), undefined);
  assert.equal(mappedWindowsPath("\\\\server\\share\\x.md", Z), undefined);
  assert.equal(mappedWindowsPath("https://example.com/x.md", Z), undefined);
  assert.equal(mappedWindowsPath("relative.md", Z), undefined, "no cwd means no unambiguous root");
  assert.equal(mappedWindowsPath("relative.md", Z, "C:\\Windows"), undefined);
  assert.equal(mappedWindowsPath("relative.md", Z, "\\\\wsl.localhost\\Debian\\home"), undefined);
  assert.equal(mappedWindowsPath("/home/a:b.md", Z), undefined, "colon cannot be carried into a drive path safely");
  assert.equal(mappedWindowsPath("/home/bad\n.md", Z), undefined);
  assert.deepEqual(parseWslUnc("\\\\?\\UNC\\wsl.localhost\\Ubuntu-24.04\\home\\x"), { distro: "Ubuntu-24.04", linuxPath: "/home/x" });
  assert.equal(mappingForDistro([Z, D], "ubuntu-24.04")?.drive, "Z:");
  assert.equal(mappingForDistro([Z, D], "Arch"), undefined);
});

test("the root router keeps explicit Windows paths on the host backend under a WSL cwd", () => {
  assert.equal(rawPathRoutesToDistro("Z:\\home\\alice\\a.md", CWD, "win32"), false);
  assert.equal(rawPathRoutesToDistro("D:\\work\\a.md", CWD, "win32"), false);
  assert.equal(rawPathRoutesToDistro("\\\\server\\share\\a.md", CWD, "win32"), false);
  assert.equal(rawPathRoutesToDistro("docs\\a.md", CWD, "win32"), true, "a relative path inherits the distro cwd");
  assert.equal(rawPathRoutesToDistro("/home/alice/a.md", CWD, "win32"), true);
  assert.equal(rawPathRoutesToDistro("\\\\wsl.localhost\\Ubuntu-24.04\\home\\a.md", "F:\\project", "win32"), true);
  assert.equal(rawPathRoutesToDistro("\\\\wsl$\\Ubuntu-24.04\\home\\a.md", "F:\\project", "win32"), true);
  assert.equal(rawPathRoutesToDistro("\\\\?\\UNC\\wsl.localhost\\Ubuntu-24.04\\home\\a.md", CWD, "win32"), true);
  assert.equal(rawPathRoutesToDistro("F:\\project\\a.md", "F:\\project", "win32"), false);
});

test("mapping cache coalesces, respects its TTL, and keeps good mappings after a failed probe", async () => {
  let now = 100;
  let calls = 0;
  /** @type {() => Promise<readonly any[]>} */
  let reader = async () => { calls += 1; return [Z]; };
  const cache = new WindowsPathMapCache({ reader: () => reader(), refreshMs: 500, now: () => now });
  assert.deepEqual(cache.snapshot(), { checkedAt: null, mappings: [] });
  const [first, concurrent] = await Promise.all([cache.refresh(), cache.refresh()]);
  assert.equal(first, concurrent);
  assert.equal(calls, 1);
  assert.equal(first.mappings[0]?.drive, "Z:");
  assert.equal(first.checkedAt, 100);
  await cache.refresh();
  assert.equal(calls, 1, "fresh within TTL");
  now = 601;
  await cache.refresh();
  assert.equal(calls, 2, "stale refreshes");
  reader = async () => { throw new Error("probe unavailable"); };
  const failed = await cache.refresh(true);
  assert.equal(failed.error, "probe unavailable");
  assert.deepEqual(failed.mappings, [Z], "last good view survives a failed refresh");
  reader = async () => [];
  const cleared = await cache.refresh(true);
  assert.deepEqual(cleared.mappings, [], "a later successful empty view clears removed drives");
  assert.equal(cleared.error, undefined);
});

test("probe seams are inert off Windows and parse the real detector output shape", async () => {
  let spawned = 0;
  const fakeSpawn = /** @type {any} */ (() => { spawned += 1; throw new Error("must not spawn"); });
  assert.equal(await probeWindowsMappedDrives({ platform: "linux", spawnChild: fakeSpawn }), "[]");
  assert.equal(spawned, 0);
  assert.deepEqual(await detectWindowsWslDrives({ platform: "linux", spawnChild: fakeSpawn }), []);
  const stdout = JSON.stringify([{ DeviceID: "Z:", ProviderName: "\\\\wsl.localhost\\Ubuntu-24.04" }]);
  assert.deepEqual(parseWslDriveMappings(stdout), [Z]);
});

test("mapping route serves no-store JSON and forwards the explicit refresh", async () => {
  let calls = 0;
  let now = 10;
  const cache = new WindowsPathMapCache({ reader: async () => { calls += 1; return [Z]; }, refreshMs: 1000, now: () => now });
  const handler = createWindowsPathsHandler(cache);
  const first = await handler(new Request(`http://localhost${WINDOWS_PATHS_PATH}`));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(await first.json(), { checkedAt: 10, mappings: [Z] });
  now = 11;
  await handler(new Request(`http://localhost${WINDOWS_PATHS_PATH}`));
  assert.equal(calls, 1);
  await handler(new Request(`http://localhost${WINDOWS_PATHS_PATH}?refresh=1`));
  assert.equal(calls, 2);
  const wrongMethod = await handler(new Request(`http://localhost${WINDOWS_PATHS_PATH}`, { method: "POST" }));
  assert.equal(wrongMethod.status, 405);
});

test("apply installs one mapped-path prompt context for WSL agents and the authenticated route", async () => {
  let calls = 0;
  /** @type {any[]} */
  const contexts = [];
  /** @type {any[]} */
  const routes = [];
  const cache = new WindowsPathMapCache({ reader: async () => { calls += 1; return [Z]; }, refreshMs: 0 });
  const systemPrompt = {
    context(/** @type {any} */ entry) { contexts.push(entry); },
    getContextOrder: () => 200,
  };
  const agent = /** @type {any} */ ({
    session: { header: { cwd: CWD } },
    ctx: { inject(/** @type {string[]} */ deps, /** @type {(scope: any) => void} */ callback) { if (deps.includes("systemPrompt")) callback({ systemPrompt }); } },
  });
  const hostAgent = { session: { header: { cwd: "C:\\work\\demo" } }, ctx: {} };
  const ctx = /** @type {any} */ ({
    get(/** @type {string} */ name) { return name === "agents" ? { list: () => [agent, hostAgent] } : undefined; },
    on() { return () => {}; },
    inject(/** @type {string[]} */ deps, /** @type {(scope: any) => void} */ callback) {
      if (!deps.includes("connection")) return;
      callback({
        connection: { fetch: { register(/** @type {any} */ route) { routes.push(route); return () => {}; } } },
        effect() {},
      });
    },
  });
  apply(ctx, { enabled: true, refreshMs: 0 }, { cache });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 1, "one shared detection warmed by the live WSL agent");
  assert.equal(contexts.length, 1, "only the WSL agent receives the context");
  const entry = contexts[0];
  assert.equal(entry.name, WINDOWS_PATHS_CONTEXT);
  assert.equal(entry.order, 201);
  assert.equal(entry.required, false);
  assert.match(entry.text(), /Windows drive Z:/);
  assert.match(entry.text(), /Ubuntu-24\.04/);
  assert.match(entry.text(), /prefer the mapped Windows path/i);
  assert.match(entry.text(), /keep WSL paths in tool arguments/i);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, WINDOWS_PATHS_PATH);
  assert.deepEqual(routes[0].methods, ["GET"]);
  const reply = await routes[0].fetch(new Request(`http://localhost${WINDOWS_PATHS_PATH}`));
  assert.deepEqual((await reply.json()).mappings, [Z]);
  assert.match(windowsPathGuidance(Z), /\[label\]\(<Z:\\path\\to\\file\.md>\)/);
  assert.equal(windowsPathGuidance(D).includes("Ubuntu"), false);
});

test("disabled mapping feature mounts no prompt or route", () => {
  let touched = false;
  const ctx = { get() { touched = true; }, inject() { touched = true; }, on() { touched = true; } };
  apply(ctx, { enabled: false });
  assert.equal(touched, false);
});

test("Markdown link extraction reads ordinary assistant links, not images or code", () => {
  const markdown = [
    "See [示例文档](</home/alice/docs/guide.md>) and [`code`](</home/alice/a%20b.c#L24>).",
    "Ignored ![image](/home/alice/pic.png), `[inline](/home/inline.md)`, and:",
    "```md",
    "[fenced](/home/fenced.md)",
    "```",
    "[relative](docs/a.md) [web](https://example.com/a) [win](Z:\\home\\x.md)",
  ].join("\n");
  assert.deepEqual(markdownFileLinks(markdown).map((link) => link.destination), [
    "/home/alice/docs/guide.md",
    "/home/alice/a%20b.c#L24",
    "docs/a.md",
    "https://example.com/a",
    "Z:\\home\\x.md",
  ]);
  assert.equal(linkedFilePath("/home/alice/a%20b.c#L24"), "/home/alice/a b.c");
  assert.equal(linkedFilePath("/home/alice/a.c:24:5"), "/home/alice/a.c");
  assert.equal(linkedFilePath("/home/alice/a.c?raw=1"), undefined);
  assert.equal(linkedFilePath("https://example.com/a"), undefined);
  assert.equal(linkedFilePath("%E0%A4%A"), undefined);
});

test("mappedMarkdownLinks turns final-answer WSL links into clickable unique drive targets", () => {
  const markdown = [
    "完整说明见 [设计文档](</home/alice/project/demo/docs/guide.md>)。",
    "源码在 [main.c](/home/alice/project/main.c#L12)，重复 [同一文档](/home/alice/project/demo/docs/guide.md)。",
    "[relative](docs/notes.md) [native](Z:\\home\\already.md) [web](https://example.com/a)",
    "[Debian note](<\\\\wsl.localhost\\Debian\\home\\note.md>)",
  ].join("\n\n");
  const links = mappedMarkdownLinks(markdown, [D, Z], CWD);
  assert.deepEqual(links, [
    { label: "设计文档", originalPath: FILE, windowsPath: DOC_WIN },
    { label: "main.c", originalPath: "/home/alice/project/main.c", windowsPath: "Z:\\home\\alice\\project\\main.c" },
    { label: "relative", originalPath: "docs/notes.md", windowsPath: "Z:\\home\\alice\\project\\demo\\docs\\notes.md" },
    { label: "Debian note", originalPath: "\\\\wsl.localhost\\Debian\\home\\note.md", windowsPath: "D:\\home\\note.md" },
  ]);
  assert.deepEqual(mappedMarkdownLinks(markdown, [], CWD), []);
  assert.deepEqual(mappedMarkdownLinks("[x](/home/alice/a.md)", [Z], undefined)
    .map((link) => link.windowsPath), ["Z:\\home\\alice\\a.md"], "one detected mapping still serves a raw POSIX link");
  assert.deepEqual(mappedMarkdownLinks("[x](/home/alice/a.md)", [D, Z], undefined), [], "ambiguous mappings without a cwd do not guess");
  assert.deepEqual(mappedMarkdownLinks("[other](<\\\\wsl.localhost\\Debian\\home\\deb\\a.md>)", [Z], CWD), []);
});

test("route JSON normalization rejects malformed mappings and retains valid ones", () => {
  assert.deepEqual(parseWindowsPathView(undefined), { checkedAt: null, mappings: [] });
  assert.deepEqual(parseWindowsPathView({ checkedAt: 5, mappings: [Z, null, { drive: "Q:", distro: "" }, { ...Z }], error: "stale" }), {
    checkedAt: 5, mappings: [Z], error: "stale",
  });
});

test("browser store shares fetches, keeps good mappings on failure, and supports forced refresh", async () => {
  let calls = 0;
  let fail = false;
  const fetcher = /** @type {any} */ (async (/** @type {string} */ url) => {
    calls += 1;
    assert.ok(url === WINDOWS_PATHS_PATH || url.startsWith(`${WINDOWS_PATHS_PATH}?`));
    if (fail) return new Response("{}", { status: 503 });
    return new Response(JSON.stringify({ checkedAt: 42, mappings: [Z] }), { status: 200 });
  });
  const store = createWindowsPathStore(fetcher);
  let notified = 0;
  const stop = store.subscribe(() => { notified += 1; });
  await Promise.all([store.ensure(), store.ensure()]);
  assert.equal(calls, 1);
  assert.equal(notified, 1);
  assert.deepEqual(store.getSnapshot(), { checkedAt: 42, mappings: [Z] });
  await store.ensure();
  assert.equal(calls, 1, "short client reuse window");
  await store.ensure(true);
  assert.equal(calls, 2);
  fail = true;
  await store.ensure(true);
  assert.deepEqual(store.getSnapshot().mappings, [Z], "keeps the last good mapping while the route fails");
  assert.match(store.getSnapshot().error ?? "", /HTTP 503/);
  stop();
});

test("browser store stops retrying a failing route after a bounded number of attempts", async () => {
  let calls = 0;
  const fetcher = /** @type {any} */ (async () => {
    calls += 1;
    return new Response("{}", { status: 500 });
  });
  /** The scheduled retries, as (callback, delay) pairs. @type {Array<[() => void, number]>} */
  const timers = [];
  const store = createWindowsPathStore(fetcher, {
    now: () => 1_000,
    setTimer: (callback, delay) => { timers.push([callback, delay]); return /** @type {ReturnType<typeof setTimeout>} */ (/** @type {unknown} */ (timers.length)); },
    clearTimer: () => {},
  });
  const stop = store.subscribe(() => {});
  await store.ensure();
  assert.equal(calls, 1);
  // The retry callback fires the request without awaiting it, so let the
  // failure handler (and the retry it arms) settle before looking at timers.
  /** The delay of every retry the store armed, in firing order. @type {number[]} */
  const delays = [];
  const runScheduled = async () => {
    const entry = timers.shift();
    if (entry === undefined) return false;
    delays.push(entry[1]);
    entry[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    return true;
  };
  // Fire every retry the store arms, and nothing more: the loop ends when the
  // store stops scheduling. Without the cap it never stopped.
  for (let round = 0; round < 12; round += 1) {
    if (!(await runScheduled())) break;
  }
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000], "the delay doubles and stops after five retries");
  assert.equal(calls, 6, "the first request plus five retries, then no more");
  assert.equal(timers.length, 0, "nothing is scheduled once the cap is reached");
  await store.ensure(true);
  assert.equal(calls, 7, "an explicit refresh still reaches the route after the cap");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(timers.length, 0, "a refresh that fails again does not restart the retry cycle");
  assert.equal(calls, 7);
  stop();
  assert.equal(timers.length, 0, "unsubscribe leaves no timer behind");
  // The attempt count lives with the subscribers: a strip that mounts later
  // gets a fresh cycle from the shortest delay.
  const stopAgain = store.subscribe(() => {});
  await store.ensure(true);
  delays.length = 0;
  for (let round = 0; round < 5; round += 1) {
    if (!(await runScheduled())) break;
  }
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 32000], "a remounted strip backs off from the start and stops at the cap again");
  assert.equal(calls, 13);
  stopAgain();
  assert.equal(timers.length, 0);
});

test("preview strip fetches the mapping view and opens the mapped path from each clickable link", async () => {
  /** @type {string[]} */
  const requests = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {string} */ url) => {
    requests.push(url);
    return new Response(JSON.stringify({ checkedAt: 42, mappings: [Z] }), { status: 200 });
  });
  try {
    /** @type {Array<() => any>} */
    const effects = [];
    const react = /** @type {any} */ ({
      createElement(/** @type {any} */ type, /** @type {any} */ props, /** @type {any[]} */ ...children) { return { type, props: { ...(props ?? {}), children } }; },
      useState(/** @type {any} */ initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
      useEffect(/** @type {() => any} */ effect) { effects.push(effect); },
    });
    const Preview = createWindowsPathsPreview(react, { useTranslate: () => (/** @type {string} */ key) => key });
    /** @type {string[]} */
    const opened = [];
    const reply = `见 [设计文档](<${FILE}>) 和 [源码](/home/alice/a.c)。`;
    const props = {
      ctx: /** @type {any} */ ({}),
      sessionId: "s1",
      useSessions: (/** @type {(state: any) => any} */ select) => select({ byId: { s1: { cwd: CWD } } }),
      turn: { data: { get: (/** @type {string} */ key) => key === "turn-tail" ? { closing: { blocks: [{ kind: "text", text: reply }] } } : undefined } },
      openFile: (/** @type {string} */ path) => { opened.push(path); },
    };
    assert.equal(Preview(props), null, "nothing is shown before a mapping is known");
    assert.equal(effects.length, 1);
    const cleanup = effects[0]?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(requests, [WINDOWS_PATHS_PATH]);
    const tree = /** @type {any} */ (Preview(props));
    assert.equal(tree?.type, "section");
    assert.equal(tree.props["aria-label"], "windowsPaths.title");
    const collect = (/** @type {any} */ node, /** @type {any[]} */ out) => {
      if (Array.isArray(node)) { for (const child of node) collect(child, out); return out; }
      if (node && typeof node === "object") {
        if (node.type === "button") out.push(node);
        if (node.props?.children) collect(node.props.children, out);
      }
      return out;
    };
    const buttons = collect(tree, []);
    assert.equal(buttons.length, 2);
    assert.deepEqual(buttons.map((button) => button.props["data-wsl-windows-path"]), [DOC_WIN, "Z:\\home\\alice\\a.c"]);
    assert.match(buttons[0].props["aria-label"], /windowsPaths\.preview/);
    buttons[0].props.onClick();
    buttons[1].props.onClick();
    assert.deepEqual(opened, [DOC_WIN, "Z:\\home\\alice\\a.c"]);
    assert.equal(typeof cleanup, "function");
    cleanup();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("mapped-drive probe runs the fixed PowerShell query and resolves stdout or classifies failures", async () => {
  /** @type {{ command: string, args: string[], options: { windowsHide?: boolean } } | undefined} */
  let invocation;
  const child = fakeChild();
  const fakeSpawn = /** @type {any} */ ((/** @type {string} */ command, /** @type {string[]} */ args, /** @type {{ windowsHide?: boolean }} */ options) => {
    invocation = { command, args, options };
    return child;
  });
  const raw = JSON.stringify([{ DeviceID: "Z:", ProviderName: "\\\\wsl.localhost\\Ubuntu-24.04" }]);
  const pending = probeWindowsMappedDrives({ platform: "win32", spawnChild: fakeSpawn, timeoutMs: 1000 });
  assert.ok(invocation !== undefined);
  assert.equal(invocation.command, "powershell.exe");
  assert.ok(invocation.args.includes("-NoProfile"));
  assert.match(invocation.args.at(-1) ?? "", /Win32_MappedLogicalDisk/);
  assert.equal(invocation.options.windowsHide, true);
  child.stdout.write(raw);
  child.stderr.write("");
  child.emit("close", 0);
  assert.equal(await pending, raw);
  child.emit("close", 1);
  child.emit("error", new Error("late events are ignored"));

  const stderrChild = fakeChild();
  const stderrProbe = probeWindowsMappedDrives({ platform: "win32", spawnChild: /** @type {any} */ (() => stderrChild), timeoutMs: 1000 });
  stderrChild.stderr.write("probe denied\n");
  stderrChild.emit("close", 13);
  await assert.rejects(stderrProbe, /probe denied/);

  const codedChild = fakeChild();
  const codedProbe = probeWindowsMappedDrives({ platform: "win32", spawnChild: /** @type {any} */ (() => codedChild), timeoutMs: 1000 });
  codedChild.emit("close", 7);
  await assert.rejects(codedProbe, /exited with code 7/);

  const failedChild = fakeChild();
  const failedProbe = probeWindowsMappedDrives({ platform: "win32", spawnChild: /** @type {any} */ (() => failedChild), timeoutMs: 1000 });
  failedChild.emit("error", new Error("spawn ENOENT"));
  await assert.rejects(failedProbe, /spawn ENOENT/);

  const throwingSpawn = /** @type {any} */ (() => { throw "offline"; });
  await assert.rejects(probeWindowsMappedDrives({ platform: "win32", spawnChild: throwingSpawn }), /offline/);
  await assert.rejects(probeWindowsMappedDrives({
    platform: "win32",
    spawnChild: /** @type {any} */ (() => { throw new Error("blocked by policy"); }),
  }), /blocked by policy/);

  const hugeChild = fakeChild();
  const hugeProbe = probeWindowsMappedDrives({ platform: "win32", spawnChild: /** @type {any} */ (() => hugeChild), timeoutMs: 1000 });
  hugeChild.stdout.write("x".repeat(70 * 1024));
  await assert.rejects(hugeProbe, /exceeded its bound/);
  assert.equal(hugeChild.killed, true);

  const hangingChild = fakeChild();
  hangingChild.kill = () => { throw new Error("already gone"); };
  await assert.rejects(
    probeWindowsMappedDrives({ platform: "win32", spawnChild: /** @type {any} */ (() => hangingChild), timeoutMs: 5 }),
    /timed out after 5 ms/,
  );

  const detectedChild = fakeChild();
  const detected = detectWindowsWslDrives({ platform: "win32", spawnChild: /** @type {any} */ (() => detectedChild) });
  detectedChild.stdout.write(raw);
  detectedChild.emit("close", 0);
  assert.deepEqual(await detected, [Z]);
});

test("apply keeps a faulty prompt or route registration from breaking the row", async () => {
  /** @type {string[]} */
  const debug = [];
  /** @type {any[]} */
  const contexts = [];
  const systemPrompt = {
    /** @param {any} entry */
    context(entry) { contexts.push(entry); },
    getContextOrder: () => 150,
  };
  const good = {
    session: { header: { cwd: CWD } },
    ctx: { inject(/** @type {string[]} */ deps, /** @type {(scope: any) => void} */ callback) { callback({ systemPrompt }); } },
  };
  const bad = {
    session: { header: { cwd: CWD } },
    ctx: { inject() { throw new Error("prompt refused"); } },
  };
  /** @type {(payload: unknown) => unknown} */
  let created = () => undefined;
  const cache = new WindowsPathMapCache({ reader: async () => [Z], refreshMs: 1000 });
  apply({
    logger: { debug: (message) => { debug.push(message); } },
    get: (name) => name === "agents" ? { list: () => [] } : undefined,
    on: (_event, listener) => { created = listener; return () => {}; },
    inject: (deps, callback) => {
      if (deps.includes("connection")) callback({
        connection: { fetch: { register: () => () => {} } },
        effect: () => {},
      });
    },
  }, { enabled: true }, { cache });
  assert.equal(typeof created, "function");
  created?.({});
  created?.({ agent: bad });
  assert.ok(debug.some((message) => message.includes("could not install prompt context") && message.includes("prompt refused")));
  created?.({ agent: good });
  created?.({ agent: good });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].order, 151);
  assert.match(contexts[0].text(), /Windows drive Z:/);

  /** @type {string[]} */
  const debug2 = [];
  apply({
    logger: { debug: (message) => { debug2.push(message); } },
    get: () => { throw new Error("registry unavailable"); },
    on: () => () => {},
    inject: () => { throw new Error("route refused"); },
  }, { enabled: true, refreshMs: 123, probeTimeoutMs: 456 }, { cache });
  assert.ok(debug2.some((message) => message.includes("could not sweep live agents") && message.includes("registry unavailable")));
  assert.ok(debug2.some((message) => message.includes("could not mount the mapping route") && message.includes("route refused")));

  // Default collaborators are optional: constructing the row with no live
  // WSL agents and no connection scope still mounts without probing.
  apply({ get: () => ({ list: () => [] }), on: () => () => {} }, { enabled: true, refreshMs: 10, probeTimeoutMs: 100 });
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test("Layer B placeholder and remote-host sessions omit mapped-drive prompt guidance", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "dsh-windows-paths-b-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-Ubuntu-24.04",
    cwd: "/home/alice/project",
    directory: "project",
  }));
  try {
    /** @type {any[]} */
    const contexts = [];
    const systemPrompt = { context: (/** @type {any} */ entry) => { contexts.push(entry); }, getContextOrder: () => 150 };
    const placeholderAgent = {
      session: { header: { cwd: placeholder } },
      ctx: { inject: (/** @type {readonly string[]} */ _deps, /** @type {(scope: any) => void} */ callback) => { callback({ systemPrompt }); } },
    };
    const remoteHostSession = { header: { cwd: CWD } };
    const remoteHostAgent = {
      session: remoteHostSession,
      ctx: {
        get: (/** @type {string} */ name) => name === "workingDirectory"
          ? { host: (/** @type {unknown} */ target) => target === remoteHostSession ? { id: "wsl-Ubuntu-24.04" } : undefined }
          : undefined,
        inject: (/** @type {readonly string[]} */ _deps, /** @type {(scope: any) => void} */ callback) => { callback({ systemPrompt }); },
      },
    };
    /** @type {(payload: unknown) => unknown} */
    let created = () => undefined;
    const cache = new WindowsPathMapCache({ reader: async () => [Z], refreshMs: 1000 });
    apply({
      get: (name) => name === "agents" ? { list: () => [] } : undefined,
      on: (_event, listener) => { created = listener; return () => {}; },
    }, { enabled: true, remoteWorkspaceStore: store }, { cache });
    created({ agent: placeholderAgent });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(contexts.length, 0, "Layer B placeholder cwd does not install mapped-drive prompt guidance");

    created({ agent: remoteHostAgent });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0].text(), "", "active workingDirectoryHost suppresses mapped-drive guidance");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("preview strip suppresses fetching and rendering on remote-host and Layer B placeholder sessions", async () => {
  let calls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => {
    calls += 1;
    return new Response(JSON.stringify({ checkedAt: 42, mappings: [Z] }), { status: 200 });
  });
  try {
    /** @type {Array<() => any>} */
    const effects = [];
    const react = /** @type {any} */ ({
      createElement(/** @type {any} */ type, /** @type {any} */ props, /** @type {any[]} */ ...children) { return { type, props: { ...(props ?? {}), children } }; },
      useState(/** @type {any} */ initial) { return [typeof initial === "function" ? initial() : initial, () => {}]; },
      useEffect(/** @type {() => any} */ effect) { effects.push(effect); },
    });
    const Preview = createWindowsPathsPreview(react, { useTranslate: () => (/** @type {string} */ key) => key });
    const placeholder = "C:\\Users\\you\\.dsh\\data\\client-ui-exec-host\\workspaces\\0123456789abcdef\\proj";
    const turn = { data: { get: (/** @type {string} */ key) => key === "turn-tail" ? { closing: { blocks: [{ kind: "text", text: `见 [文档](<${FILE}>)` }] } } : undefined } };
    const baseProps = { ctx: /** @type {any} */ ({}), sessionId: "s1", turn, openFile: () => {} };

    assert.equal(Preview({
      ...baseProps,
      useSessions: (/** @type {(state: any) => any} */ select) => select({ byId: { s1: { cwd: "/home/alice/proj" } } }),
      useProjection: (/** @type {string} */ name) => name === "workingDirectoryHost" ? { id: "wsl-Ubuntu-24.04" } : undefined,
    }), null);
    assert.equal(Preview({
      ...baseProps,
      useSessions: (/** @type {(state: any) => any} */ select) => select({ byId: { s1: { cwd: "/home/alice/proj", localPath: placeholder } } }),
      useProjection: () => { throw new Error("projection missing"); },
    }), null);
    for (const effect of effects) {
      const cleanup = effect();
      if (typeof cleanup === "function") cleanup();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(calls, 0, "remote sessions must not fetch mapped-drive views");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
