/**
 * The doctor's pure parsers and verdict helpers, without a subprocess.
 *
 * `test/doctor.test.mjs` drives the CLI through fake `wsl.exe`/`cmd.exe`
 * scripts — every case there pays for at least one real spawn, which is the
 * right shape for the checks themselves but the wrong one for a function that
 * answers from its arguments. Those cases live here instead: they spawn
 * nothing, so `node --test` can run this file concurrently with the CLI suite
 * and the doctor's integration tests stop being the single file that decides
 * the unit run's wall clock.
 *
 * Nothing here may call `doctor([...])` or touch the CLI's fixtures; a case
 * that needs the CLI belongs in `doctor.test.mjs`.
 *
 *   node test/doctor-pure.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { compareVersions, composeBatch, distroPath, effectiveConfig, gitCredentialsVerdict, gitTrustVerdict, hostDiskVerdict, isLoopbackOrUnspecified, judgeDnsAnswers, localizeCheckText, parseIni, parseWslConfig, parseWslVerbose, parseWslSize, peerSatisfied, setDoctorLocale, usernsBlocker, wslConfigNetworkingMode } from "../scripts/doctor.mjs";
import { rowBlock, rowKey, rowList, rowRootsByDistro } from "../scripts/doctor/parsers.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("distroPath translates Windows drives through the distro's automount root", () => {
  assert.equal(distroPath("C:\\Users\\andy\\a.txt", "/mnt"), "/mnt/c/Users/andy/a.txt");
  assert.equal(distroPath("/home/andy/a.sh", "/mnt"), "/home/andy/a.sh");
  assert.equal(distroPath("\\\\server\\share", "/mnt"), undefined);
  assert.equal(distroPath("D:\\x", "/c"), "/c/d/x");
});

test("hostDiskVerdict warns before the Windows volume fills and fails when it is full", () => {
  const G = 1024 ** 3;
  assert.equal(hostDiskVerdict(50 * G, 500 * G).status, "ok");
  assert.equal(hostDiskVerdict(4 * G, 500 * G).status, "warn");
  assert.equal(hostDiskVerdict(1 * G, 500 * G).status, "fail");
});

test("gitTrustVerdict accepts only a share-wide trust entry", () => {
  assert.equal(gitTrustVerdict(["//wsl.localhost/*"]).status, "ok");
  assert.equal(gitTrustVerdict(["%(prefix)///wsl.localhost/*"]).status, "ok", "recent git prefixes the entry");
  assert.equal(gitTrustVerdict(["//WSL.Localhost/*"]).status, "ok", "the host is case-insensitive");
  const narrow = gitTrustVerdict(["//wsl.localhost/ubuntu/home/andy/proj"]);
  assert.equal(narrow.status, "warn", "one workspace does not cover the share");
  assert.match(narrow.detail, /narrower/u);
  assert.equal(gitTrustVerdict(["C:/other/*"]).status, "warn");
  assert.equal(gitTrustVerdict([]).status, "warn");
});

test("gitCredentialsVerdict flags isolated Windows helpers and denyReads-masked SSH while accepting Linux setups", () => {
  const winConfined = gitCredentialsVerdict({
    helpers: ["/mnt/c/Program Files/Git/mingw64/bin/git-credential-manager.exe"],
    sshState: "none",
    interopVisibility: "masked",
    socketIsolation: "strict",
    maskWindowsDrive: true,
    denyReads: [],
    home: "/home/andy",
  });
  assert.equal(winConfined.status, "warn");
  assert.match(winConfined.detail, /git-credential-manager\.exe/);
  assert.ok(winConfined.remedy);

  const sshHidden = gitCredentialsVerdict({
    helpers: [],
    sshState: "dir",
    interopVisibility: "masked",
    socketIsolation: "strict",
    maskWindowsDrive: true,
    denyReads: ["~/.ssh"],
    home: "/home/andy",
  });
  assert.equal(sshHidden.status, "warn");
  assert.match(sshHidden.detail, /denyReads/);
  assert.match(String(sshHidden.remedy), /SSH_AUTH_SOCK/);

  const linuxHelper = gitCredentialsVerdict({
    helpers: ["!/usr/bin/gh auth git-credential"],
    sshState: "dir+sock",
    interopVisibility: "masked",
    socketIsolation: "strict",
    maskWindowsDrive: true,
    denyReads: [],
    home: "/home/andy",
  });
  assert.equal(linuxHelper.status, "ok");
  assert.match(linuxHelper.detail, /helper=.*ssh=dir\+sock/);

  assert.equal(gitCredentialsVerdict({
    helpers: ["libsecret"],
    sshState: "none",
    interopVisibility: "visible",
    socketIsolation: "off",
    maskWindowsDrive: false,
    denyReads: [],
    home: "/home/andy",
  }).status, "ok");

  assert.equal(gitCredentialsVerdict({
    helpers: [],
    sshState: "dir",
    interopVisibility: "visible",
    socketIsolation: "off",
    maskWindowsDrive: false,
    denyReads: [],
    home: "/home/andy",
  }).status, "ok");

  const empty = gitCredentialsVerdict({
    helpers: [],
    sshState: "none",
    interopVisibility: "visible",
    socketIsolation: "off",
    maskWindowsDrive: false,
    denyReads: [],
    home: "/home/andy",
  });
  assert.equal(empty.status, "info");

  const hostBatch = composeBatch({ host: true, sandbox: false, session: false, conf: false, net: false, agent: false });
  assert.match(hostBatch, /GIT_CRED_B64=/);
  assert.match(hostBatch, /SSH_STATE=/);
});

test("usernsBlocker reads only the knobs that are present", () => {
  assert.match(usernsBlocker({ USERNS_APPARMOR: "1" }).detail, /apparmor/u);
  assert.match(usernsBlocker({ USERNS_CLONE: "0" }).detail, /userns_clone/u);
  assert.match(usernsBlocker({ USERNS: "0" }).detail, /max_user_namespaces/u);
  assert.equal(usernsBlocker({ USERNS: "63000", USERNS_CLONE: "1", USERNS_APPARMOR: "0" }).detail, "", "a healthy kernel names no cause");
  assert.equal(usernsBlocker({}).detail, "", "an unreadable knob is not evidence");
});

test("parseWslConfig names the silent-ignore trap and the range problems", () => {
  assert.deepEqual(parseWslConfig("[wsl2]\nmemory=4GB\nprocessors=8\n"), { problems: [], keyCount: 2 }, "a clean file has no findings");
  assert.equal(parseWslSize("4GB"), 4 * 1024 ** 3);
  assert.equal(parseWslSize("512MB"), 512 * 1024 ** 2);
  assert.equal(parseWslSize("8368805888"), 8368805888);
  assert.equal(parseWslSize("soon"), undefined);
  const bad = parseWslConfig("[wsl2]\nmemory=0\nbadline\nfoo=bar\nmemory=abc\nlocalhostForwarding=false\n[experimental]\nsparseVhd=true\n[mystery]\nx=1\n");
  assert.equal(bad.keyCount, 6);
  assert.ok(bad.problems.some((problem) => /memory=0 — the VM gets no memory/.test(problem)), String(bad.problems));
  assert.ok(bad.problems.some((problem) => /line 3 is not "key = value"/.test(problem)));
  assert.ok(bad.problems.some((problem) => /unknown key "foo"/.test(problem)));
  assert.ok(bad.problems.some((problem) => /memory="abc" is not a size/.test(problem)));
  assert.ok(bad.problems.some((problem) => /localhostForwarding=false/.test(problem)));
  assert.ok(bad.problems.some((problem) => /unknown section \[mystery\]/.test(problem)));
});

test("parseWslConfig knows every key the current WSL documents, and the modes networkingMode takes", () => {
  // The key sets follow learn.microsoft.com/windows/wsl/wsl-config (updated
  // 2026-10-16). A key the validator does not know is reported as ignored by
  // WSL, which sends a user to "fix" a setting that works — dnsProxy=false is
  // the common VPN remedy.
  const current = parseWslConfig("[wsl2]\ndnsProxy=false\nkernelModules=C:\\k.vhd\nmaxCrashDumpCount=5\ngpuSupport=true\nloadKernelModules=ip_vs\nisolateDistroCgroup=true\nvirtiofs=true\n[experimental]\nbestEffortDnsParsing=true\ndnsTunnelingIpAddress=10.255.255.254\ninitialAutoProxyTimeout=2000\nignoredPorts=53\n[general]\ninstanceIdleTimeout=-1\ndistributionInstallPath=D:\\wsl\n");
  assert.deepEqual(current.problems, [], `no false "unknown key" findings: ${current.problems.join("; ")}`);
  assert.equal(current.keyCount, 13);
  const typo = parseWslConfig("[wsl2]\nnetworkingMode=mirroed\n");
  assert.ok(typo.problems.some((problem) => /networkingMode="mirroed" is not one of none, nat, mirrored, consomme — WSL silently uses NAT/u), String(typo.problems));
  assert.deepEqual(parseWslConfig("[wsl2]\nnetworkingMode=Mirrored\n").problems, [], "the value compares without case");
});

test("wslConfigNetworkingMode reads the mode the file asks for, where WSL reads it", () => {
  assert.equal(wslConfigNetworkingMode("[wsl2]\nnetworkingMode=mirrored\nswap=8GB\n"), "mirrored");
  assert.equal(wslConfigNetworkingMode("[wsl2]\nnetworkingMode = NAT\n"), "nat", "case and spacing do not matter");
  assert.equal(wslConfigNetworkingMode("[experimental]\nnetworkingMode=mirrored\n"), "", "a mode under the wrong section is not one WSL reads");
  assert.equal(wslConfigNetworkingMode(""), "");
  assert.equal(wslConfigNetworkingMode("[wsl2]\nnetworkingMode=mirroed\n"), "mirroed", "the value is reported as written; parseWslConfig is what flags it");
});

test("a hosts redirect is judged by the answer's address, for both address families", () => {
  for (const address of ["127.0.0.1", "127.8.8.8", "::1", "::ffff:127.0.0.1", "0.0.0.0", "::"]) {
    assert.equal(isLoopbackOrUnspecified(address), true, `${address} is a local-only answer`);
  }
  for (const address of ["20.27.177.113", "198.18.1.169", "2606:50c0::1", "fe80::1", "169.254.10.1", "10.255.255.254", "192.168.0.105", ""]) {
    assert.equal(isLoopbackOrUnspecified(address), false, `"${address}" is not a local-only answer (a fake-IP or link-local one included)`);
  }
});

test("judgeDnsAnswers reads the three first-run answers out of the batch facts", () => {
  const healthy = judgeDnsAnswers({ DNS: "1.2.3.4 deb.debian.org", DNS_GITHUB: "20.27.177.113 github.com", DNS_NODE: "104.106.104.77 nodejs.org" });
  assert.deepEqual(healthy.redirected, []);
  assert.deepEqual(healthy.unresolved, []);
  assert.deepEqual(healthy.answers.map((answer) => answer.name), ["deb.debian.org", "github.com", "nodejs.org"]);
  const hijacked = judgeDnsAnswers({ DNS: "1.2.3.4 deb.debian.org", DNS_GITHUB: "127.0.0.1 github.com", DNS_NODE: "" });
  assert.deepEqual(hijacked.redirected, [{ name: "github.com", address: "127.0.0.1" }]);
  assert.deepEqual(hijacked.unresolved, ["nodejs.org"]);
  // The extra probes ride only when the probe name answered: a dead resolver
  // pays one timeout, and the missing facts read as unresolved.
  assert.deepEqual(judgeDnsAnswers({}).unresolved, ["deb.debian.org", "github.com", "nodejs.org"]);
  assert.deepEqual(judgeDnsAnswers({}).answers, []);
  // The retired `DNS_NPM` fact is not read: the npm registry is no longer a
  // probe name.
  assert.deepEqual(judgeDnsAnswers({ DNS: "1.2.3.4 deb.debian.org", DNS_GITHUB: "20.27.177.113 github.com", DNS_NPM: "127.0.0.1 registry.npmjs.org" }).redirected, []);
});

test("parseIni reads wsl.conf sections for the cross-checks", () => {
  const conf = parseIni("[boot]\nsystemd=true\n\n[interop]\nEnabled=false\n# comment\nappendWindowsPath=false\n[automount]\nroot=/windir\n");
  assert.equal(conf.boot?.systemd, "true");
  assert.equal(conf.interop?.enabled, "false", "keys lowercase for lookup");
  assert.equal(conf.interop?.appendwindowspath, "false", "keys are fully lowercased");
  assert.equal(conf.automount?.root, "/windir");
  assert.deepEqual(parseIni("no sections here\n"), {}, "a line without = is skipped");
});

test("peerSatisfied understands exact pins, floor ranges and caret ranges", () => {
  assert.equal(peerSatisfied("0.2.1-rc.2", "0.2.1-rc.2"), true);
  assert.equal(peerSatisfied("0.2.2-rc.2", "0.2.1-rc.2"), false);
  assert.equal(peerSatisfied("0.2.1-rc.2", ">=0.2.1-rc.3"), false);
  assert.equal(peerSatisfied("0.2.1-rc.3", ">=0.2.1-rc.3"), true);
  assert.equal(peerSatisfied("0.2.1-rc.10", ">=0.2.1-rc.9"), true, "numeric prerelease identifiers compare numerically, not lexically");
  assert.equal(peerSatisfied("0.2.1", ">=0.2.1-rc.3"), true, "the release sorts above its own prerelease floor");
  assert.equal(peerSatisfied("0.2.2-rc.1", ">=0.2.1-rc.3"), true);
  assert.equal(peerSatisfied("1.0.0", ">=0.2.1-rc.3"), true);
  assert.equal(peerSatisfied("4.0.4", "^4.0.5"), false);
  assert.equal(peerSatisfied("4.0.5", "^4.0.5"), true);
  assert.equal(peerSatisfied("4.9.9", "^4.0.5"), true);
  assert.equal(peerSatisfied("5.0.0", "^4.0.5"), false);
  // The caret ranges this package actually declares stay inside their major line.
  assert.equal(peerSatisfied("4.2.0-alpha.2", "^4.2.0-alpha.2"), true);
  assert.equal(peerSatisfied("5.0.0", "^4.2.0-alpha.2"), false);
  assert.equal(peerSatisfied("4.2.0-alpha.1", "^4.2.0-alpha.2"), false);
  assert.equal(peerSatisfied("0.3.0", "^0.2.1"), false, "a caret on 0.x locks the minor");
  assert.equal(peerSatisfied("4.0.5", ">=4"), true, "a bare major floor parses as 4.0.0");
  assert.equal(peerSatisfied("3.9.9", ">=4"), false);
  // A range shape it cannot read is unchecked, never a pass or a failure.
  assert.equal(peerSatisfied("1.0.0", "~1.0.0"), undefined);
  assert.equal(peerSatisfied("4.0.5", "<4.0.0"), undefined);
  assert.equal(peerSatisfied("4.0.5", "*"), undefined);
  assert.equal(peerSatisfied("1.0.0", ">=not-a-range"), undefined, "an invalid supported shape is unchecked, not a throw");
  assert.equal(compareVersions("0.2.1-rc.10", "0.2.1-rc.9") > 0, true, "numeric prerelease identifiers compare numerically");
  assert.equal(compareVersions("0.2.1", "0.2.1-rc.10") > 0, true, "a release sorts above its prerelease");
  assert.equal(compareVersions("1.2.3", "1.2.3+build"), 0, "build metadata does not affect precedence");
});

test("parseWslVerbose reads the default marker on both sides of the name", () => {
  const modern = parseWslVerbose("  NAME            STATE           VERSION\n* ubuntu         Running         2\n  Debian          Stopped         2\n");
  assert.deepEqual(modern, [{ name: "ubuntu", isDefault: true, version: "2" }, { name: "Debian", isDefault: false, version: "2" }], "WSL 3.x puts the star before the name");
  const legacy = parseWslVerbose("  NAME            STATE           VERSION\n  ubuntu*         Running         2\n");
  assert.deepEqual(legacy, [{ name: "ubuntu", isDefault: true, version: "2" }], "WSL 2.x puts the star after the name");
});

test("parseWslVerbose strips NUL bytes and a leading star glued to the name", () => {
  const table = "  NAME            STATE           VERSION\n* ubuntu         Running         2\n  Debian          Stopped         2\n";
  const utf16 = Buffer.from(table, "utf16le").toString("utf8");
  assert.deepEqual(parseWslVerbose(utf16), [
    { name: "ubuntu", isDefault: true, version: "2" },
    { name: "Debian", isDefault: false, version: "2" },
  ], "UTF-16LE output with NULs still parses");
  assert.deepEqual(parseWslVerbose("*ubuntu   Running   2\n"), [{ name: "ubuntu", isDefault: true, version: "2" }], "a marker without a space is not part of the name");
});

test("rowBlock, rowKey and rowList read YAML and ignore malformed input", () => {
  const text = "- id: first\n  config:\n    name: 'quoted value' # trailing comment\n    list:\n      - '/a'\n      - /b\n    empty:\n- id: second\n  config:\n    name: other\n";
  const block = rowBlock(text, "first");
  assert.ok(block.startsWith("- id: first"), "the row text starts at its sequence entry");
  assert.equal(rowKey(block, "name"), "quoted value");
  assert.deepEqual(rowList(block, "list"), ["/a", "/b"]);
  assert.deepEqual(rowList(block, "empty"), []);
  assert.equal(rowKey(block, "missing"), undefined);
  assert.equal(rowBlock("malformed: [", "first"), "");
  assert.equal(rowKey("- id: first\n  config: [unclosed", "name"), undefined);
  assert.equal(rowList("- id: first\n  config: [unclosed", "list"), undefined);
});

test("rowRootsByDistro reads the YAML flow mapping and treats bad shapes as no override", () => {
  const row = "- id: wsl-shell\n  config:\n    writableRootsByDistro: {\"ubuntu\":[\"~/.npm\",\"~/.cache\"],\"Debian\":[]}\n    writableRoots: ['~/.cargo']\n";
  assert.deepEqual(rowRootsByDistro(row), { ubuntu: ["~/.npm", "~/.cache"], Debian: [] }, "an explicit empty list is kept, not dropped");
  assert.equal(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRoots: ['~/.npm']\n"), undefined, "a row without the key carries no override");
  assert.deepEqual(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRootsByDistro: {ubuntu: ['~/.npm']}\n"), { ubuntu: ["~/.npm"] }, "YAML flow mapping spelling is accepted");
  assert.equal(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRootsByDistro: {ubuntu: ['~/.npm']\n"), undefined, "malformed YAML is no override, not an error");
  assert.equal(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRootsByDistro: [\"~/.npm\"]\n"), undefined, "an array is not a distro map");
  assert.equal(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRootsByDistro: {\"ubuntu\":\"~/.npm\"}\n"), undefined, "a value that is not a list is no override");
  assert.equal(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRootsByDistro: {\"ub/untu\":[\"~/.npm\"]}\n"), undefined, "a key that is not a distro name is no override");
  assert.deepEqual(rowRootsByDistro("- id: wsl-fs\n  config:\n    writableRootsByDistro: {}\n"), {}, "an empty map is a real (empty) override map");
});

test("the check-text catalog is well-formed paired entries", () => {
  const path = join(dirname(fileURLToPath(import.meta.url)), "..", "locale", "doctor", "checks.json");
  const entries = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(Array.isArray(entries) && entries.length > 0, "the catalog is a non-empty array");
  for (const entry of entries) {
    assert.equal(typeof entry.id, "string", "each entry names a check id");
    assert.ok(["title", "detail", "remedy"].includes(entry.field), `field is title/detail/remedy (got ${entry.field})`);
    assert.equal(typeof entry.en, "string", "each entry has an English match pattern");
    assert.equal(typeof entry.zh, "string", "each entry has a Chinese render");
    assert.ok(entry.en.length > 0 && entry.zh.length > 0, "patterns are non-empty");
  }
});

test("localizeCheckText renders Chinese for the active language and keeps English otherwise", () => {
  const scopes = "no leftover session scopes — this distro has no systemd user manager, or every past run cleaned up after itself; nothing to sweep";
  const isolation = "off — confined commands can reach the user manager, system bus, container sockets and the interop transport; detected: /run/user/1000/bus";
  try {
    setDoctorLocale("en");
    assert.equal(localizeCheckText("runtime.scopes", "detail", scopes), scopes, "English returns the text unchanged");
    assert.equal(localizeCheckText("runtime.scopes", "title", "Session scopes"), "Session scopes", "English title unchanged");

    setDoctorLocale("zh");
    assert.equal(localizeCheckText("runtime.scopes", "title", "Session scopes"), "会话 scope", "the title localizes");
    const zhScopes = localizeCheckText("runtime.scopes", "detail", scopes) ?? "";
    assert.notEqual(zhScopes, scopes, "the detail localizes");
    assert.match(zhScopes, /没有残留的会话 scope/u, "the detail renders its Chinese counterpart");
    const zhIsolation = localizeCheckText("sandbox.isolation", "detail", isolation) ?? "";
    assert.match(zhIsolation, /受限命令可触达用户管理器/u, "the isolation warning localizes");
    assert.match(zhIsolation, /\/run\/user\/1000\/bus/u, "the detected socket path is preserved");
    assert.equal(localizeCheckText("sandbox.deny-reads", "title", "Hidden paths"), "隐藏路径");
    const zhDeny = localizeCheckText("sandbox.deny-reads", "detail", "2 mask(s): /home/u/.aws, /home/u/.ssh — synced across wsl-shell, wsl-fs and subprocess-wsl") ?? "";
    assert.match(zhDeny, /已在 wsl-shell、wsl-fs 与 subprocess-wsl 间同步/u);
    assert.match(zhDeny, /\/home\/u\/\.ssh/u);
    assert.match(String(localizeCheckText("distro.disk", "detail", "/91% used (1234 MiB free of 20480 MiB)")), /已用 91%/u, "dynamic values are captured");
    assert.match(String(localizeCheckText("host.distros", "detail", "Ubuntu, docker-desktop (internal skipped in auto: docker-desktop)")), /跳过 Docker Desktop 等内部专用发行版/u);
    assert.match(String(localizeCheckText("sandbox.bwrap", "remedy", 'wsl.exe -d Ubuntu -u root -- sh -c "apt-get update -qq && apt-get install -y bubblewrap", run "pnpm run bootstrap Ubuntu --install", or run "npx dsh-wsl-doctor --fix --install --yes"')), /npx dsh-wsl-doctor --fix --install --yes/u);
    assert.match(String(localizeCheckText("tools.node", "detail", 'not installed in "Ubuntu" — needed only if running the headless DSH daemon inside WSL (expects ^24.22.3 || >=26.13.1)')), /无需安装/u);
    assert.match(String(localizeCheckText("tools.node", "detail", "v24.22.3 (compatible with headless DSH daemon ^24.22.3 || >=26.13.1)")), /兼容无头 DSH 守护进程/u);
    assert.match(String(localizeCheckText("tools.node", "detail", "v20.11.0 is unsupported for the headless DSH daemon (expects ^24.22.3 || >=26.13.1)")), /版本不兼容/u);
    assert.match(String(localizeCheckText("fix.linger", "detail", "enabled for default user (Linger=yes)")), /已为默认用户开启后台驻留/u);
    assert.equal(localizeCheckText("git.credentials", "title", "Git credentials"), "Git 凭据");
    assert.match(String(localizeCheckText("git.credentials", "detail", "Windows credential helper (git-credential-manager.exe) cannot be reached inside confined commands under masked interop / strict sockets")), /受限命令无法访问 Windows 凭据助手/u);
    assert.match(String(localizeCheckText("git.credentials", "detail", "~/.ssh is present but hidden from confined commands by denyReads")), /对受限命令隐藏/u);
    assert.match(String(localizeCheckText("git.credentials", "detail", "helper=store; ssh=dir+sock")), /凭据助手=store；ssh=dir\+sock/u);
    assert.equal(localizeCheckText("runtime.scopes", "detail", "a wording no pattern matches"), "a wording no pattern matches", "an unmatched output stays English");
    assert.match(String(localizeCheckText("distro.dns", "detail", "resolv.conf present (365 bytes) but github.com resolves to 127.0.0.1 — a hosts entry points it at the distro itself; connections to it fail while other names resolve")), /hosts 里有一条把它指向了发行版自己/u, "the redirect warning localizes");
    assert.match(String(localizeCheckText("distro.dns", "remedy", '"getent hosts github.com" names the entry; look for it in C:\\Windows\\System32\\drivers\\etc\\hosts and /etc/hosts, then remove or correct it — see "WSL networking" in docs/CONFIGURATION.md')), /System32\\drivers\\etc\\hosts/u, "the redirect remedy keeps the Windows path verbatim");
    assert.match(String(localizeCheckText("distro.dns", "remedy", 'check the network first; if Windows is online, set "networkingMode=NAT" under [wsl2] in %USERPROFILE%\\.wslconfig and run "wsl.exe --shutdown" — the mode is read when the VM starts, so ending only the distro keeps the broken one; see "WSL networking" in docs/CONFIGURATION.md')), /切回 NAT/u, "the mirrored-mode remedy localizes");
    assert.equal(localizeCheckText("config.migration", "title", "Legacy WSL workspace upgrade"), "旧版 WSL 工作区升级");
    assert.match(String(localizeCheckText("config.migration", "detail", "no legacy WSL workspace upgrade journal yet")), /尚无旧版 WSL 工作区升级记录/u);
    assert.match(String(localizeCheckText("config.migration", "detail", "the workspace migration journal is unreadable")), /工作区迁移日志不可读/u);
    assert.match(String(localizeCheckText("config.migration", "detail", "migrated 2, skipped 1, failed 1, rolled back 3")), /已迁移 2，已跳过 1，已失败 1，已回滚 3/u);
    assert.match(String(localizeCheckText("config.migration", "detail", "migrated 1, skipped 1, failed 1, rolled back 0 — ws-1: one directory only; ws-2: failed")), /已迁移 1，已跳过 1，已失败 1，已回滚 0 —— ws-1: one directory only; ws-2: failed/u);
    assert.match(String(localizeCheckText("config.migration", "detail", "migrated 1, skipped 0, failed 0, rolled back 0, pending 1 — ws-1: interrupted")), /已迁移 1，已跳过 0，已失败 0，已回滚 0，待处理 1 —— ws-1: interrupted/u);
    assert.match(String(localizeCheckText("config.migration", "remedy", "open the WSL Environment panel to retry skipped/failed workspaces, or run dsh-wsl-migrate retry <workspaceId>")), /WSL 环境面板/u);
  } finally {
    setDoctorLocale("en");
  }
});

test("effectiveConfig merges layered YAML lists/maps and ignores a malformed profile layer", () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-doctor-config-"));
  try {
    const good = join(home, "profiles", "a-good");
    mkdirSync(good, { recursive: true });
    writeFileSync(join(good, "cordis.patch.yml"), [
      "- id: preset-wsl",
      "  config:",
      "    plugins:",
      "      - id: group",
      "        config:",
      "          - id: wsl-shell",
      "            config:",
      "              writableRoots: [~/.npm, '~/.cache']",
      "              writableRootsByDistro: {Ubuntu: [~/.npm]}",
      "              denyReads:",
      "                - '~/.ssh'",
      "              socketIsolation: strict",
      "              maskWindowsDrive: true",
      "          - id: wsl-fs",
      "            config:",
      "              writableRoots: [~/.npm, '~/.cache']",
      "              writableRootsByDistro: {Ubuntu: [~/.npm]}",
      "              denyReads: ['~/.ssh']",
      "",
    ].join("\n"));
    const broken = join(home, "profiles", "b-broken");
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, "cordis.patch.yml"), "- id: preset-wsl\n  config: [broken\n");
    const { config, recognized } = effectiveConfig(home, ROOT);
    assert.equal(recognized, true);
    assert.equal(config.source, 'profile "a-good"');
    assert.deepEqual(config.writableRoots, ["~/.npm", "~/.cache"]);
    assert.deepEqual(config.writableRootsFs, ["~/.npm", "~/.cache"]);
    assert.deepEqual(config.writableRootsByDistro, { Ubuntu: ["~/.npm"] });
    assert.deepEqual(config.denyReads, ["~/.ssh"]);
    assert.deepEqual(config.denyReadsFs, ["~/.ssh"]);
    assert.equal(config.socketIsolation, "strict");
    assert.equal(config.maskWindowsDrive, "true");
    assert.equal(config.overrides.length, 1, "the malformed layer contributed nothing and did not abort the merge");
    assert.match(config.overrides[0] ?? "", /^a-good: /u);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("effectiveConfig merges profiles in name order and lets the preset win over fs-routing", () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-doctor-config-order-"));
  try {
    const profiles = join(home, "profiles");
    /**
     * Write one profile layer.
     * @param {string} name - the profile directory name.
     * @param {string} text - its cordis.patch.yml content.
     */
    const write = (name, text) => {
      const dir = join(profiles, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "cordis.patch.yml"), text);
    };
    write("z-last", [
      "- id: preset-wsl",
      "  config:",
      "    plugins:",
      "      - id: wsl-shell",
      "        config:",
      "          distro: z-distro",
      "",
    ].join("\n"));
    write("a-first", [
      "- id: preset-wsl",
      "  config:",
      "    plugins:",
      "      - id: wsl-shell",
      "        config:",
      "          distro: a-distro",
      "          sandbox: false",
      "      - id: wsl-fs",
      "        config:",
      "          sandbox: false",
      "- id: fs-routing",
      "  config:",
      "    sandbox: true",
      "    socketIsolation: strict",
      "",
    ].join("\n"));
    const { config } = effectiveConfig(home, ROOT);
    assert.equal(config.distro, "z-distro", "the later profile in sorted order wins for distro");
    assert.equal(config.sandbox, "false", "the preset row overrides the root fs-routing row");
    assert.equal(config.socketIsolation, "strict", "routing-only keys still apply");
    assert.deepEqual(config.overrides, ["a-first: socketIsolation, distro, sandbox", "z-last: distro"], "the override order follows sorted profile names");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("effectiveConfig accepts a NUL-interleaved (UTF-16LE-ish) profile patch", () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-doctor-config-nul-"));
  try {
    const dir = join(home, "profiles", "nul-layer");
    mkdirSync(dir, { recursive: true });
    const text = "- id: preset-wsl\n  config:\n    plugins:\n      - id: wsl-shell\n        config:\n          distro: nul-distro\n";
    writeFileSync(join(dir, "cordis.patch.yml"), Buffer.from(text, "utf16le"));
    const { config } = effectiveConfig(home, ROOT);
    assert.equal(config.distro, "nul-distro");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
