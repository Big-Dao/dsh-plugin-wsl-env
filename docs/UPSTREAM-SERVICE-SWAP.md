# Upstream proposal: a same-name service swap that survives live recomposition

Status: observed, filing payload drafted; **not filed yet** — filing against
`deepseek-ai/deepseek-harness` is a maintainer action. The failure was first
seen on the desktop `0.2.2-rc.1` release (app-bundled
`@deepseek-ai/cordis@4.1.0` +
`@deepseek-ai/cordis-plugin-loader@1.1.0`; the npm line still ships
cordis `4.0.5` / loader `1.0.5`), reproduced in isolation against both
version pairs on 2026-11-05, and the mechanism is confirmed down to the
`_unload` diff. The installed desktop `0.2.2-rc.3` still bundles those same
cordis/loader versions, and the failure it reports on a plugin upgrade
(`0.24.0 → 0.26.2`, [#39](https://github.com/Big-Dao/dsh-plugin-wsl-env/issues/39))
carries the identical `service "subprocess" has been registered at
<LocalSubprocessRuntime>` diagnostic; the composed tree it rolled back from was
correct. The exact filing payload (title, body, command; drafted
2026-11-09) is
[proposal-service-swap.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/upstream/proposal-service-swap.md).

The same class is already filed upstream for the update path:
[deepseek-ai/deepseek-harness#12510](https://github.com/deepseek-ai/deepseek-harness/discussions/12510)
(opened 2026-11-07, category Q&A, **open, no accepted answer** as of
2026-11-17) reports the `directoryPicker` collision from `updateBundle` with
HMR. Its thread identifies the remove-then-install window — during
`removeBundle` the bundle's `disabled: true` rows are gone, so the shipped
provider re-activates and collides with the incoming replacement — and records
a three-way result: an HMR update fails and rolls back; the same update with
the `hmr` row disabled succeeds and waits for a restart; a stopped-host
`dsh plugin add` succeeds. #12510 is the discussion to attach this plugin's
`subprocess`/`fs` cases to; the payload below remains unfiled.

## The gap

A plugin row that **replaces** a shipped row providing the same cordis
service (this plugin's `subprocess-wsl` over `subprocess`,
`fs-routing` over `fs-sandbox`, `directory-picker-wsl` over
`directory-picker`) cannot activate through a **live** bundle
enable/disable cycle while any consumer still holds the shipped
service. The enable reports `operation-error` with a diagnostic of the
shape:

```
dsh: warning: 3 entries did not activate
subprocess-wsl (dsh-plugin-wsl-env/subprocess): Error: service "subprocess" has been registered at <LocalSubprocessRuntime>
directory-picker-wsl (dsh-plugin-wsl-env/picker): Error: service "directoryPicker" has been registered at <NativeDirectoryPicker>
fs-routing (dsh-plugin-wsl-env/fs-routing): Error: service "fs" has been registered at <SandboxedFileSystem>
```

The composition itself is correct — the same patch list over an empty
root (a restart, or the install-time path) disables the shipped rows and
activates the replacements cleanly. Only the hot path fails.

## Mechanism

Two independent version changes compose into the failure.

1. **cordis 4.1.0 defers provision disposal behind dependent drain.**
   `Fiber._unload` gained a first step that 4.0.5 did not have:

   ```js
   // 4.1.0 — provisions release only after every dependent has released
   while ([...this.provisions].some((impl) => impl.dependents.size))
     await new Promise((resolve) => this._release = resolve);
   await Promise.all(this._disposables.clear().map(...));   // disposers run HERE
   ```

   4.0.5 ran the disposers first thing. The provide disposer's
   synchronous `delete this.store[...]` — the moment the service
   registration slot frees — therefore moves from "at dispose() call
   time" to "after every dependent fiber has released the service".

2. **loader 1.1.0 awaits the disabled transition.** `Entry.update`'s
   disabled branch changed from `this.fiber?.dispose()` (1.0.5,
   fire-and-forget) to `await this.fiber?.dispose()` (1.1.0), so the
   disable parks on the same dependent drain.

`EntryGroup.update` runs the disable and the insert of one
recomposition in one `Promise.all`, so the challenger fiber starts —
imports, applies, calls `ctx.provide` — while the shipped fiber still
holds the registration. Cordis's guard throws, the challenger's fiber
enters `FAILED`, and `recompose` reports every such entry as an
introduced failure. With live sessions holding the service, the drain
gate is exactly the thing that cannot clear: the old implementation
waits for dependents to release, and the dependents would only release
onto a replacement that cannot register. The enable fails deterministically
on a busy profile and stays failed until a restart.

## Isolated reproduction

One file, driven against both version pairs (`cordis:group` group, one
provider, one challenger for the same service name, one dependent that
releases on a 2 s timer):

| Versions | During the hold | Error |
|---|---|---|
| cordis 4.0.5 + loader 1.0.5 (the 0.2.1 npm line) | challenger `ACTIVE` | none — the shipped slot frees at dispose() call time |
| cordis 4.1.0 + loader 1.1.0 (bundled in 0.2.2-rc.1) | challenger `FAILED`, shipped `UNLOADING` | `service "demo" has been registered at <shipper>` |

After the hold drains, the 4.1.0 challenger stays `FAILED` — the
collision error is terminal for that fiber; recomposition does not
retry it.

## Impact scope

Any bundle whose rows take over a shipped service **by the same service
name** on a profile that hot-reloads (the desktop with HMR enabled).
Rows that provide distinct service names, config-only patches, and
preset-realm mounts are unaffected — the collision needs the same
isolate label on the same realm. This plugin's four root-plane
takeovers (`subprocess`, `fs`, `directoryPicker`, `sandbox`) are the full
affected set here; `wsl-shell-env`,
`auto-preset`, `wsl-preflight`, and `preset-wsl` activate through the
same toggle without complaint.

## What would fix it upstream

The disable-then-insert ordering inside one group update cannot fix
this by itself — under the retain-until-drained semantics the old
registration survives the whole drain, however ordered. Directions
that would:

- **Stage the swap on the provide side**: when a fiber's
  `ctx.provide` collides with an implementation that is currently
  UNLOADING, queue the registration and complete it when the old
  implementation's disposer frees the slot, instead of throwing.
- **Two-phase group updates**: run every disable transition to
  settlement (or at least to provision release) before starting any
  insert transition — the reverse of the `Promise.all` ordering, and
  enough for every takeover where the old service's dependents can
  drain onto nothing (no live sessions) or onto preset-realm
  replacements.
- **A loader-level retry**: an entry whose activation failed with a
  registration collision against a draining fiber is retried once that
  fiber reaches `DISPOSED`. The failed state is otherwise terminal, so
  today's behavior converts a transient overlap into a permanent
  per-entry failure.

## The plugin's posture until then

The plugin no longer exposes the collision: its three takeover rows mount
through `src/service-takeover.ts`, which registers the provider immediately
when the name is free and otherwise stays ACTIVE, watches `internal/service`
for the slot, and registers when the outgoing provision releases. A live
enable or HMR upgrade therefore succeeds; the takeover lands as soon as the
shipped provider drains, or at the next restart when a dependent outlives the
recomposition. `test/hot-swap.test.mjs` pins the four states this relies on
(the rejected immediate registration, the takeover after release, the idle
swap, and the deferral), so a host change that alters the race fails in CI
rather than in a user's upgrade. The in-app doctor's `providers.takeover` row
names whichever provider still serves a name.

The upstream gap remains for every other bundle that performs a same-name
takeover, and for the ordering itself: a host that composed the disable to
completion before starting the replacement would remove the need for the
deferral entirely. [docs/LIMITATIONS.md](LIMITATIONS.md#enabling-the-plugin-on-a-running-profile)
keeps the operator-facing summary.

## Addendum 2027-01-02: the disable half on DSH 0.4.1-alpha.2

Recorded 2027-01-02. The sections above cover the enable and update direction, where incoming replacement rows collide with outgoing shipped rows and our src/service-takeover.ts (mountTakeover) defers our own registration. The disable direction of pluginManager.setBundleEnabled(name, false) behaves differently on DSH 0.4.1-alpha.2 (Cordis 4.3.1-alpha.3, loader 1.3.1-alpha.3): removing our patch layer re-activates the upstream local rows (subprocess, sandbox, fs-sandbox), whose code is upstream's and calls ctx.provide immediately without deferral, while EntryGroup.update processes row insertions and removals in one Promise.all and Cordis's drain gate (Fiber._unload) keeps our old provision registered until all dependents release it.

Measured evidence on 2027-01-02:

1. Hosted Cloud Gate (run 53269067422, a temporary toggle probe step on windows-latest): a probe row mounted via --patch created one standard session to simulate a busy profile, then awaited setBundleEnabled. After 360 s the report held only the session-creation line and the step timed out. With session-held dependents attached to our WSL services, the drain gate prevents release and the disable call does not settle.

2. Isolated Windows node.exe runs without a live session holding our services (same web bundle stack on official 0.4.1-alpha.2 runtime packages, fresh DSH_HOME, real pluginManager): setBundleEnabled(name, false) resolved in ~1.2-1.8 s with application=failed and error.code=operation-error. Verbatim diagnostic from the run:

```text
  dsh: warning: 3 entries did not activate
  subprocess (@deepseek-ai/dsh-subprocess-local): Error: service "subprocess" has been registered at <WslSubprocessRow>
  sandbox (@deepseek-ai/dsh-sandbox-local): Error: service "sandbox" has been registered at <WslSandboxProviderRow>
  fs-sandbox (@deepseek-ai/dsh-fs-sandbox): Error: service "fs" has been registered at <WslRoutingRow>
```

In that same isolated run, after disable failed and left subprocess/fs/sandbox unregistered and dependent rows pending, immediately calling setBundleEnabled(name, true) returned application=applied in ~2.3-3.3 s, restored WslSubprocessRuntime, WslRoutingFileSystem, WslSandboxProvider, WslDirectoryPicker and workspaceChanges, and left only the six intentionally disabled upstream rows inactive.

Consequences for testing and gates:

- mountTakeover protects our incoming replacement rows during enable and HMR update, and that protection now covers all six replacement services (guarded by test/bundle-toggle.test.mjs).
- It cannot protect the disable transition's outgoing side from upstream local rows racing our drain, nor make disable complete while active dependents hold our services. Making disable clean under live load requires upstream coordination (two-phase group updates or upstream provide-side deferral, per the options below).
- Accordingly, PR CI does not gate on a blocking live setBundleEnabled disable leg. The unit/Loader takeover guard runs on every pnpm test, and test/probe/hmr-gate.sh continues to gate the HMR updateBundle path (with refreshed pins).
