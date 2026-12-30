/**
 * Assertion checks for the runtime-context working-directory rewrite.
 *
 * What matters: BOTH renderings the model sees are covered — the system prompt
 * (assemble waterfall) and the per-turn runtime-context snapshot
 * (`refreshContext`, which re-resolves the registry providers directly) — via
 * a session-scoped entry under the SAME name (`ScopedLayers.merge` gives the
 * nearest scope the name). The provider re-reads the harness's
 * `workingDirectory` service so a mid-session `cd` still shows; a WSL UNC
 * spelling becomes the POSIX path the session's own commands use; Windows
 * drive paths, other contexts, and already-POSIX text pass through untouched;
 * host workspaces and agents without a context install nothing; a disabled
 * service registers nothing; and an unexpected shape can never fail the
 * waterfall.
 *
 * The prompt adapters are checked too: the one-sentence shell note, the
 * POSIX-only `sandbox:policy` replacement (no UNC/Windows path), and the
 * suppression of the host's `harness:source` value.
 *
 * The checks run against `lib/cwd-prompt.js` with stand-in cordis contexts.
 *
 *   node test/cwd-prompt.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, entryText, policyText, posixPath, rewriteQuotedUnc } from "../lib/cwd-prompt.js";
import { markConfinedWslEnvironment, registerWslHost } from "../lib/environment-watch.js";
import { markWslPtcRuntimeActive } from "../lib/ptc-wsl-bridge.js";

const UNC = "\\\\wsl.localhost\\ubuntu\\home\\you\\proj";
const POSIX = "/home/you/proj";
// The harness writes the cwd through JSON.stringify, so the rendered text
// carries ESCAPED backslashes inside the quotes.
const renderedCwdLine = (/** @type {string} */ path) => `Current working directory: ${JSON.stringify(path)}.`;

/**
 * A stand-in cordis context: captures both listeners `apply` registers and
 * answers the live-agent sweep.
 * @param {Array<unknown>} events - captured [event, listener, options] triples.
 * @param {{ list: () => unknown[] }} [agents] - the sweep's answer.
 * @returns {Record<string, unknown>} the context.
 */
const fakeCtx = (events, agents) => ({
  on: (/** @type {string} */ event, /** @type {unknown} */ listener, /** @type {unknown} */ options) => {
    events.push([event, listener, options]);
    return () => true;
  },
  agents,
  get: (/** @type {string} */ name) => {
    if (name === "agents") return agents;
    throw new Error(`undeclared service: ${name}`);
  },
  logger: { debug: () => {} },
});

/**
 * A stand-in agent whose context records the injected context entry.
 * @param {string} [cwd] - the session header's cwd.
 * @param {unknown} [workingDirectory] - what ctx.get("workingDirectory") answers.
 * @param {boolean} [withSection] - whether the fake scope exposes the system-prompt section seam.
 * @param {unknown} [sandboxPolicy] - what ctx.get("sandboxPolicy") answers.
 * @param {string} [preset] - the durable header's agentPreset, when recorded.
 * @param {unknown} [agentPresets] - what ctx.get("agentPresets") answers.
 * @returns {{ agent: Record<string, unknown>, entry: () => Record<string, unknown> | undefined, entries: () => Array<Record<string, unknown>>, sections: () => Array<Record<string, unknown>>, section: (name: string) => Record<string, unknown> | undefined, policy: () => Record<string, unknown> | undefined, sourceContext: () => Record<string, unknown> | undefined }} the agent and accessors.
 */
const fakeAgent = (cwd = UNC, workingDirectory = { get: () => UNC }, withSection = true, sandboxPolicy = undefined, preset = undefined, agentPresets = undefined) => {
  /** @type {Array<Record<string, unknown>>} */
  const entries = [];
  /** @type {Array<Record<string, unknown>>} */
  const sections = [];
  /** @type {Record<string, number>} */
  const contextOrders = { WORKING_DIRECTORY: 42, SANDBOX_POLICY: 110, HARNESS_SOURCE: 200 };
  /** @type {Record<string, number>} */
  const sectionOrders = { TOOL_BASH: 1000, HARNESS_SOURCE: 10000 };
  const agent = {
    session: { header: { cwd, ...(preset === undefined ? {} : { agentPreset: preset }) } },
    ctx: {
      inject: (/** @type {string[]} */ names, /** @type {(scope: unknown) => void} */ install) => {
        assert.deepEqual(names, ["systemPrompt"]);
        install({
          systemPrompt: {
            context: (/** @type {Record<string, unknown>} */ registered) => {
              entries.push(registered);
            },
            ...withSection ? {
              section: (/** @type {Record<string, unknown>} */ registered) => {
                sections.push(registered);
              },
              getSectionOrder: (/** @type {string} */ family) => sectionOrders[family],
            } : {},
            getContextOrder: (/** @type {string} */ family) => contextOrders[family],
          },
        });
      },
      get: (/** @type {string} */ name) => {
        if (name === "workingDirectory") return workingDirectory;
        if (name === "sandboxPolicy") return sandboxPolicy;
        if (name === "agentPresets" && agentPresets !== undefined) return agentPresets;
        throw new Error(`undeclared service: ${name}`);
      },
    },
  };
  /** @param {string} name - the context name. */
  const byName = (name) => entries.find((entry) => entry.name === name);
  return {
    agent,
    entry: () => byName("working-directory:current"),
    entries: () => entries,
    sections: () => sections,
    /** @param {string} name - the section name. */
    section: (name) => sections.find((candidate) => candidate.name === name),
    policy: () => byName("sandbox:policy"),
    sourceContext: () => byName("harness:source"),
  };
};

/** @type {Array<[string, () => void | Promise<void>]>} */
const checks = [];
/**
 * Register one labeled check.
 * @param {string} name - what the check asserts.
 * @param {() => void | Promise<void>} body - the assertions.
 */
const check = (name, body) => checks.push([name, body]);

check("apply registers the created hook and one waterfall listener", () => {
  /** @type {Array<[string, unknown, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  assert.deepEqual(events.map(([event]) => event), ["agent/created", "system-prompt/assemble"]);
  assert.equal(events.filter(([event]) => event === "system-prompt/assemble").length, 1);
  assert.deepEqual(
    events.find(([event]) => event === "system-prompt/assemble")?.[2],
    { prepend: true },
    "the rewrite is outermost so the harness's own working-directory listener cannot overwrite it",
  );
});

check("a distro agent installs a same-name scoped entry", () => {
  /** @type {Array<[string, unknown, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, entry } = fakeAgent();
  hook({ agent });
  const registered = entry();
  assert.equal(registered?.name, "working-directory:current");
  assert.equal(registered?.required, true, "the shadow entry must survive runtime-context suppression");
  assert.equal(registered?.order, 42, "the order follows the harness's WORKING_DIRECTORY constant");
});

check("a remote placeholder agent renders the marker's remote POSIX cwd and policy root", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-cwd-prompt-remote-"));
  const store = join(root, "store");
  const placeholder = join(store, "0123456789abcdef", "project");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, "0123456789abcdef.json"), JSON.stringify({
    host: "wsl-test", cwd: "/home/u/project", directory: "project",
  }));
  try {
    /** @type {Array<[string, unknown, unknown]>} */
    const events = [];
    apply(/** @type {any} */ (fakeCtx(events)), { remoteWorkspaceStore: store });
    const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
    const { agent, entry, policy } = fakeAgent(placeholder, { get: () => placeholder }, true,
      { resolve: () => ({ mode: "workspace-write", workspaceRoot: placeholder, additionalWritableRoots: [placeholder] }) });
    hook({ agent });
    const text = /** @type {(context: unknown) => string} */ (entry()?.text);
    assert.equal(text({ agent }), renderedCwdLine("/home/u/project"));
    const policyTextOut = /** @type {() => string} */ (policy()?.text)();
    assert.match(policyTextOut, /WSL workspace: "\/home\/u\/project"/u);
    assert.doesNotMatch(policyTextOut, /0123456789abcdef/u);
    // An ordinary Host workspace under the same store setting installs nothing.
    const host = fakeAgent(join(root, "ordinary"));
    hook({ agent: host.agent });
    assert.equal(host.entry(), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

check("a distro agent adds the one-sentence shell note", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, section } = fakeAgent();
  hook({ agent });
  const registered = section("wsl:shell");
  assert.equal(registered?.name, "wsl:shell");
  assert.equal(registered?.order, 1000, "the section follows the harness's TOOL_BASH order");
  assert.equal(registered?.interpolate, false, "the note keeps its literal text");
  const text = /** @type {string} */ (registered?.text);
  assert.match(text, /commands run in the distro's login shell/);
  assert.match(text, /not necessarily bash/);
  assert.match(text, /\.bashrc/);
  assert.match(text, /is not read/);
  assert.match(text, /DSH_WSL_SHELL/);
  assert.doesNotMatch(text, /wsl\.localhost|C:\\/u, "the note carries no Windows or UNC path");
});

check("the policy context replaces the host line with a POSIX-only rendering", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const policy = {
    resolve: () => ({
      mode: "workspace-write",
      workspaceRoot: UNC,
      additionalWritableRoots: ["\\\\wsl.localhost\\ubuntu\\home\\you\\.cache", "C:\\Users\\you\\cache"],
    }),
  };
  const { agent, policy: entry } = fakeAgent(UNC, { get: () => UNC }, true, policy);
  hook({ agent });
  const registered = entry();
  assert.equal(registered?.name, "sandbox:policy");
  assert.equal(registered?.order, 110, "the replacement follows the harness's SANDBOX_POLICY order");
  assert.equal(registered?.required, false, "the host policy is optional; the replacement keeps that");
  const text = /** @type {(context: unknown) => string} */ (registered?.text)({ agent });
  assert.match(text, /Current DSH file policy: workspace-write/);
  assert.match(text, /WSL workspace: "\/home\/you\/proj"/);
  assert.match(text, /Additional WSL writable roots: "\/home\/you\/\.cache"/);
  assert.match(text, /enforcement is "partial"/);
  assert.ok(!text.includes("wsl.localhost"), "no UNC spelling reaches the model");
  assert.ok(!text.includes("C:\\"), "no Windows path reaches the model");
});

check("the harness source context and section are suppressed", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, section, sourceContext } = fakeAgent();
  hook({ agent });
  const source = sourceContext();
  assert.equal(source?.name, "harness:source");
  assert.equal(typeof source?.text, "function");
  assert.equal(/** @type {(context: unknown) => string} */ (source?.text)({ agent }), "", "the host path is removed from the snapshot");
  assert.equal(section("harness:source")?.text, "", "the host checkout guidance is removed from the system prompt");
});

check("policyText covers the modes and never falls back to a Windows spelling", () => {
  const workspaceWrite = policyText({ mode: "workspace-write", workspaceRoot: UNC }, UNC);
  assert.match(workspaceWrite, /Current DSH file policy: workspace-write/);
  assert.match(workspaceWrite, /"\/home\/you\/proj"/);
  assert.match(workspaceWrite, /enforcement is "partial"/);
  assert.doesNotMatch(workspaceWrite, /wsl\.localhost|C:\\/u);

  const readOnly = policyText({ mode: "read-only", workspaceRoot: UNC }, UNC);
  assert.match(readOnly, /mutations are refused/);

  const danger = policyText({ mode: "danger-full-access", workspaceRoot: UNC }, UNC);
  assert.match(danger, /No WSL file fence is applied/);
  assert.doesNotMatch(danger, /wsl\.localhost|C:\\/u);

  const unknown = policyText(undefined, UNC);
  assert.match(unknown, /Current DSH file policy: unknown/);
  assert.match(unknown, /"\/home\/you\/proj"/);
  assert.doesNotMatch(unknown, /wsl\.localhost|C:\\/u);
});

check("a selected execution host's directory wins over the local cwd", () => {
  const agent = /** @type {any} */ ({ session: { header: { cwd: "C:\\Users\\you\\proj" } } });
  const workingDirectory = {
    get: () => "C:\\Users\\you\\proj",
    host: () => ({ cwd: POSIX }),
  };
  assert.equal(entryText(agent, workingDirectory), renderedCwdLine(POSIX));

  const policy = policyText(
    { mode: "workspace-write", workspaceRoot: "C:\\Users\\you\\proj" },
    "C:\\Users\\you\\proj",
    POSIX,
  );
  assert.match(policy, /"\/home\/you\/proj"/u);
  assert.doesNotMatch(policy, /C:\\/u);
});

check("posixPath translates UNC and refuses Windows spellings", () => {
  assert.equal(posixPath(UNC), POSIX);
  assert.equal(posixPath(POSIX), POSIX);
  assert.equal(posixPath("C:\\Users\\you"), undefined);
  assert.equal(posixPath(undefined), undefined);
});

check("the provider reads the live service and rewrites", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, entry } = fakeAgent(UNC, {
    get: (/** @type {unknown} */ session) => {
      assert.equal(/** @type {{header?: {cwd?: string}}} */ (session)?.header?.cwd, UNC, "the provider passes the agent's session");
      return UNC;
    },
  });
  hook({ agent });
  const text = /** @type {(context: unknown) => string} */ (entry()?.text);
  assert.equal(text({ agent }), renderedCwdLine(POSIX));
});

check("a mid-session cd is honored (service value wins over header)", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  let current = "\\\\wsl.localhost\\ubuntu\\opt\\moved";
  const { agent, entry } = fakeAgent(UNC, { get: () => current });
  hook({ agent });
  const text = /** @type {(context: unknown) => string} */ (entry()?.text);
  assert.equal(text({ agent }), renderedCwdLine("/opt/moved"));
  current = "\\\\wsl.localhost\\ubuntu\\srv\\data";
  assert.equal(text({ agent }), renderedCwdLine("/srv/data"));
});

check("the Chat preset omits the working-directory context even after a live preset switch", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  let composed = "chat";
  const { agent, entry } = fakeAgent(
    UNC,
    { get: () => UNC },
    true,
    undefined,
    "standard",
    { composedPreset: (/** @type {unknown} */ ctx) => {
      assert.equal(ctx, agent.ctx, "the live preset comes from the agent's own scope");
      return composed;
    } },
  );
  hook({ agent });
  const text = /** @type {(context: unknown) => string} */ (entry()?.text);
  assert.equal(text({ agent }), "", "Chat suppresses the regular working-directory hint");
  composed = "standard";
  assert.equal(text({ agent }), renderedCwdLine(POSIX), "leaving Chat restores the POSIX spelling");
  composed = "chat";
  assert.equal(text({ agent }), "", "returning to Chat omits it again");

  const offline = fakeAgent(UNC, { get: () => UNC }, true, undefined, "chat");
  hook({ agent: offline.agent });
  assert.equal(
    /** @type {(context: unknown) => string} */ (offline.entry()?.text)({ agent: offline.agent }),
    "",
    "a profile without the preset registry falls back to the durable header",
  );
  const minimal = fakeAgent(UNC, { get: () => UNC }, true, undefined, "minimal");
  hook({ agent: minimal.agent });
  assert.equal(
    /** @type {(context: unknown) => string} */ (minimal.entry()?.text)({ agent: minimal.agent }),
    renderedCwdLine(POSIX),
    "the minimal preset keeps its required working-directory line",
  );
});

check("a broken service degrades to the session header cwd", () => {
  const agent = { session: { header: { cwd: UNC } } };
  assert.equal(
    entryText(agent, { get: () => {
      throw new Error("wedged");
    } }),
    renderedCwdLine(POSIX),
  );
  assert.equal(entryText(agent, undefined), renderedCwdLine(POSIX));
});

check("a host workspace installs nothing", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, entry, section } = fakeAgent("C:\\Users\\you\\proj");
  hook({ agent });
  assert.equal(entry(), undefined, "no shadow entry for a drive-path workspace");
  assert.equal(section("wsl:shell"), undefined, "no shell note for a drive-path workspace");
  assert.equal(section("harness:source"), undefined, "no source suppression for a drive-path workspace");
});

check("an agent without a context installs nothing", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  hook({ agent: { session: { header: { cwd: UNC } } } });
  hook(undefined);
  hook({});
});

check("the sweep installs into already-live agents", () => {
  /** @type {Array<[string, unknown, unknown]>} */
  const events = [];
  const { agent, entry } = fakeAgent();
  apply(/** @type {any} */ (fakeCtx(events, { list: () => [agent] })));
  assert.ok(entry(), "the sweep installed the shadow entry");
});

check("the waterfall listener rewrites the final assembly after inner listeners run", async () => {
  /** @type {Array<[string, unknown, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const listener = /** @type {(assembly: unknown, context: unknown, next: () => Promise<unknown>) => Promise<unknown>} */ (events.find((/** @type {unknown[]} */ pair) => pair[0] === "system-prompt/assemble")?.[1]);
  // The harness's own prepend listener writes the canonical host directory
  // back after its next(); this next() models that final assembly.
  const entry = { name: "working-directory:current", text: renderedCwdLine(UNC), interpolate: false };
  const out = await listener({ contexts: [] }, {}, async () => /** @type {any} */ ({ contexts: [entry] }));
  assert.equal(entry.text, renderedCwdLine(POSIX));
  assert.deepEqual(/** @type {{contexts: unknown[]}} */ (out).contexts, [entry], "the rewrite is in place, not a copy");
});

check("the waterfall listener passes host paths and other contexts through", async () => {
  /** @type {Array<[string, unknown, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const listener = /** @type {(assembly: unknown, context: unknown, next: () => Promise<unknown>) => Promise<unknown>} */ (events.find((/** @type {unknown[]} */ pair) => pair[0] === "system-prompt/assemble")?.[1]);
  const drive = { name: "working-directory:current", text: renderedCwdLine("C:\\Users\\you\\proj") };
  const other = { name: "wsl-preflight", text: `preflight: "${UNC}" is confined` };
  const out = await listener({ contexts: [] }, {}, async () => /** @type {any} */ ({ contexts: [drive, other] }));
  assert.deepEqual(/** @type {{contexts: unknown[]}} */ (out).contexts, [drive, other]);
  assert.equal(drive.text, renderedCwdLine("C:\\Users\\you\\proj"));
  assert.equal(other.text, `preflight: "${UNC}" is confined`);
});

check("the waterfall listener survives hostile shapes", async () => {
  /** @type {Array<[string, unknown, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const listener = /** @type {(assembly: unknown, context: unknown, next: () => Promise<unknown>) => Promise<unknown>} */ (events.find(([event]) => event === "system-prompt/assemble")?.[1]);
  assert.deepEqual(await listener(undefined, {}, async () => undefined), undefined);
  assert.deepEqual(await listener({}, {}, async () => /** @type {any} */ ({})), {});
  const hostile = /** @type {any} */ ({ contexts: [undefined, null, { name: "working-directory:current" }] });
  assert.deepEqual(await listener(hostile, {}, async () => /** @type {any} */ (hostile)).then((a) => /** @type {{contexts: unknown[]}} */ (a).contexts.length), 3);
});

check("rewriteQuotedUnc covers the escaped rendering, legacy spelling, share root, and idempotence", () => {
  assert.equal(rewriteQuotedUnc(renderedCwdLine(UNC)), renderedCwdLine(POSIX));
  assert.equal(rewriteQuotedUnc(JSON.stringify("\\\\wsl$\\Debian-12\\var\\www")), '"/var/www"');
  assert.equal(rewriteQuotedUnc(JSON.stringify("\\\\wsl.localhost\\ubuntu")), '"/"');
  assert.equal(rewriteQuotedUnc(`"${POSIX}"`), `"${POSIX}"`);
  assert.equal(rewriteQuotedUnc(`"C:\\\\Users\\\\you"`), '"C:\\\\Users\\\\you"');
  // The REAL rendering: JSON.stringify escapes every backslash, and the
  // rewrite must still see the share.
  assert.equal(rewriteQuotedUnc(JSON.stringify(UNC)), JSON.stringify(POSIX));
  // A body whose escapes do not parse fails closed to the original text.
  assert.equal(rewriteQuotedUnc('"\\uZZZZ"'), '"\\uZZZZ"');
});

check("a WSL execution-host session gets the local-only tool guidance in its prompt", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, entries } = fakeAgent(UNC, {
    get: () => UNC,
    host: () => ({ id: "wsl-Debian", cwd: POSIX }),
  });
  hook({ agent });
  const note = /** @type {Record<string, any> | undefined} */ (entries().find((entry) => entry.name === "wsl:exec-host-tools"));
  assert.ok(note !== undefined, "the exec-host tool note is registered");
  const text = String(note.text({ agent }));
  assert.match(text, /wsl-Debian/u);
  assert.match(text, /load_workspace_dependencies/u);
  assert.match(text, /local-only tools/iu);
  assert.match(text, /third-party/iu);
  assert.match(text, /any other tool that does not declare execution-host support, third-party or built-in/u);
  assert.match(text, /HOST_UNSUPPORTED/u);
  assert.match(text, /preset-wsl \(Layer A\)/u);

  const plain = fakeAgent(UNC, { get: () => UNC });
  hook({ agent: plain.agent });
  const empty = /** @type {Record<string, any> | undefined} */ (plain.entries().find((entry) => entry.name === "wsl:exec-host-tools"));
  assert.ok(empty !== undefined);
  assert.equal(empty.text({ agent: plain.agent }), "", "ordinary WSL sessions do not get the execution-host warning");
});

check("a WSL execution-host session switches exec-host-tools guidance when ptc-runtime-wsl is active", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  const ctx = fakeCtx(events);
  apply(/** @type {any} */ (ctx));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, entries } = fakeAgent(UNC, {
    get: () => UNC,
    host: () => ({ id: "wsl-Debian", cwd: POSIX }),
  });
  hook({ agent });
  const note = /** @type {Record<string, any> | undefined} */ (entries().find((entry) => entry.name === "wsl:exec-host-tools"));
  assert.ok(note !== undefined);
  const unmark = markWslPtcRuntimeActive(ctx);
  try {
    const activeText = String(note.text({ agent }));
    assert.match(activeText, /run_code executes inside the WSL distro via ptc-runtime-wsl/u);
    assert.doesNotMatch(activeText, /do not call load_workspace_dependencies, run_code/u);
    assert.match(activeText, /load_workspace_dependencies/u);
    assert.match(activeText, /\(Execution host: wsl-Debian\)/u);
  } finally {
    unmark();
  }
  const inactiveText = String(note.text({ agent }));
  assert.match(inactiveText, /do not call load_workspace_dependencies, run_code/u);
});

check("a registered custom handle gets the execution-host note the wsl- prefix alone would withhold", () => {
  const execHosts = { list: () => [{ handle: "my-distro" }] };
  registerWslHost(execHosts, "my-distro", "ubuntu");
  /** @type {Array<[string, unknown]>} */
  const events = [];
  const ctx = {
    .../** @type {Record<string, unknown>} */ (fakeCtx(events)),
    get: (/** @type {string} */ name) => name === "execHosts" ? execHosts : name === "agents" ? undefined : undefined,
  };
  apply(/** @type {any} */ (ctx));
  const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
  const { agent, entries } = fakeAgent(UNC, { get: () => POSIX, host: () => ({ id: "my-distro", cwd: POSIX }) });
  hook({ agent });
  const note = /** @type {Record<string, any> | undefined} */ (entries().find((entry) => entry.name === "wsl:exec-host-tools"));
  assert.ok(note !== undefined);
  assert.match(String(note.text({ agent })), /\(Execution host: my-distro\)/u, "the registry, not the handle spelling, decides");
});

check("a Layer B session tracks dynamic worktree moves in working-directory:current and sandbox:policy", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-cwd-wt-"));
  const store = join(root, "store");
  const id = "0123456789abcdef";
  const placeholder = join(store, id, "repo");
  const wtLocal = join(placeholder, ".agents", "worktrees", "feat-1");
  const wtRemote = "/home/you/repo/.agents/worktrees/feat-1";
  mkdirSync(wtLocal, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/you/repo", directory: "repo" }));
  try {
    /** @type {Array<[string, unknown]>} */
    const events = [];
    apply(/** @type {any} */ (fakeCtx(events)), { remoteWorkspaceStore: store });
    const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);
    let liveLocal = placeholder;
    /** @type {{ id: string; cwd: string } | undefined} */
    let liveHost = { id: "wsl-ubuntu", cwd: "/home/you/repo" };
    const { agent, entry, policy } = fakeAgent(
      placeholder,
      { get: () => liveLocal, host: () => liveHost },
      true,
      { resolve: () => ({ mode: "workspace-write", workspaceRoot: liveLocal, additionalWritableRoots: [] }) },
    );
    hook({ agent });
    const cwdEntry = /** @type {Record<string, any>} */ (entry());
    const policyEntry = /** @type {Record<string, any>} */ (policy());
    assert.equal(cwdEntry.text({ agent }), renderedCwdLine("/home/you/repo"));
    assert.match(String(policyEntry.text({ agent })), /WSL workspace: "\/home\/you\/repo"/u);

    // Move into a worktree via host + local placeholder.
    liveLocal = wtLocal;
    liveHost = { id: "wsl-ubuntu", cwd: wtRemote };
    assert.equal(cwdEntry.text({ agent }), renderedCwdLine(wtRemote));
    assert.match(String(policyEntry.text({ agent })), /WSL workspace: "\/home\/you\/repo\/\.agents\/worktrees\/feat-1"/u);

    // Even when host is absent, mapping liveLocal resolves the worktree path dynamically.
    liveHost = undefined;
    assert.equal(cwdEntry.text({ agent }), renderedCwdLine(wtRemote));
    assert.match(String(policyEntry.text({ agent })), /WSL workspace: "\/home\/you\/repo\/\.agents\/worktrees\/feat-1"/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

check("policyText describes outer daemon bwrap for Layer B danger-full-access sessions", () => {
  const confinedDefault = policyText({ mode: "danger-full-access", workspaceRoot: POSIX }, POSIX, POSIX, {
    confined: true,
    mode: "workspace-write",
  });
  assert.match(confinedDefault, /Current DSH file policy: danger-full-access\./u);
  assert.match(confinedDefault, /outer bwrap \(workspace-write\)/u);
  assert.match(confinedDefault, /\/dev\/kvm/u);
  assert.match(confinedDefault, /NoNewPrivs blocks sudo/u);
  assert.match(confinedDefault, /enforcement is "partial"/u);

  const confinedReadOnly = policyText({ mode: "danger-full-access", workspaceRoot: POSIX }, POSIX, POSIX, {
    confined: true,
    mode: "read-only",
  });
  assert.match(confinedReadOnly, /outer bwrap \(read-only\)/u);

  const confinedKvm = policyText({ mode: "danger-full-access", workspaceRoot: POSIX }, POSIX, POSIX, {
    confined: true,
    mode: "workspace-write",
    allowDevices: ["kvm"],
  });
  assert.match(confinedKvm, /\/dev\/kvm is passed through/u);
  assert.doesNotMatch(confinedKvm, /hiding \/dev\/kvm/u);
  assert.match(confinedKvm, /GPU devices/u);
  assert.match(confinedKvm, /NoNewPrivs blocks sudo/u);
  assert.match(confinedKvm, /enforcement is "partial"/u);

  const unconfined = policyText({ mode: "danger-full-access", workspaceRoot: POSIX }, POSIX, POSIX, { confined: false });
  assert.equal(unconfined, "Current DSH file policy: danger-full-access. No WSL file fence is applied.");

  const plain = policyText({ mode: "danger-full-access", workspaceRoot: POSIX }, POSIX, POSIX, undefined);
  assert.equal(plain, "Current DSH file policy: danger-full-access. No WSL file fence is applied.");
});

check("apply reflects wslEnvironmentPolicy and execHosts confinement only for Layer B sessions", () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-cwd-outer-"));
  const store = join(root, "store");
  const id = "abcdef0123456789";
  const placeholder = join(store, id, "repo");
  mkdirSync(placeholder, { recursive: true });
  writeFileSync(join(store, `${id}.json`), JSON.stringify({ host: "wsl-ubuntu", cwd: "/home/u/repo", directory: "repo" }));
  try {
    /** @type {Record<string, unknown> | undefined} */
    let envPolicy = { sandbox: true, sandboxMode: "workspace-write", confined: true };
    /** @type {object | undefined} */
    let execHosts;
    /** @type {Array<[string, unknown]>} */
    const events = [];
    const ctx = {
      on: (/** @type {string} */ event, /** @type {unknown} */ listener) => {
        events.push([event, listener]);
        return () => true;
      },
      get: (/** @type {string} */ name) => {
        if (name === "wslEnvironmentPolicy") return envPolicy;
        if (name === "execHosts") return execHosts;
        throw new Error(`undeclared service: ${name}`);
      },
      logger: { debug: () => {} },
    };
    apply(/** @type {any} */ (ctx), { remoteWorkspaceStore: store });
    const hook = /** @type {(payload: unknown) => void} */ (events[0]?.[1]);

    const layerB = fakeAgent(
      placeholder,
      { get: () => placeholder, host: () => ({ id: "wsl-ubuntu", cwd: "/home/u/repo" }) },
      true,
      { resolve: () => ({ mode: "danger-full-access", workspaceRoot: placeholder }) },
    );
    hook({ agent: layerB.agent });
    const renderB = /** @type {() => string} */ (layerB.policy()?.text);
    assert.match(renderB(), /outer bwrap \(workspace-write\)/u);

    envPolicy = { sandbox: true, sandboxMode: "workspace-write", confined: true, allowDevices: ["kvm"] };
    assert.match(renderB(), /\/dev\/kvm is passed through/u);
    assert.doesNotMatch(renderB(), /hiding \/dev\/kvm/u);

    envPolicy = { sandbox: true, sandboxMode: "danger-full-access", confined: false };
    assert.equal(renderB(), "Current DSH file policy: danger-full-access. No WSL file fence is applied.");

    // Without wslEnvironmentPolicy, fall back to execHosts confined handle mark.
    envPolicy = undefined;
    execHosts = { list: () => [{ handle: "wsl-ubuntu" }] };
    const unmark = markConfinedWslEnvironment(execHosts, "wsl-ubuntu");
    assert.match(renderB(), /outer bwrap \(workspace-write\)/u);
    unmark();
    assert.equal(renderB(), "Current DSH file policy: danger-full-access. No WSL file fence is applied.");

    // Layer A WSL UNC session stays unaffected even while wslEnvironmentPolicy is confined.
    envPolicy = { sandbox: true, sandboxMode: "workspace-write", confined: true };
    const layerA = fakeAgent(
      UNC,
      { get: () => UNC },
      true,
      { resolve: () => ({ mode: "danger-full-access", workspaceRoot: UNC }) },
    );
    hook({ agent: layerA.agent });
    assert.equal(
      /** @type {() => string} */ (layerA.policy()?.text)(),
      "Current DSH file policy: danger-full-access. No WSL file fence is applied.",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

check("disabled registers nothing", () => {
  /** @type {Array<[string, unknown]>} */
  const events = [];
  apply(/** @type {any} */ (fakeCtx(events)), { enabled: false });
  assert.deepEqual(events, []);
});

check("the patch layer mounts the row", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const { applyEntryPatches, parseEntryYaml } = await import("@deepseek-ai/cordis-plugin-include");
  const here = dirname(fileURLToPath(import.meta.url));
  const patch = /** @type {any} */ (parseEntryYaml(readFileSync(join(here, "..", "cordis.patch.yml"), "utf8")));
  const upstream = [
    { id: "subprocess", name: "@deepseek-ai/dsh-subprocess-local", config: {} },
    { id: "sandbox", name: "@deepseek-ai/dsh-sandbox-local", config: {} },
    { id: "terminal-controller", name: "@deepseek-ai/dsh-api-terminal-controller", config: {} },
    { id: "directory-picker", name: "@deepseek-ai/dsh-host-directory-picker-auto", config: {} },
    { id: "workspace-files", name: "@deepseek-ai/dsh-api-workspace-files", config: { maxEntries: 100 } },
    { id: "workspace-changes", name: "@deepseek-ai/dsh-workspace-changes", config: {} },
    { id: "fs-sandbox", name: "@deepseek-ai/dsh-fs-sandbox", config: { cwd: "" } },
    { id: "file-reference-local", name: "@deepseek-ai/dsh-file-reference-local", config: {} },
  ];
  /** @type {string[]} */
  const warnings = [];
  const composed = applyEntryPatches(structuredClone(upstream), structuredClone(patch), (message) => warnings.push(message)).data;
  const row = composed.find((entry) => entry?.id === "wsl-cwd-prompt");
  assert.equal(row?.name, "dsh-plugin-wsl-env/cwd-prompt", "the row targets the service this package ships");
  assert.equal(row?.disabled, undefined, "the row is mounted, not disabled");
  assert.deepEqual(warnings, [], "the layer applies without loader warnings");
});

let passed = 0;
for (const [name, body] of checks) {
  try {
    await body();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`FAIL - ${name}`);
    console.error(error);
    process.exitCode = 1;
  }
}
console.log(`\n${passed}/${checks.length} cwd-prompt checks pass`);
