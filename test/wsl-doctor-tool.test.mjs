/**
 * Tests for the `wsl_doctor` tool row (WSL-317): the digest's shape, the
 * rendered text, and the mounting — the distro resolution through the
 * workingDirectory service, the explicit-distro override, and the refusals
 * when neither resolves.
 *
 *   node test/wsl-doctor-tool.test.mjs
 *
 * The doctor itself is faked at the context seam (`ctx.doctor`); its
 * collection and merge are the doctor suite's business.
 */

import { createImmediateChecks } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digestReport, renderDigest, apply, inject, doctorCollector, execHostToolSurface, execHostBlockedTools, execHostOuterWorkspaceWarning, parseDistroHomeFromReport, sectionOf as digestSectionOf, SECTIONS, CHECK_CATALOG } from "../lib/wsl-doctor-tool.js";
import { doctorReport } from "../lib/doctor-report.js";
import { environmentSnapshot, markConfinedWslEnvironment, mergeEnvironmentReport } from "../lib/environment-watch.js";
import { markWslPtcRuntimeActive } from "../lib/ptc-wsl-bridge.js";

const DISTRO_UNC = "\\\\wsl.localhost\\ubuntu\\home\\andy\\proj";

const BLOCKED = {
  schemaVersion: 2,
  verdict: "blocked",
  blockers: ["sandbox.bwrap", "session.systemd"],
  distroVerdicts: [{ name: "ubuntu", verdict: "blocked", blockers: ["sandbox.bwrap", "session.systemd"] }],
  summary: { ok: 30, warn: 2, fail: 2, info: 4, skipped: 1 },
  checks: [
    { id: "sandbox.bwrap", status: "fail", detail: "missing; every confined command fails closed without it", remedy: "wsl.exe -d ubuntu -u root -- apt-get install -y bubblewrap" },
    { id: "session.systemd", status: "fail", detail: "none init", remedy: "set [boot] systemd=true in /etc/wsl.conf" },
    { id: "tools.rg", status: "warn", detail: "missing; in-distro search degrades" },
    { id: "functional.exec", status: "skipped", detail: "skipped: blocked by agent.handshake" },
    { id: "peers.versions", status: "ok" },
  ],
};

const READY = {
  schemaVersion: 2,
  verdict: "ready",
  blockers: [],
  distroVerdicts: [{ name: "ubuntu", verdict: "ready", blockers: [] }],
  summary: { ok: 35, warn: 0, fail: 0, info: 4, skipped: 0 },
  checks: [{ id: "sandbox.bwrap", status: "ok" }],
};

const { check, summary } = createImmediateChecks();

await check("digestReport lists every failing check with its remedy and counts the rest", () => {
  const digest = digestReport(BLOCKED);
  assert.equal(digest.verdict, "blocked");
  assert.deepEqual(digest.blockers, ["sandbox.bwrap", "session.systemd"]);
  assert.deepEqual(digest.failing.map((entry) => entry.id), ["sandbox.bwrap", "session.systemd"]);
  assert.match(digest.failing[0]?.remedy ?? "", /apt-get install -y bubblewrap/);
  assert.equal(digest.warningCount, 2);
  assert.equal(digest.skippedCount, 1);
  const ready = digestReport(READY);
  assert.deepEqual(ready.failing, []);
  assert.equal(ready.verdict, "ready", "a ready report digests to an empty failing list");
  assert.match(ready.note, /ready covers the checks in this run/);
  assert.match(ready.note, /does not promise/);
});

await check("renderDigest speaks verdict, per-failure remedies, and the ready note", () => {
  const blocked = renderDigest(digestReport(BLOCKED));
  assert.match(blocked, /^wsl doctor verdict: BLOCKED/);
  assert.match(blocked, /\[FAIL\] sandbox\.bwrap: missing; every confined command fails closed without it/);
  assert.match(blocked, /fix: wsl\.exe -d ubuntu -u root -- apt-get install -y bubblewrap/);
  assert.match(blocked, /\[FAIL\] session\.systemd: none init/);
  assert.match(blocked, /\[WARN\] tools\.rg/);
  assert.match(blocked, /\[SKIP\] functional\.exec — skipped: blocked by agent\.handshake/);
  assert.match(blocked, /\[ OK \] peers\.versions/);
  assert.match(blocked, /blocked by: sandbox\.bwrap, session\.systemd/);
  const ready = renderDigest(digestReport(READY));
  assert.match(ready, /^wsl doctor verdict: READY/);
  assert.match(ready, /\[ OK \] sandbox\.bwrap/);
  assert.match(ready, /ready covers the checks in this run/);
});

await check("a multi-distro report groups the tallies by distro and names the session", () => {
  const MULTI = {
    verdict: "blocked",
    blockers: ["session.systemd", "session.linger"],
    distroVerdicts: [
      { name: "ubuntu", verdict: "ready", blockers: [] },
      { name: "alpine-bt", verdict: "blocked", blockers: ["session.systemd", "session.linger"] },
    ],
    checks: [
      { id: "distro.reachable", status: "ok", distro: "ubuntu", title: "Distro \"ubuntu\"", detail: "answers commands" },
      { id: "session.linger", status: "ok", distro: "ubuntu", title: "Linger", detail: "Linger=yes" },
      { id: "distro.reachable", status: "ok", distro: "alpine-bt", title: "Distro \"alpine-bt\"", detail: "answers commands" },
      { id: "session.systemd", status: "fail", distro: "alpine-bt", title: "systemd as PID 1", detail: "none init(alpine-bt)", remedy: "enable [boot] systemd=true" },
      { id: "session.linger", status: "fail", distro: "alpine-bt", title: "Linger", detail: "unset", remedy: "loginctl enable-linger" },
      { id: "tools.rg", status: "warn", distro: "alpine-bt", title: "rg", detail: "missing" },
      { id: "git.win-safe", status: "ok", title: "Windows git trust", detail: "whitelisted" },
    ],
  };
  const digest = digestReport(MULTI, "ubuntu");
  assert.deepEqual(
    digest.distros.map((tally) => [tally.name, tally.ok, tally.warn, tally.fail, tally.session, tally.verdict]),
    [
      ["ubuntu", 2, 0, 0, true, "ready"],
      ["alpine-bt", 1, 1, 2, undefined, "blocked"],
      ["(host)", 1, 0, 0, undefined, undefined],
    ],
    "first-appearance order, per-distro tallies, session flag, distro verdicts; host-wide checks group under (host)",
  );
  const rendered = renderDigest(digest);
  assert.match(rendered, /== ubuntu \(this session's distro\) =/);
  assert.match(rendered, /\[ OK \] session\.linger — Linger: Linger=yes/);
  assert.match(rendered, /== alpine-bt =/);
  assert.match(rendered, /\[FAIL\] session\.systemd — systemd as PID 1: none init\(alpine-bt\)/);
  assert.match(rendered, /\[WARN\] tools\.rg — rg: missing/);
  assert.match(rendered, /fix: enable \[boot\] systemd=true/);
  assert.match(rendered, /== \(host — Windows and global checks\) =/);
  assert.match(rendered, /blocked by: alpine-bt\/session\.systemd, alpine-bt\/session\.linger/, "the footer names every blocker with its id");
  const single = digestReport({ ...MULTI, checks: MULTI.checks.filter((entry) => entry.distro === "ubuntu") }, "ubuntu");
  assert.equal(single.distros.length, 1, "a single-distro report still carries one tally");
});

/** Mount the row against a fake context and capture the registered tool.
 * @param {{ cwd?: string, agentless?: boolean, report?: object, calls?: string[], options?: Array<{ quick?: boolean, sections?: string[] }> }} options - the fixture.
 * @returns {Promise<{ tool: { name: string, execute: (args: { distro?: string, depth?: string, section?: string }, exec: { agent?: unknown, signal?: unknown }) => Promise<{ verdict: string, blockers: string, report: string }> }, calls: string[], options: Array<{ quick?: boolean, sections?: string[] }> }>} the tool, the doctor's call log, and the scope options each call carried. */
const mount = async ({ cwd = DISTRO_UNC, agentless = false, report = READY, calls = [], options = [] } = {}) => {
  /** @type {unknown[]} */
  const registered = [];
  const ctx = {
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => cwd },
    doctor: async (/** @type {string} */ distro, /** @type {{ quick?: boolean, sections?: string[] } | undefined} */ scope) => {
      calls.push(distro);
      options.push(scope ?? {});
      return report;
    },
  };
  // Synchronous apply, awaited for parity with the row's shape.
  await apply(/** @type {any} */ (ctx));
  return { tool: /** @type {any} */ (registered[0]), calls, options };
};

await check("the depth description promises no registry query the doctor no longer makes", async () => {
  const { tool } = await mount();
  const depth = /** @type {any} */ (tool).parameters.properties.depth;
  assert.doesNotMatch(depth.description, /registry/i);
});

await check("execute resolves the session distro and returns the digest", async () => {
  const { tool, calls } = await mount();
  assert.equal(tool.name, "wsl_doctor");
  assert.match(/** @type {any} */ (tool).description, /Default depth "quick"/);
  assert.doesNotMatch(/** @type {any} */ (tool).description, /first command should succeed/);
  const result = await tool.execute({}, { agent: { id: "a1" } });
  assert.deepEqual(calls, ["ubuntu"], "the session's distro resolves from the workingDirectory service");
  assert.equal(result.verdict, "ready");
  assert.equal(result.blockers, "");
  assert.match(result.report, /^wsl doctor verdict: READY/);
});

await check("an explicit distro wins, and the blocked digest carries the remedies", async () => {
  const { tool, calls } = await mount({ report: BLOCKED });
  const result = await tool.execute({ distro: "Debian" }, { agent: { id: "a1" } });
  assert.deepEqual(calls, ["Debian"], "an explicit distro wins over the session resolution");
  assert.equal(result.verdict, "blocked");
  assert.equal(result.blockers, "sandbox.bwrap, session.systemd");
  assert.match(result.report, /fix: set \[boot\] systemd=true/);
});

await check("an unresolvable distro refuses with the pass-one hint", async () => {
  const { tool } = await mount({ cwd: "/mnt/c/Users/x/proj" });
  await assert.rejects(
    () => tool.execute({}, { agent: { id: "a1" } }),
    /could not resolve the session's distro/,
    "a host cwd names no distro",
  );
  await assert.rejects(
    () => tool.execute({}, {}),
    /requires an agent Session/,
    "no agent and no distro is a refusal, not a guess",
  );
});

await check("digestReport derives everything when the report lacks the optional fields", async () => {
  const digest = digestReport({ checks: [
    { id: "x.y", status: "fail", detail: "d", remedy: "" },
    { id: "a.b", status: "ok" },
  ] });
  assert.equal(digest.verdict, "blocked", "no verdict field — derived from the failing checks");
  assert.deepEqual(digest.blockers, ["x.y"], "no blockers field — derived too");
  assert.equal(digest.warningCount, 0, "no summary — counted from the checks");
  assert.equal(digest.skippedCount, 0);
  assert.deepEqual(digest.distroVerdicts, []);
  assert.equal(digest.failing[0]?.remedy, "no remedy — see docs/DIAGNOSTICS.md", "an empty remedy names the map");
  const rendered = renderDigest(digest);
  assert.match(rendered, /  fix: no remedy — see docs\/DIAGNOSTICS\.md/, "an empty remedy renders the map pointer instead");
});

await check("the row injects only its eager reads", () => {
  assert.deepEqual(inject, ["tools", "workingDirectory"], "cordis 4 refuses an undeclared ctx property read; doctor resolves per call");
});

await check("depth quick and section follow-ups reach the collector as scope options", async () => {
  const { tool, options } = await mount();
  await tool.execute({ depth: "quick" }, { agent: { id: "a1" } });
  await tool.execute({ section: "session" }, { agent: { id: "a1" } });
  await tool.execute({}, { agent: { id: "a1" } });
  assert.deepEqual(options[0], { quick: true }, "depth quick forwards the quick profile");
  assert.deepEqual(options[1], { sections: ["session"] }, "section forwards a one-section scope");
  await tool.execute({ depth: "full" }, { agent: { id: "a1" } });
  assert.deepEqual(options[3], {}, "depth full forwards no scope — a full run");
});

await check("digestReport tallies the sections a scoped report carried, in SECTIONS order", () => {
  const digest = digestReport({
    verdict: "ready",
    blockers: [],
    scope: { sections: ["host", "session", "sandbox"], quick: true },
    checks: [
      { id: "distro.reachable", status: "ok" },
      { id: "distro.identity", status: "info" },
      { id: "session.linger", status: "fail", detail: "unset", remedy: "enable-linger" },
      { id: "sandbox.bwrap", status: "ok" },
      { id: "agent.handshake", status: "info", detail: "out of scope" },
    ],
  });
  assert.deepEqual(digest.sections, [
    { section: "host", ok: 1, warn: 0, fail: 0, unknown: 0 },
    { section: "sandbox", ok: 1, warn: 0, fail: 0, unknown: 0 },
    { section: "session", ok: 0, warn: 0, fail: 1, unknown: 0 },
  ], "info-only and out-of-scope sections do not appear; order follows SECTIONS");
  assert.deepEqual(digest.scope, { sections: ["host", "session", "sandbox"], quick: true });
  const rendered = renderDigest(digest);
  assert.match(rendered, /\[ OK \] distro\.reachable/);
  assert.match(rendered, /\[FAIL\] session\.linger: unset/);
  assert.match(rendered, /\[INFO\] agent\.handshake/);
});

await check("sectionOf parity with the doctor CLI's own mapping", async () => {
  const doctor = await import("../scripts/doctor.mjs");
  const ids = [
    "distro.reachable", "distro.identity", "distro.dns", "distro.wsl-conf-boot",
    "sandbox.bwrap", "functional.sandbox", "session.linger", "runtime.scopes",
    "distro.wsl-conf-interop", "distro.wsl-conf-automount", "config.effective",
    "agent.handshake", "functional.exec", "peers.versions", "git.win-safe", "functional.native",
  ];
  for (const id of ids) {
    assert.equal(digestSectionOf(id), doctor.sectionOf(id), `sectionOf("${id}") agrees with the CLI`);
  }
  assert.deepEqual(doctor.SECTIONS, SECTIONS, "the section lists match");
});

await check("a provided doctor service wins through ctx.get without an inject", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {string[]} */
  const calls = [];
  const ctx = {
    get: (/** @type {string} */ name) => name === "doctor"
      ? async (/** @type {string} */ distro) => { calls.push(distro); return READY; }
      : undefined,
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => DISTRO_UNC },
  };
  await apply(ctx);
  const tool = /** @type {{ name: string, execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ verdict: string }> }} */ (registered[0]);
  const result = await tool.execute({}, { agent: { id: "a1" } });
  assert.deepEqual(calls, ["ubuntu"], "the provided service collects, the digest is its report's");
  assert.equal(result.verdict, "ready");
});

await check("a mounted context without a doctor service falls back to the package report", async () => {
  // A cordis Context answers an undeclared service property by throwing, and
  // `doctor` is deliberately not injected (no host row provides it). After
  // `get` reports the service absent the resolver must not read the property.
  class CordisLike {
    get() { return undefined; }
    get doctor() { throw new Error('cannot get property "doctor" without inject'); }
  }
  const collector = await doctorCollector(/** @type {any} */ (new CordisLike()));
  assert.equal(collector, doctorReport, "the package's own collector is the fallback");
});

/**
 * A mutable report body for the environment-watch checks.
 * @typedef {{ checks: Array<{ id: string, status: string, title?: string, detail?: string, remedy?: string, distro?: string }>, summary: Record<string, number> }} WatchReport
 */

await check("the environment watch stays silent when the registry is absent", () => {
  /** @type {WatchReport} */
  const report = { checks: [], summary: { ok: 1 } };
  assert.deepEqual(mergeEnvironmentReport(report, environmentSnapshot({ get: () => undefined })), report, "no registry, no row");
  assert.deepEqual(mergeEnvironmentReport(report, environmentSnapshot({})), report, "a context without a lookup adds no row");
});

await check("a mounted environment registry is reported as unconfined", () => {
  /** @type {WatchReport} */
  const base = { checks: [], summary: { ok: 1 } };
  const merged = mergeEnvironmentReport(
    base,
    environmentSnapshot({ get: (name) => name === "execHosts" ? {} : undefined }),
  );
  const row = merged.checks.find((entry) => entry.id === "environment.unconfined");
  assert.equal(row?.status, "warn");
  assert.match(String(row?.detail), /bypass the bwrap fence/);
  assert.equal(merged.summary.warn, 1);
});

await check("the tool reports a mounted environment registry in its digest", async () => {
  /** @type {unknown[]} */
  const registered = [];
  const ctx = {
    get: (/** @type {string} */ name) => name === "doctor"
      ? async () => READY
      : name === "execHosts" ? {} : undefined,
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => DISTRO_UNC },
  };
  await apply(ctx);
  const tool = /** @type {{ name: string, execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ verdict: string, report: string }> }} */ (registered[0]);
  const result = await tool.execute({}, { agent: { id: "a1" } });
  assert.match(result.report, /\[WARN\] environment\.unconfined/);
});

await check("the doctor warns when a WSL host is selected beside local-only tools", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "ubuntu" }] };
  markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/andy/proj" }) };
      if (name === "tools") return { getAll: () => [{ name: "bash", host: "bound" }, { name: "document_render" }, { name: "present" }, { name: "load_workspace_dependencies" }] };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => DISTRO_UNC },
    doctor: async () => READY,
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registered[0]);
  const result = await tool.execute({ distro: "ubuntu" }, { agent: { id: "a1", session: { id: "s1" } } });
  assert.match(result.report, /\[WARN\] exec-host\.tool-surface/u);
  assert.match(result.report, /document_render/u);
  assert.match(result.report, /present/u);
  assert.match(result.report, /load_workspace_dependencies/u);
  assert.doesNotMatch(result.report, /exec-host\.tool-surface[^\n]*bash/u, "bound tools are not named as unsupported");
  assert.doesNotMatch(result.report, /exec-host\.tool-surface[^\n]*third-party/u, "a built-in-only surface is not labelled third-party");
  assert.match(result.report, /preset-wsl/u);
});

await check("the doctor warns that run_code is blocked on a WSL host because PTC runs on the host", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "ubuntu" }] };
  markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/andy/proj" }) };
      if (name === "tools") return { getAll: () => [{ name: "bash", host: "bound" }, { name: "run_code", host: "bound" }] };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => DISTRO_UNC },
    doctor: async () => READY,
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registered[0]);
  const result = await tool.execute({ distro: "ubuntu" }, { agent: { id: "a1", session: { id: "s1" } } });
  assert.match(result.report, /\[WARN\] exec-host\.ptc-runtime/u);
  assert.match(result.report, /run_code/u);
  assert.match(result.report, /PTC programs run inside the distro/u);
  assert.match(result.report, /ptc-runtime-wsl/u, "the detail names the row that lifts this limitation");
  assert.doesNotMatch(result.report, /\[WARN\] exec-host\.tool-surface/u, "bound bash/run_code are not undeclared-host tools");

  const local = {
    get: (/** @type {string} */ name) => name === "execHostPolicy"
      ? { currentHost: () => ({ kind: "local" }) }
      : name === "execHosts" ? execHosts
        : name === "tools" ? { getAll: () => [{ name: "run_code", host: "bound" }] } : undefined,
  };
  assert.equal(execHostBlockedTools(local, { session: { id: "s1" } }), undefined, "a local host does not report PTC as blocked");
  const ssh = {
    get: (/** @type {string} */ name) => name === "execHostPolicy"
      ? { currentHost: () => ({ kind: "exec-host", id: "ssh-prod" }) }
      : name === "execHosts" ? { list: () => [{ handle: "ssh-prod", displayName: "prod" }] }
        : name === "tools" ? { getAll: () => [{ name: "run_code", host: "bound" }] } : undefined,
  };
  assert.equal(execHostBlockedTools(ssh, { session: { id: "s1" } }), undefined, "only confined WSL hosts contribute this finding");

  const unmark = markWslPtcRuntimeActive(ctx);
  try {
    assert.equal(execHostBlockedTools(ctx, { session: { id: "s1" } }), undefined, "active ptc-runtime-wsl clears exec-host.ptc-runtime");
    const activeResult = await tool.execute({ distro: "ubuntu" }, { agent: { id: "a1", session: { id: "s1" } } });
    assert.doesNotMatch(activeResult.report, /\[WARN\] exec-host\.ptc-runtime/u);
  } finally {
    unmark();
  }
  const restored = await tool.execute({ distro: "ubuntu" }, { agent: { id: "a1", session: { id: "s1" } } });
  assert.match(restored.report, /\[WARN\] exec-host\.ptc-runtime/u, "disposing ptc-runtime-wsl restores the warning");
});

await check("the doctor reads a selected WSL host from execHostPolicy.currentHost", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {string[]} */
  const calls = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "ubuntu" }] };
  markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/andy/proj" }) };
      if (name === "tools") return { getAll: () => [{ name: "bash", host: "bound" }, { name: "document_render" }] };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => "C:\\Users\\you\\proj" },
    doctor: async (/** @type {string} */ distro) => {
      calls.push(distro);
      return READY;
    },
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registered[0]);
  const result = await tool.execute({}, { agent: { id: "a1", session: { id: "s1" } } });
  assert.deepEqual(calls, ["ubuntu"], "the new host id still names the selected distro");
  assert.match(result.report, /\[WARN\] exec-host\.tool-surface/u);
  assert.match(result.report, /document_render/u);
});

await check("execHostPolicy's local or malformed selection resolves no host", () => {
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "ubuntu" }] };
  markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
  /** @type {Record<string, unknown>} */
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "local" }) };
      if (name === "tools") return { getAll: () => [{ name: "document_render" }] };
      return undefined;
    },
  };
  assert.equal(execHostToolSurface(ctx, { session: { id: "s1" } }), undefined);
  const malformed = {
    get: (/** @type {string} */ name) => name === "execHostPolicy"
      ? { currentHost: () => ({ kind: "exec-host", id: "" }) }
      : undefined,
  };
  assert.equal(execHostToolSurface(malformed, { session: { id: "s1" } }), undefined, "a malformed selection resolves no host");
});

await check("the doctor stays quiet when the WSL host selection has only bound tools", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "ubuntu" }] };
  markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/andy/proj" }) };
      if (name === "tools") return { getAll: () => [{ name: "bash", host: "bound" }, { name: "read", host: "bound" }] };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => DISTRO_UNC },
    doctor: async () => READY,
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registered[0]);
  const result = await tool.execute({ distro: "ubuntu" }, { agent: { id: "a1", session: { id: "s1" } } });
  assert.doesNotMatch(result.report, /exec-host\.tool-surface/u);
});

await check("execute resolves a distro from a selected WSL execution host", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {string[]} */
  const calls = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "ubuntu" }] };
  markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/andy/proj" }) };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => "C:\\Users\\you\\proj" },
    doctor: async (/** @type {string} */ distro) => {
      calls.push(distro);
      return READY;
    },
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ verdict: string }> }} */ (registered[0]);
  const result = await tool.execute({}, { agent: { id: "a1", session: { id: "s1" } } });
  assert.deepEqual(calls, ["ubuntu"], "the wsl-<distro> handle names the distro without an explicit argument");
  assert.equal(result.verdict, "ready");
});

await check("execute falls back to the selected host's display name", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {string[]} */
  const calls = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "build-wsl", displayName: "Ubuntu-24.04" }] };
  markConfinedWslEnvironment(execHosts, "build-wsl");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "build-wsl", cwd: "/home/andy/proj" }) };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => "C:\\Users\\you\\proj" },
    doctor: async (/** @type {string} */ distro) => {
      calls.push(distro);
      return READY;
    },
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ verdict: string }> }} */ (registered[0]);
  await tool.execute({}, { agent: { id: "a1", session: { id: "s1" } } });
  assert.deepEqual(calls, ["Ubuntu-24.04"]);
});

await check("execute refuses a selected host whose label cannot name a distro", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {Record<string, unknown>} */
  const execHosts = { list: () => [{ handle: "build-wsl", displayName: "Build machine" }] };
  markConfinedWslEnvironment(execHosts, "build-wsl");
  const ctx = {
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return execHosts;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "build-wsl", cwd: "/home/andy/proj" }) };
      return undefined;
    },
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: { ensure: async () => "C:\\Users\\you\\proj" },
    doctor: async () => READY,
  };
  await apply(/** @type {any} */ (ctx));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<unknown> }} */ (registered[0]);
  await assert.rejects(
    () => tool.execute({}, { agent: { id: "a1", session: { id: "s1" } } }),
    /could not resolve the session's distro/u,
  );
});

await check("CHECK_CATALOG covers every check id the doctor CLI can emit", () => {
  const scriptsRoot = fileURLToPath(new URL("../scripts/", import.meta.url));
  const doctorDir = join(scriptsRoot, "doctor");
  const sources = [
    readFileSync(join(scriptsRoot, "doctor.mjs"), "utf8"),
    ...readdirSync(doctorDir).filter((name) => name.endsWith(".mjs")).map((name) => readFileSync(join(doctorDir, name), "utf8")),
  ];
  const source = sources.join("\n");
  /** @type {Set<string>} */
  const emitted = new Set();
  for (const match of source.matchAll(/\bcheck\("([a-z][A-Za-z0-9.-]+)"/g)) emitted.add(match[1] ?? "");
  for (const match of source.matchAll(/\{ id: "([a-z][A-Za-z0-9.-]+)"/g)) emitted.add(match[1] ?? "");
  // The optional-tool loop builds `tools.${tool}` ids from this list.
  const toolsRow = source.match(/const optionalTools = \[\[.*?\]\];/)?.[0] ?? "";
  for (const name of toolsRow.matchAll(/\["([a-z]+)", "/g)) emitted.add(`tools.${name[1] ?? ""}`);
  assert.ok(emitted.size > 30, "the extraction found the CLI's checks, not a broken regex");
  const catalog = new Set(CHECK_CATALOG);
  assert.ok(emitted.has("config.migration"), "the Layer B migration check is emitted by the CLI");
  assert.ok(catalog.has("config.migration"), "the Layer B migration check is cataloged");
  const missing = [...emitted].filter((id) => !catalog.has(id));
  assert.deepEqual(missing, [], "every emitted id is cataloged");
  const extra = CHECK_CATALOG.filter((id) => !emitted.has(id));
  assert.deepEqual(extra, [], "the catalog carries no id the CLI stopped emitting");
});

await check("a scoped report still lists the unexecuted checks as explicit skips", () => {
  const digest = digestReport({ verdict: "ready", blockers: [], checks: [{ id: "distro.reachable", status: "ok", distro: "ubuntu", title: "Distro \"ubuntu\"", detail: "answers commands" }] });
  const notRun = digest.items.filter((item) => item.distro === "(not run)");
  assert.ok(notRun.length >= CHECK_CATALOG.length - 1, "every unreported catalog id appears once");
  assert.ok(notRun.every((item) => item.status === "skipped" && item.detail === "not run in this scope" && item.scopeSkip === true));
  assert.equal(digest.notRun, notRun.length, "the digest counts the same synthetic rows it lists");
  const rendered = renderDigest(digest);
  assert.match(rendered, /== \(not run in this scope\) =/);
  assert.ok(!rendered.includes("agent.handshake: not run in this scope"), "individual skip rows collapse into one summary line");
  assert.match(rendered, /\[SKIP\] not run in this scope — no scope recorded for this report \(\d+\): .*\bagent\.handshake\b/);
  assert.match(rendered, /\[ OK \] distro\.reachable — Distro "ubuntu": answers commands/);
});

await check("the skip summary names the scope profile that left checks unrun", () => {
  const digest = digestReport({
    verdict: "ready",
    blockers: [],
    checks: [{ id: "distro.reachable", status: "ok", distro: "ubuntu", title: "Distro \"ubuntu\"", detail: "answers commands" }],
    scope: { sections: ["host", "session", "sandbox"], quick: true },
  });
  const rendered = renderDigest(digest);
  assert.match(rendered, /\[SKIP\] not run in this scope — the quick profile covers the prerequisites and the optional tools only \(\d+\): .*\bconfig\.wslconfig\b/);
  const sectioned = renderDigest(digestReport({
    verdict: "ready",
    blockers: [],
    checks: [{ id: "distro.reachable", status: "ok", distro: "ubuntu", title: "Distro \"ubuntu\"", detail: "answers commands" }],
    scope: { sections: ["sandbox"], quick: false },
  }));
  assert.match(sectioned, /\[SKIP\] not run in this scope — the run covered only: sandbox \(\d+\):/);
});

// ── Digest localization: the skeleton follows the app's message locale ──────
// The digest renders through the shared message catalogs, so a Chinese UI
// reads a Chinese skeleton (the per-check facts stay English — remedies carry
// copy-paste commands). English is the default, which every earlier assertion
// above already pins.
{
  const { configureMessagesLocale, resetMessagesLocaleForTests } = await import("../lib/messages.js");
  configureMessagesLocale("zh");
  try {
    const rendered = renderDigest(digestReport(BLOCKED));
    assert.match(rendered, /wsl doctor 裁决：BLOCKED/u);
    assert.match(rendered, /== （宿主——Windows 与全局检查） =/u);
    assert.match(rendered, /阻断项：/u);
    assert.match(rendered, /重跑即复核/u);
    assert.ok(rendered.includes("sandbox.bwrap"), "check facts stay verbatim");
    assert.ok(rendered.includes("wsl.exe -d ubuntu -u root -- apt-get install -y bubblewrap"), "remedies stay verbatim");
    assert.match(rendered, /\[SKIP\] functional\.exec——被前置阻断：blocked by agent\.handshake/u, "the gated skip names its blocker in Chinese");
    const ready = renderDigest(digestReport(READY));
    assert.match(ready, /wsl doctor 裁决：READY/u);
    assert.match(ready, /ready 只覆盖本次检查/u);
  } finally {
    resetMessagesLocaleForTests();
  }
  assert.match(renderDigest(digestReport(READY)), /wsl doctor verdict: READY/u, "the default is English again");
}

await check("wsl_doctor declares host: independent and execHostToolSurface skips independent tools", async () => {
  /** @type {any} */
  let registered;
  await apply({
    tools: { register: (tool) => { registered = tool; } },
    workingDirectory: { ensure: async () => "C:\\Users\\you\\proj" },
  });
  assert.equal(registered?.name, "wsl_doctor");
  assert.equal(registered?.host, "independent");

  const { markConfinedWslEnvironment } = await import("../lib/environment-watch.js");
  const registry = { __id: "doctor-test-indep" };
  const unmark = markConfinedWslEnvironment(registry, "wsl-ubuntu-indep");
  try {
    const surface = execHostToolSurface({
      get: (name) => {
        if (name === "execHosts") return registry;
        if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu-indep", cwd: "/home/u/p" }) };
        if (name === "tools") return {
          getAll: () => [
            { name: "bash", host: "bound" },
            { name: "present", host: "independent" },
            { name: "document_render", host: "independent" },
            { name: "lsp" },
          ],
        };
        return undefined;
      },
    }, { session: {} });
    assert.deepEqual(surface, { host: "wsl-ubuntu-indep", tools: ["lsp"] });
  } finally {
    unmark();
  }
});

await check("execHostToolSurface reports third-party tools without declared host and forwards agent scope", async () => {
  const { markConfinedWslEnvironment } = await import("../lib/environment-watch.js");
  const registry = { __id: "doctor-test-third-party" };
  const unmark = markConfinedWslEnvironment(registry, "wsl-ubuntu-tp");
  const agent = { id: "a-tp", session: { id: "s-tp" } };
  /** @type {unknown[]} */
  const scopes = [];
  try {
    const onlyThirdParty = execHostToolSurface({
      get: (name) => {
        if (name === "execHosts") return registry;
        if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu-tp", cwd: "/home/u/p" }) };
        if (name === "tools") return {
          getAll: (/** @type {unknown} */ scope) => {
            scopes.push(scope);
            return [
              null,
              { name: "" },
              { name: "bash", host: "bound" },
              { name: "web_search", host: "independent" },
              { name: "remote_exec", host: "explicit" },
              { name: "plugin_z" },
              { name: "plugin_a" },
            ];
          },
        };
        return undefined;
      },
    }, agent);
    assert.deepEqual(scopes, [agent], "agent scope is forwarded to tools.getAll");
    assert.deepEqual(onlyThirdParty, {
      host: "wsl-ubuntu-tp",
      tools: ["plugin_a", "plugin_z"],
      otherTools: ["plugin_a", "plugin_z"],
    });

    // A surface of built-ins only carries no otherTools key, and a tool the
    // run-code-guard row bridged to host: "independent" is not reported.
    const builtinOnly = execHostToolSurface({
      get: (/** @type {string} */ name) => {
        if (name === "execHosts") return registry;
        if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu-tp", cwd: "/home/u/p" }) };
        if (name === "tools") return { getAll: () => [{ name: "bash", host: "bound" }, { name: "lsp" }, { name: "present", host: "independent" }] };
        return undefined;
      },
    }, agent);
    assert.deepEqual(builtinOnly, { host: "wsl-ubuntu-tp", tools: ["lsp"] }, "built-in-only surfaces carry no otherTools key and skip bridged tools");

    /** @type {unknown[]} */
    const registered = [];
    const mixedCtx = {
      get: (/** @type {string} */ name) => {
        if (name === "execHosts") return registry;
        if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu-tp", cwd: "/home/u/p" }) };
        if (name === "tools") return {
          getAll: () => [
            { name: "bash", host: "bound" },
            { name: "lsp" },
            { name: "plugin_b" },
            { name: "plugin_a" },
          ],
        };
        return undefined;
      },
      tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
      workingDirectory: { ensure: async () => DISTRO_UNC },
      doctor: async () => READY,
    };
    await apply(/** @type {any} */ (mixedCtx));
    const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registered[0]);
    const mixed = await tool.execute({ distro: "ubuntu" }, { agent });
    assert.match(mixed.report, /\[WARN\] exec-host\.tool-surface/u);
    assert.match(mixed.report, /built-in local-only tools \(lsp\) and registered tools without a declared host \(plugin_a, plugin_b; third-party or built-in\)/u);
    assert.match(mixed.report, /HOST_UNSUPPORTED/u);
    assert.match(mixed.report, /preset-wsl/u);
    assert.match(mixed.report, /declare ToolDefinition\.host on tools your own plugin provides/u);
    assert.doesNotMatch(mixed.report, /third-party\/other|providing plugin/u, "built-ins are not called third-party and the plugin remedy is scoped to the reader's own plugins");

    /** @type {unknown[]} */
    const registeredSingle = [];
    const singleCtx = {
      get: (/** @type {string} */ name) => {
        if (name === "execHosts") return registry;
        if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu-tp", cwd: "/home/u/p" }) };
        if (name === "tools") return {
          getAll: () => [
            { name: "bash", host: "bound" },
            { name: "custom_tool" },
          ],
        };
        return undefined;
      },
      tools: { register: (/** @type {unknown} */ tool) => registeredSingle.push(tool) },
      workingDirectory: { ensure: async () => DISTRO_UNC },
      doctor: async () => READY,
    };
    await apply(/** @type {any} */ (singleCtx));
    const singleTool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registeredSingle[0]);
    const single = await singleTool.execute({ distro: "ubuntu" }, { agent });
    assert.match(single.report, /\[WARN\] exec-host\.tool-surface/u);
    assert.match(single.report, /a registered tool without a declared host \(custom_tool; third-party or built-in\)/u);
    assert.match(single.report, /declare ToolDefinition\.host on tools your own plugin provides/u);
  } finally {
    unmark();
  }
});

await check("selectedWslDistro preserves displayName casing and unconfined wsl-* handles while rejecting ssh-*", async () => {
  const { selectedWslDistro } = await import("../lib/wsl-doctor-tool.js");
  const wslRegistry = { list: () => [{ handle: "wsl-ubuntu", displayName: "Ubuntu" }] };
  const resolved = selectedWslDistro({
    get: (name) => {
      if (name === "execHosts") return wslRegistry;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd: "/home/u/p" }) };
      return undefined;
    },
  }, { session: {} });
  assert.equal(resolved, "Ubuntu", "displayName casing is preserved even when handle suffix is lowercase");

  const sshRegistry = { list: () => [{ handle: "ssh-prod", displayName: "prod" }] };
  const sshResolved = selectedWslDistro({
    get: (name) => {
      if (name === "execHosts") return sshRegistry;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "ssh-prod", cwd: "/srv/app" }) };
      return undefined;
    },
  }, { session: {} });
  assert.equal(sshResolved, undefined, "non-WSL ssh-* handle never resolves as a WSL distro");
});

await check("execute ignores workingDirectory.host and falls back to session.header.cwd when ensure fails", async () => {
  /** @type {unknown[]} */
  const registered = [];
  /** @type {string[]} */
  const calls = [];
  const execHosts = { list: () => [{ handle: "wsl-ubuntu", displayName: "Ubuntu" }] };
  await apply(/** @type {any} */ ({
    get: (/** @type {string} */ name) => (name === "execHosts" ? execHosts : undefined),
    tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
    workingDirectory: {
      ensure: async () => { throw new Error("placeholder missing"); },
      host: () => ({ id: "wsl-ubuntu", cwd: "/home/andy/proj" }),
    },
    doctor: async (/** @type {string} */ distro) => {
      calls.push(distro);
      return READY;
    },
  }));
  const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ verdict: string }> }} */ (registered[0]);
  await assert.rejects(
    () => tool.execute({}, { agent: { id: "a1", session: { header: { cwd: "C:\\Users\\you\\proj" } } } }),
    /could not resolve the session's distro/u,
  );
  assert.deepEqual(calls, [], "workingDirectory.host alone no longer selects an execution host");

  /** @type {unknown[]} */
  const registered2 = [];
  /** @type {string[]} */
  const calls2 = [];
  await apply(/** @type {any} */ ({
    tools: { register: (/** @type {unknown} */ tool) => registered2.push(tool) },
    workingDirectory: {
      ensure: async () => { throw new Error("ensure failed"); },
    },
    doctor: async (/** @type {string} */ distro) => {
      calls2.push(distro);
      return READY;
    },
  }));
  const tool2 = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ verdict: string }> }} */ (registered2[0]);
  await tool2.execute({}, { agent: { id: "a2", session: { header: { cwd: DISTRO_UNC } } } });
  assert.deepEqual(calls2, ["ubuntu"], "session.header.cwd rescues a failing workingDirectory.ensure");

  await assert.rejects(
    () => tool2.execute({}, { agent: { id: "a3", session: { header: { cwd: "C:\\Users\\you\\proj" } } } }),
    /could not resolve the session's distro/u,
    "non-WSL session without explicit distro still refuses",
  );
});

await check("parseDistroHomeFromReport and execHostOuterWorkspaceWarning flag confined Layer B workspaces outside $HOME (#189)", async () => {
  const reportWithHome = {
    ...READY,
    checks: [
      ...READY.checks,
      { id: "distro.identity", status: "ok", distro: "ubuntu", detail: "/bin/bash, /home/andy" },
      { id: "distro.identity", status: "ok", distro: "debian", detail: "/bin/sh, /root" },
    ],
  };
  assert.equal(parseDistroHomeFromReport(reportWithHome, "Ubuntu"), "/home/andy");
  assert.equal(parseDistroHomeFromReport(reportWithHome, "debian"), "/root");
  assert.equal(parseDistroHomeFromReport({ checks: [{ id: "distro.identity", status: "fail", distro: "ubuntu", detail: "shell=/bin/bash, home=(none)" }] }, "ubuntu"), undefined);
  assert.equal(parseDistroHomeFromReport(READY, "ubuntu"), undefined);

  const registry = { list: () => [{ handle: "wsl-ubuntu", displayName: "Ubuntu" }] };
  const unmark = markConfinedWslEnvironment(registry, "wsl-ubuntu");
  /**
   * Build a minimal ctx for the outer-workspace check.
   * @param {string} cwd - execution-host cwd.
   * @param {Record<string, unknown> | undefined} envPolicy - snapshot.
   */
  const makeCtx = (cwd, envPolicy) => ({
    get: (/** @type {string} */ name) => {
      if (name === "execHosts") return registry;
      if (name === "execHostPolicy") return { currentHost: () => ({ kind: "exec-host", id: "wsl-ubuntu", cwd }) };
      if (name === "wslEnvironmentPolicy") return envPolicy;
      return undefined;
    },
  });
  const agent = { session: {} };
  try {
    assert.deepEqual(
      execHostOuterWorkspaceWarning(makeCtx("/opt/repo", { writableRoots: [] }), agent, reportWithHome, "ubuntu"),
      { host: "wsl-ubuntu", cwd: "/opt/repo", home: "/home/andy" },
    );
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/home/andy/proj", {}), agent, reportWithHome, "ubuntu"), undefined);
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/tmp/scratch", {}), agent, reportWithHome, "ubuntu"), undefined);
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/opt/repo", { writableRoots: ["/opt"] }), agent, reportWithHome, "ubuntu"), undefined);
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/opt/repo", { writableRootsByDistro: { Ubuntu: ["/opt/repo"] } }), agent, reportWithHome, "ubuntu"), undefined);
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/home/andy/work", { writableRoots: ["~/work"] }), agent, reportWithHome, "ubuntu"), undefined);
    assert.deepEqual(
      execHostOuterWorkspaceWarning(makeCtx("/opt/repo", { writableRoots: ["/opt"], writableRootsByDistro: { ubuntu: [] } }), agent, reportWithHome, "ubuntu"),
      { host: "wsl-ubuntu", cwd: "/opt/repo", home: "/home/andy" },
      "empty per-distro override shadows global writableRoots",
    );
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/opt/repo", {}), agent, READY, "ubuntu"), undefined);

    /** @type {unknown[]} */
    const registered = [];
    await apply(/** @type {any} */ ({
      ...makeCtx("/opt/repo", { writableRoots: [] }),
      tools: { register: (/** @type {unknown} */ tool) => registered.push(tool) },
      workingDirectory: { ensure: async () => DISTRO_UNC },
      doctor: async () => reportWithHome,
    }));
    const tool = /** @type {{ execute: (args: { distro?: string }, exec: { agent?: unknown }) => Promise<{ report: string }> }} */ (registered[0]);
    const out = await tool.execute({ distro: "ubuntu" }, { agent });
    assert.match(out.report, /\[WARN\] environment\.outer-workspace/u);
    assert.match(out.report, /\/opt\/repo/u);
    assert.match(out.report, /writableRoots/u);
    assert.match(out.report, /danger-full-access/u);

    unmark();
    assert.equal(execHostOuterWorkspaceWarning(makeCtx("/opt/repo", { writableRoots: [] }), agent, reportWithHome, "ubuntu"), undefined);
  } finally {
    unmark();
  }

  // boundRootsForDistro and remoteWorkspaceStore suppress false warnings for auto-bound workspaces (#189).
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const store = mkdtempSync(join(tmpdir(), "dsh-doc-outer-ws-"));
  const unmark2 = markConfinedWslEnvironment(registry, "wsl-ubuntu");
  try {
    mkdirSync(join(store, "0123456789abcdef", "repo"), { recursive: true });
    writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({ host: "wsl-ubuntu", cwd: "/opt/repo", directory: "repo" }));
    assert.equal(
      execHostOuterWorkspaceWarning(
        makeCtx("/opt/repo", { boundRootsForDistro: () => ["/home/andy", "/opt/repo"] }),
        agent,
        reportWithHome,
        "ubuntu",
      ),
      undefined,
      "live daemon reporting /opt/repo in boundRoots suppresses the warning",
    );
    assert.deepEqual(
      execHostOuterWorkspaceWarning(
        makeCtx("/opt/other", { boundRootsForDistro: () => ["/home/andy", "/opt/repo"] }),
        agent,
        reportWithHome,
        "ubuntu",
      ),
      { host: "wsl-ubuntu", cwd: "/opt/other", home: "/home/andy" },
      "unbound /opt/other still warns even when /opt/repo is bound",
    );
    assert.equal(
      execHostOuterWorkspaceWarning(
        makeCtx("/opt/repo", { boundRootsForDistro: () => undefined, remoteWorkspaceStore: store }),
        agent,
        reportWithHome,
        "ubuntu",
      ),
      undefined,
      "registered placeholder suppresses warning before daemon opens",
    );
    assert.deepEqual(
      execHostOuterWorkspaceWarning(
        makeCtx("/opt/unregistered", { boundRootsForDistro: () => undefined, remoteWorkspaceStore: store }),
        agent,
        reportWithHome,
        "ubuntu",
      ),
      { host: "wsl-ubuntu", cwd: "/opt/unregistered", home: "/home/andy" },
    );
  } finally {
    unmark2();
    rmSync(store, { recursive: true, force: true });
  }
});

summary("wsl-doctor-tool");
