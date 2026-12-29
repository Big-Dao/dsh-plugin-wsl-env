/**
 * Assertion checks for the message catalogs and the harness-locale wiring:
 * the `locale.preference` resolver, the en/zh template parity, the rendered
 * remedies' verbatim commands, and the optional `settings` injection. No
 * harness is needed; the inject scope is a fake that answers synchronously.
 *
 *   node test/messages.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import {
  configureMessagesLocale,
  hostFallbackLocale,
  installMessagesLocale,
  messagesLocale,
  resolveMessagesLocale,
  resetMessagesLocaleForTests,
  t,
} from "../lib/messages.js";
import { sessionScopeProblem } from "../lib/session-scope.js";
import { missingBwrapRemedy } from "../lib/sandbox-core.js";

const { check, runChecks } = createCheckHarness();
/** Let a queued locale microtask run before asserting its effect. */
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

check("the preference resolver maps zh tags to zh and every other id to en", () => {
  assert.equal(resolveMessagesLocale("zh"), "zh");
  assert.equal(resolveMessagesLocale("zh-CN"), "zh");
  assert.equal(resolveMessagesLocale("ZH-hans"), "zh", "the tag is matched case-insensitively");
  assert.equal(resolveMessagesLocale("en"), "en");
  assert.equal(resolveMessagesLocale("ja"), "en", "a language the plugin does not ship renders en");
  assert.equal(resolveMessagesLocale("fr"), "en");
  assert.equal(resolveMessagesLocale(""), "en");
  assert.equal(resolveMessagesLocale(undefined), "en", "an unset preference renders en");
  assert.equal(resolveMessagesLocale(42), "en", "a non-string preference renders en");
});

check("UI surface text follows the configured locale", () => {
  configureMessagesLocale("zh");
  try {
    assert.equal(t("statusUnknownDistro", { distro: "gone" }), "未知发行版：gone");
    assert.equal(t("openInAppJsonContentType", {}), "content-type 必须是 application/json");
    assert.equal(t("pickerWorkspace", {}), "工作区");
    assert.equal(t("doctorInputHint", {}), "[quick|full|<section>] [--distro <名称>]");
    assert.match(t("doctorUsage", { sections: "conf | net" }), /^用法：\/wsl-doctor/);
  } finally {
    resetMessagesLocaleForTests();
  }
});

check("the english catalog keeps the shipped refusals byte-for-byte", () => {
  resetMessagesLocaleForTests();
  assert.equal(messagesLocale(), "en");
  assert.equal(
    t("sessionScopeNoSystemd", { distro: "ubuntu" }),
    `sessionSandbox needs systemd as PID 1 in "ubuntu": set [boot] systemd=true in /etc/wsl.conf, run "wsl --shutdown", and reopen the session.`,
  );
  assert.equal(
    t("sessionScopeNoUserManager", { distro: "ubuntu" }),
    `sessionSandbox needs a reachable systemd user manager in "ubuntu": log in to the distro once, or enable lingering (see the next refusal).`,
  );
  assert.equal(
    t("sessionScopeNoSystemdRun", { distro: "ubuntu" }),
    `sessionSandbox needs "systemd-run" in "ubuntu"; the distro's systemd package is incomplete or missing.`,
  );
  assert.equal(
    t("sessionScopeNoLinger", { distro: "ubuntu" }),
    `sessionSandbox needs the user manager to outlive a login session: run "loginctl enable-linger $USER" in "ubuntu" and retry.`,
  );
  assert.equal(
    t("sessionScopeUnknownAnswer", { distro: "ubuntu", answer: "(nothing)", errorSuffix: ": wsl.exe failed: boom" }),
    `the sessionSandbox preflight in "ubuntu" answered (nothing): wsl.exe failed: boom; see docs/adr/0001-session-scoped-sandbox.md.`,
  );
  assert.equal(
    t("bwrapMissingGeneric", { distro: "ubuntu" }),
    `bwrap is not usable inside distro "ubuntu". Install it with ` +
    `"scripts/bootstrap.sh ubuntu --install" (from the package), or install the ` +
    `"bubblewrap" package with the distro's package manager.`,
  );
  assert.equal(
    t("bwrapMissingFamily", { distro: "arch", direct: "pacman -S --noconfirm bubblewrap" }),
    `bwrap is not usable inside distro "arch". Install it with ` +
    `"scripts/bootstrap.sh arch --install" (from the package), or directly: ` +
    `wsl.exe -d arch -u root -- pacman -S --noconfirm bubblewrap`,
  );
  assert.equal(
    t("bwrapBroken", { distro: "ubuntu", output: "bwrap: Can't find create_new_symref" }),
    `bwrap is installed inside distro "ubuntu" but failed the usability probe: bwrap: Can't find create_new_symref. ` +
    `This is usually the kernel (unprivileged user namespaces disabled) or an unusable bwrap build rather than a missing package, so reinstalling will not help. ` +
    `Check \`wsl.exe -d ubuntu --exec bwrap --version\` inside the distro, or set \`sandbox: false\` on the wsl-shell and wsl-fs rows to run unconfined.`,
  );
  assert.equal(
    t("bwrapRuntimeFailure", { distro: "ubuntu" }),
    `bwrap failed at run time inside distro "ubuntu". Check \`bwrap --version\` there, ` +
    `or reinstall it: "scripts/bootstrap.sh ubuntu --install".`,
  );
  assert.equal(t("bwrapProbeFailedSuffix", { output: "boom" }), ` The probe failed with: boom`);
  assert.equal(
    t("distroUnavailable", { code: "WSL_E_DISTRO_NOT_FOUND", distro: "gone" }),
    `wsl.exe reported WSL_E_DISTRO_NOT_FOUND for distro "gone": it is not installed, or not running. ` +
    `Start it with \`wsl.exe -d gone\`, check \`wsl.exe -l -v\`, or point \`distro\` at another one. ` +
    `This is not a sandbox denial, so running with wider permissions will not help.`,
  );
  assert.equal(
    t("workdirMissing", { missing: "/gone" }),
    `wsl.exe could not enter the working directory "/gone" inside the distro, so the command ran from "/" instead. ` +
    `Create it, or point \`cwd\` (or the request's \`workdir\`) at a directory that exists.`,
  );
  assert.equal(
    t("workdirAnotherDistro", { workdir: "//wsl$/debian/home/x", distro: "ubuntu" }),
    `"//wsl$/debian/home/x" names a workspace in another WSL distro, and this profile pins its commands to "ubuntu" — ` +
    `running them here would act on a different machine's tree. Open a session in that distro, ` +
    `or point cwd/workdir at this distro.`,
  );
});

check("the zh catalog keeps every command and config key verbatim", () => {
  configureMessagesLocale("zh");
  try {
    const linger = t("sessionScopeNoLinger", { distro: "ubuntu" });
    assert.match(linger, /loginctl enable-linger \$USER/, "the remedy command survives translation");
    assert.match(linger, /ubuntu/, "the distro name is interpolated");
    assert.doesNotMatch(linger, /outlive a login session/, "the sentence is not the english one");
    assert.match(t("sessionScopeNoSystemd", { distro: "ubuntu" }), /\[boot\] systemd=true/);
    assert.match(t("sessionScopeNoSystemd", { distro: "ubuntu" }), /wsl --shutdown/);
    assert.match(
      t("bwrapMissingFamily", { distro: "arch", direct: "pacman -S --noconfirm bubblewrap" }),
      /wsl\.exe -d arch -u root -- pacman -S --noconfirm bubblewrap/,
    );
    assert.match(t("bwrapBroken", { distro: "ubuntu", output: "bwrap: boom" }), /sandbox: false/);
    assert.match(t("bwrapRuntimeFailure", { distro: "ubuntu" }), /scripts\/bootstrap\.sh ubuntu --install/);
    assert.match(t("distroUnavailable", { code: "WSL_E_DISTRO_NOT_FOUND", distro: "gone" }), /wsl\.exe -l -v/);
    assert.match(t("workdirMissing", { missing: "/gone" }), /cwd/);
    assert.match(t("workdirAnotherDistro", { workdir: "//wsl$/debian/h", distro: "ubuntu" }), /cwd\/workdir/);
  } finally {
    resetMessagesLocaleForTests();
  }
});

check("the public builders render in the configured language", () => {
  assert.match(
    sessionScopeProblem({ output: { stdout: "no-linger" }, distro: "ubuntu" }) ?? "",
    /loginctl enable-linger/,
    "the default language is english",
  );
  configureMessagesLocale("zh");
  try {
    assert.doesNotMatch(
      sessionScopeProblem({ output: { stdout: "no-linger" }, distro: "ubuntu" }) ?? "",
      /outlive a login session/,
    );
    assert.match(missingBwrapRemedy("arch", "pacman"), /不可用/);
  } finally {
    resetMessagesLocaleForTests();
  }
});

check("the wiring reads locale.preference through an optional settings service", async () => {
  resetMessagesLocaleForTests();
  /** @type {Array<[string, (ns?: string) => void]>} */
  const listeners = [];
  const describe = () => [{ ns: "locale", value: { preference: "zh-CN" } }];
  const scope = {
    settings: { describe },
    on: (/** @type {string} */ event, /** @type {() => void} */ listener) => {
      listeners.push([event, listener]);
      return () => true;
    },
  };
  const ctx = {
    inject: (/** @type {string[]} */ names, /** @type {(scope: unknown) => void} */ cb) => {
      assert.deepEqual(names, ["settings"]);
      cb(scope);
    },
  };
  installMessagesLocale(/** @type {never} */ (ctx));
  assert.equal(messagesLocale(), "zh", "the initial read maps the stored preference");
  assert.equal(listeners.length, 1, "one event listener refreshes the language");
  assert.equal(listeners[0]?.[0], "settings/document-updated");
  listeners[0]?.[1]("locale");
  await flushMicrotasks();
  assert.equal(messagesLocale(), "zh", "a re-read of the same preference keeps the language");
  scope.settings.describe = () => [{ ns: "locale", value: { preference: "fr" } }];
  listeners[0]?.[1]("locale");
  await flushMicrotasks();
  assert.equal(messagesLocale(), "en", "a switch to an unshipped language falls back to en");
  scope.settings.describe = () => [{ ns: "other", value: { preference: "zh" } }];
  listeners[0]?.[1]("locale");
  await flushMicrotasks();
  assert.equal(messagesLocale(), "en", "a section that is not the locale entry is ignored");
  resetMessagesLocaleForTests();
});

check("locale updates are namespace-filtered and coalesced across rows", async () => {
  resetMessagesLocaleForTests();
  try {
    let describes = 0;
    let active = false;
    let preference = "en";
    /** @type {Set<(ns?: string) => void>} */
    const listeners = new Set();
    const scope = {
      settings: {
        describe: () => {
          describes += 1;
          if (active) throw new Error("describe must not run re-entrantly");
          active = true;
          try {
            // The host emits one event per changed entry from inside describe,
            // before it returns the new projected value.
            for (const listener of listeners) listener("locale");
            for (const listener of listeners) listener("ui-settings");
            return [{ ns: "locale", value: { preference } }];
          } finally {
            active = false;
          }
        },
      },
      on: (/** @type {string} */ event, /** @type {(ns?: string) => void} */ listener) => {
        assert.equal(event, "settings/document-updated");
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const ctx = {
      inject: (/** @type {string[]} */ _names, /** @type {(scope: unknown) => void} */ cb) => cb(scope),
    };
    for (let row = 0; row < 3; row += 1) installMessagesLocale(/** @type {never} */ (ctx));
    assert.equal(describes, 1, "only the first row's initial read calls describe");

    for (const listener of listeners) listener("ui-settings");
    for (const listener of listeners) listener("settings");
    await flushMicrotasks();
    assert.equal(describes, 1, "events for other namespaces do not call describe");

    preference = "zh";
    for (const listener of [...listeners]) listener("locale");
    assert.equal(describes, 1, "the refresh is deferred until the emitting stack returns");
    await flushMicrotasks();
    assert.equal(describes, 2, "all rows and events coalesce into one describe");
    assert.equal(messagesLocale(), "zh", "the coalesced read applies the new preference");
    assert.equal(describes, 2, "a describe that emits during the refresh does not schedule another read");
  } finally {
    resetMessagesLocaleForTests();
  }
});

check("a profile without the settings service falls back to the OS language", () => {
  resetMessagesLocaleForTests();
  installMessagesLocale(/** @type {never} */ ({
    inject: (/** @type {string[]} */ _names, /** @type {(scope: unknown) => void} */ cb) => cb({}),
  }));
  assert.equal(messagesLocale(), hostFallbackLocale(), "no settings row: the OS ICU locale is the language");
  installMessagesLocale(/** @type {never} */ ({}));
  assert.equal(messagesLocale(), hostFallbackLocale(), "a context without inject still gets the fallback");
  resetMessagesLocaleForTests();
});

check("an active locale entry without a preference follows the OS language", async () => {
  resetMessagesLocaleForTests();
  const original = Intl.DateTimeFormat;
  try {
    // Pin the process ICU locale to zh-CN so the assertion is red on the old
    // code even on an en-US CI runner, where the fallback itself is English.
    Object.defineProperty(Intl, "DateTimeFormat", {
      configurable: true,
      writable: true,
      value: () => ({ resolvedOptions: () => ({ locale: "zh-CN" }) }),
    });
    /** @type {{ ns: string, value?: unknown }} */
    let row = { ns: "locale", value: {} };
    /** @type {Array<(ns?: string) => void>} */
    const listeners = [];
    const scope = {
      settings: { describe: () => [row] },
      on: (/** @type {string} */ _event, /** @type {(ns?: string) => void} */ listener) => {
        listeners.push(listener);
        return () => true;
      },
    };
    installMessagesLocale(/** @type {never} */ ({
      inject: (/** @type {string[]} */ _names, /** @type {(scope: unknown) => void} */ cb) => cb(scope),
    }));
    assert.equal(
      messagesLocale(),
      "zh",
      "a described locale entry with no preference must follow the OS ICU fallback, not force English",
    );
    row = { ns: "locale", value: { preference: "en" } };
    for (const listener of listeners) listener("locale");
    await flushMicrotasks();
    assert.equal(messagesLocale(), "en", "an explicit English preference wins over the zh-CN OS fallback");
    row = { ns: "locale", value: {} };
    for (const listener of listeners) listener("locale");
    await flushMicrotasks();
    assert.equal(messagesLocale(), "zh", "clearing the preference returns to the zh-CN OS fallback");
    row = { ns: "locale", value: { preference: "   " } };
    for (const listener of listeners) listener("locale");
    await flushMicrotasks();
    assert.equal(
      messagesLocale(),
      "zh",
      "a blank preference is treated as unset and follows the zh-CN OS fallback",
    );
  } finally {
    Object.defineProperty(Intl, "DateTimeFormat", {
      configurable: true,
      writable: true,
      value: original,
    });
    resetMessagesLocaleForTests();
  }
});

check("the OS fallback maps tags onto the catalog languages", () => {
  assert.ok(hostFallbackLocale() === "en" || hostFallbackLocale() === "zh", "the fallback is always a shipped language");
});

check("a describe failure keeps the previous language", async () => {
  resetMessagesLocaleForTests();
  configureMessagesLocale(hostFallbackLocale());
  /** @type {Array<(ns?: string) => void>} */
  const listeners = [];
  const scope = {
    settings: {
      describe: () => {
        throw new Error("boom");
      },
    },
    on: (/** @type {string} */ _event, /** @type {() => void} */ listener) => {
      listeners.push(listener);
      return () => true;
    },
  };
  installMessagesLocale(/** @type {never} */ ({
    inject: (/** @type {string[]} */ _names, /** @type {(scope: unknown) => void} */ cb) => cb(scope),
  }));
  listeners[0]?.("locale");
  await flushMicrotasks();
  assert.equal(messagesLocale(), hostFallbackLocale(), "presentation must never gate the row");
  resetMessagesLocaleForTests();
});

check("the host-mode advisories name the real environment in both languages", () => {
  resetMessagesLocaleForTests();
  const cwd = "\\\\wsl.localhost\\Ubuntu\\home\\you\\proj";
  const windowsAccess = t("hostModeWindowsAccess", { cwd, distro: "Ubuntu" });
  assert.match(windowsAccess, /Windows PowerShell/, "the command surface is named");
  assert.match(windowsAccess, /9p/, "the file share is named");
  assert.match(windowsAccess, /Ubuntu/);
  assert.match(windowsAccess, /WSL preset/, "the fix is named");
  assert.match(t("hostModeLocked", { cwd, distro: "Ubuntu" }), /became interactive/);
  assert.match(t("hostModePresetUnavailable", { cwd, distro: "Ubuntu" }), /no WSL preset/);
  configureMessagesLocale("zh");
  try {
    const zh = t("hostModeWindowsAccess", { cwd, distro: "Ubuntu" });
    assert.match(zh, /PowerShell/);
    assert.match(zh, /9p/);
    assert.match(zh, /Linux 工具链/);
    assert.match(zh, /Ubuntu/);
    assert.match(t("hostModeLocked", { cwd, distro: "Ubuntu" }), /新开的会话/);
    assert.match(t("hostModePresetUnavailable", { cwd, distro: "Ubuntu" }), /wsl-doctor/);
  } finally {
    resetMessagesLocaleForTests();
  }
});

await runChecks("messages");
