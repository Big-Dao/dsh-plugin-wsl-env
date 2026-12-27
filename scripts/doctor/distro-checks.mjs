/**
 * Per-distro diagnostic probe collector (WSL mode, mounts, systemd scopes,
 * bwrap/sandbox, git, runtime tools, and resident agent/sandbox smoke legs).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "../../lib/agent-protocol.js";
import { parseDenyReadsFactLine } from "../../lib/deny-reads-fact.js";
import { denyReadsConflict, denyReadsProbeArgv, parseDenyReadsFacts, validateDenyReadsConfig } from "../../lib/deny-reads.js";
import { parseSocketIsolationFacts, socketMaskPaths } from "../../lib/socket-isolation.js";
import { validateWritableRootsConfig, writableRootsCheckArgv, writableRootsForDistro } from "../../lib/writable-roots.js";
import { ROOT } from "./locale.mjs";
import {
  DAEMON_NODE_RANGE,
  FINDUTILS,
  MANAGED_NODE_VERSION,
  MANAGED_RIPGREP_VERSION,
  composeBatch,
  composeSystemdBatch,
  distroPath,
  gitCredentialsVerdict,
  installRemedy,
  isSupportedDaemonNode,
  isSupportedRipgrepVersion,
  judgeDnsAnswers,
  outputTail,
  parseBatchFacts,
  parseIni,
  usernsBlocker,
} from "./parsers.mjs";
import {
  FLAKE_SETTLE_MS,
  TIMEOUT_MS,
  askDistro,
  getWslExe,
  isFlake,
  probeHandshake,
  run,
  runSandboxSmoke,
  runSmokeLegs,
} from "./transport.mjs";

/** @typedef {import("./parsers.mjs").Check} Check */
/** @typedef {import("./parsers.mjs").EffectiveConfig} EffectiveConfig */
/** @typedef {{ checks: Check[], reachable: boolean, bwrapPath: string, stale: number, cacheEntries: number, cacheBad: number, cacheExecPath: string, family: string, agentScriptDistro: string | undefined, systemdReady: boolean, lingerMissing: boolean }} DistroCheckOutcome */

/**
 * Collect the distro-scoped checks for one target, stamped with the distro name
 * so the report can aggregate per-distro verdicts. An unreachable distro fails
 * its own reachability check and contributes nothing further — one wedged distro
 * must not mask the others.
 * @param {string} target - the distro name.
 * @param {{
 *   probeTimeout: number,
 *   effective: EffectiveConfig,
 *   wslTable: Array<{ name: string, isDefault: boolean, version: string }>,
 *   want: (section: string) => boolean,
 *   quick: boolean,
 *   interopMasked: boolean,
 *   sessionStatus: () => Check["status"],
 *   withScopeNote: (detail: string) => string,
 *   networkingMode: string,
 * }} ctx - run configuration from main().
 * @returns {Promise<DistroCheckOutcome>} the distro's checks and state for fixes.
 */
export async function collectDistroChecks(target, ctx) {
  const { probeTimeout: probeTimeoutOverride, effective, wslTable, want, quick, interopMasked, sessionStatus, withScopeNote, networkingMode = "" } = ctx;
  const WSL = getWslExe();
  const wslExe = WSL;
  /** @type {Check[]} */
  const collected = [];
  /** The shipped shell agent, as this host names it (Windows or POSIX). */
  const agentScript = join(ROOT, "agent", "wsl-agent.sh");
  const check = (/** @type {string} */ id, /** @type {Check["status"]} */ status, /** @type {string} */ title, /** @type {string | undefined} */ detail = undefined, /** @type {string | undefined} */ remedy = undefined) => {
    collected.push({ id, status, title, ...(detail === undefined ? {} : { detail }), ...(remedy === undefined ? {} : { remedy }), distro: target });
  };
  /** One in-distro probe with the flake retry, on this run's probe deadline. */
  const probeTimeout = probeTimeoutOverride > 0 ? probeTimeoutOverride : TIMEOUT_MS;
  const probe = (/** @type {string} */ script) => askDistro(target, script, probeTimeout);
  /** The `unknown` row a transport flake earns instead of a config verdict. */
  const flakeCheck = (/** @type {string} */ id, /** @type {string} */ title, /** @type {{ stderr: string, stdout: string }} */ answer) => check(id, "unknown", title,
    `transport flake — wsl.exe timed out or wedged (${(answer.stderr || answer.stdout || "no output").trim().split(/\r?\n/)[0]?.slice(0, 80) || "no output"}); this read is not trusted as a configuration verdict`,
    `rerun the doctor; if the flake repeats, "wsl.exe -t ${target}" (terminate just this distro) and rerun again`);
  // The per-distro reads go out as two composed batches — the pure reads in
  // one `wsl.exe`, the systemd-class commands in another, each under its own
  // `timeout` — instead of one spawn per fact. The batch is the reach probe:
  // a distro that answers it answers everything it carries.
  const sandboxDisabled = effective.sandbox === "false" && effective.sessionSandbox === "false";
  const include = {
    sandbox: want("sandbox") && !sandboxDisabled,
    session: want("session"),
    conf: want("conf"),
    net: want("net"),
    host: want("host"),
    agent: want("agent"),
  };
  const batchAnswer = await probe(composeBatch(include));
  if (!batchAnswer.ok && batchAnswer.flaked) {
    flakeCheck("distro.reachable", `Distro "${target}"`, batchAnswer);
    return { checks: collected, reachable: false, bwrapPath: "", stale: 0, cacheEntries: 0, cacheBad: 0, cacheExecPath: "", family: "unknown", agentScriptDistro: undefined, systemdReady: false, lingerMissing: false };
  }
  const facts = parseBatchFacts(batchAnswer.stdout);
  if (!batchAnswer.ok || facts.DSHBATCH !== "ok") {
    check("distro.reachable", "fail", `Distro "${target}"`, "wsl.exe could not run a command in it (stopped, wedged, or missing)", `wsl.exe -d ${target} -- true; if that hangs, wsl.exe --shutdown, then retry`);
    return { checks: collected, reachable: false, bwrapPath: "", stale: 0, cacheEntries: 0, cacheBad: 0, cacheExecPath: "", family: "unknown", agentScriptDistro: undefined, systemdReady: false, lingerMissing: false };
  }
  check("distro.reachable", "ok", `Distro "${target}"`, "answers commands");
  // The conf read rides batch A; its derived values gate batch B (the
  // agent-script readability probe needs the automount root).
  const confText = facts.CONF_B64 ?? "";
  const conf = parseIni(confText);
  const noConf = confText.trim().length === 0;
  const automountEnabled = ((noConf ? undefined : conf.automount?.enabled) ?? "").trim().toLowerCase();
  const automountRoot = ((noConf ? undefined : conf.automount?.root) ?? "").trim();
  /** Where the distro mounts Windows drives; the host->distro translation uses it. */
  const mountRoot = automountRoot.length > 0 ? automountRoot : "/mnt";
  /** The shell agent as the distro sees it; undefined when it cannot be reached from there. */
  const agentScriptDistro = automountEnabled === "false" ? undefined : distroPath(agentScript, mountRoot);
  /** Batch B: the systemd-class reads plus the conf-dependent readability probe. Absent keys mean the emitter was out of scope; a flaked batch earns `unknown` rows on every gated row that reads it. */
  let factsB = /** @type {Record<string, string>} */ ({});
  let batchB = /** @type {Awaited<ReturnType<typeof askDistro>> | undefined} */ (undefined);
  if (include.session || (include.agent && agentScriptDistro !== undefined)) {
    batchB = await probe(composeSystemdBatch({ ...include, agent: include.agent && agentScriptDistro !== undefined }, agentScriptDistro ?? ""));
    factsB = parseBatchFacts(batchB.stdout);
  }
  const batchBFlaked = batchB !== undefined && !batchB.ok && batchB.flaked;

  // ---- Windows share reachability (host section) ---------------------------
  // The GUI file service, the workspace picker and open-in-app read the
  // `\\wsl.localhost` share from the WINDOWS side; the agent path does not.
  // A share Windows cannot read is a silent feature loss, so name it. The
  // probe is meaningless from inside a distro (and from another distro's
  // filesystem), so it reports that instead of guessing.
  if (process.platform === "win32") {
    const unc = `\\\\wsl.localhost\\${target}`;
    const readable = existsSync(unc);
    check("distro.unc", readable ? "ok" : "warn", "Windows share",
      readable ? `${unc} is readable from Windows` : `Windows cannot read ${unc} — the GUI file service, workspace picker and open-in-app use this share`,
      readable ? undefined : `wsl.exe --terminate ${target}, then retry; if it persists, check that the 9p/Plan9 service is not blocked by security software`);
  } else {
    check("distro.unc", "info", "Windows share", "not checked — only the Windows entry can test the \\\\wsl.localhost share (this doctor runs inside a distro)");
  }

  // ---- distro identity -----------------------------------------------------
  // The login shell and the home directory are one fact (the passwd entry)
  // and one probe: both are consumed by the executor's shell resolution and
  // the agent cache, and a broken entry fails both at once. The family probe
  // stays (the install remedy needs it) but no longer has a row of its own.
  let family = (facts.FAMILY ?? "unknown").trim();
  if (family.length === 0) family = "unknown";
  const shell = (facts.SH ?? "").trim();
  const home = (facts.HM ?? "").trim();
  const shellOk = shell.startsWith("/");
  const homeOk = home.startsWith("/");
  if (shellOk && homeOk) check("distro.identity", "ok", "Login shell and home", `${shell}, ${home}`);
  else check("distro.identity", "fail", "Login shell and home", `shell=${shell.length === 0 ? "(none)" : shell}, home=${home.length === 0 ? "(none)" : home}`, `check the user's /etc/passwd entry in "${target}": getent passwd "$(id -u)"`);

  // ---- WSL mode ------------------------------------------------------------
  // WSL1 is a declared non-goal, but until now it failed unexplained: the
  // session prerequisites named remedies, never the root cause. The -l -v
  // table carries the VERSION per distro, so name the cause.
  const wslMode = wslTable.find((entry) => entry.name === target)?.version ?? "";
  if (wslMode === "1") {
    check("distro.wsl-mode", "fail", "WSL mode", `WSL 1 — a declared non-goal: no systemd (no session scope, no Linger) and no unprivileged user namespaces (no bubblewrap)`, `wsl.exe --set-version ${target} 2 (the distro's files stay), then "wsl.exe --shutdown" and reopen the session`);
  } else if (wslMode === "") {
    check("distro.wsl-mode", "info", "WSL mode", `unreadable — the -l -v table named no version for "${target}"`);
  } else {
    check("distro.wsl-mode", "ok", "WSL mode", `WSL ${wslMode}`);
  }

  // ---- disk -----------------------------------------------------------------
  // A full root is the classic WSL "everything mysteriously fails" class:
  // the ext4 VHDX stops growing (or the Windows drive holding it is full)
  // and every write failure surfaces as something unrelated. One df call;
  // the fail line at 97% is where the first cache write starts to break.
  const dfLine = (facts.DF ?? "").trim();
  const dfFields = dfLine.split(/\s+/);
  const dfCapacity = Number((dfFields[4] ?? "").replace(/%$/, ""));
  const dfTotal = dfFields[1] ?? "?";
  const dfAvail = dfFields[3] ?? "?";
  if (!Number.isFinite(dfCapacity)) {
    check("distro.disk", "info", "Disk", "unreadable — df did not answer in the expected shape");
  } else if (dfCapacity >= 97) {
    check("distro.disk", "fail", "Disk", `/${dfCapacity}% used (${dfAvail} MiB free of ${dfTotal} MiB) — writes into the distro will start failing`, `free space inside "${target}" or on the Windows drive holding the ext4 VHDX; sparse VHD (the .wslconfig sparseVhd key) lets "wsl.exe --shutdown" shrink it back`);
  } else if (dfCapacity >= 90) {
    check("distro.disk", "warn", "Disk", `/${dfCapacity}% used (${dfAvail} MiB free of ${dfTotal} MiB)`, "plan a cleanup before the 97% line, where writes start to fail");
  } else {
    check("distro.disk", "ok", "Disk", `/${dfCapacity}% used (${dfAvail} MiB free of ${dfTotal} MiB)`);
  }

  // ---- sandbox prerequisites ----------------------------------------------
  // Config-aware like the session rows: with `sandbox: false` on every row
  // AND `sessionSandbox: false`, nothing this plugin runs is confined, so a
  // missing bwrap is not a failure — but it is a security posture worth a
  // loud warning, not a silent `info`. The fence smoke is skipped with it.
  let bwrapUsable = false;
  let bwrapPath = "";
  const install = installRemedy(target, family);
  if (!want("sandbox")) {
    // sandbox section out of scope: bwrapPath stays "" and the fence smoke
    // below is skipped with it.
  } else if (sandboxDisabled) {
    check("sandbox.bwrap", "warn", "bubblewrap (sandbox disabled)",
      "the effective configuration disables confinement (sandbox: false on every row and sessionSandbox: false) — commands and writes run UNCONFINED; bubblewrap is not required",
      'set sandbox: true on wsl-shell, wsl-fs and fs-routing (and sessionSandbox: auto) to enforce the fence, then rerun the doctor');
    check("sandbox.bwrap-usable", "skipped", "bubblewrap usability", "skipped: the sandbox is disabled by configuration");
  } else {
    bwrapPath = (facts.BWRAP ?? "").trim();
    if (bwrapPath.length === 0) {
      check("sandbox.bwrap", "fail", "bubblewrap", "missing; every confined command fails closed without it", `${install}, run "pnpm run bootstrap ${target} --install", or run "npx dsh-wsl-doctor --fix --install --yes"`);
    } else {
      check("sandbox.bwrap", "ok", "bubblewrap", bwrapPath);
      if ((facts.BWTEST ?? "") === "ok") {
        // A profile that runs is the answer; the userns knobs only explain a
        // failure, so a healthy run does not read them into a verdict.
        check("sandbox.bwrap-usable", "ok", "bubblewrap usability", "a read-only profile runs");
        bwrapUsable = true;
      } else {
        const cause = usernsBlocker(facts);
        check("sandbox.bwrap-usable", "fail", "bubblewrap usability",
          `installed but the read-only profile failed${cause.detail === "" ? "" : ` — ${cause.detail}`}`,
          cause.remedy || "reinstalling will not help; see docs/LIMITATIONS.md");
      }
    }
  }

  /** Normalize one Linux path the way the runtime's resolver does.
   * @param {string} root - the raw path.
   * @returns {string} the absolute normalized path. */
  const normalize = (root) => {
    /** @type {string[]} */
    const parts = [];
    for (const part of root.split("/")) {
      if (part.length === 0 || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return `/${parts.join("/")}`;
  };

  /** Resolve one effective row's grants for the distro under check: the row's
   * own `writableRootsByDistro` entry wins (exact name first, case-insensitively
   * after that), the shared `writableRoots` list is the fallback. `overridden`
   * distinguishes an explicit `[]` from "no roots configured at all".
   * @param {string[]} configured - the row's shared list.
   * @param {Record<string, string[]> | undefined} byDistro - the row's per-distro overrides.
   * @returns {{ roots: readonly string[], overridden: boolean }} the resolved roots and whether this distro supplied them. */
  const rootsForDistro = (configured, byDistro) => {
    const roots = writableRootsForDistro({ configured, configuredByDistro: byDistro }, target);
    const lowered = target.toLowerCase();
    const overridden = Object.entries(byDistro ?? {}).some(([name, values]) =>
      Array.isArray(values) && (name === target || name.toLowerCase() === lowered));
    return { roots, overridden };
  };

  // ---- writable roots ------------------------------------------------------
  // `workspace-write` grants the workspace and the temp areas; the toolchain
  // caches under `$HOME` need `writableRoots`. The bwrap rows above prove the
  // fence can run; this row names the extra roots the fence will bind and the
  // physical-path problems the runtime's one-time check refuses. It reads the
  // effective profile rows and runs one in-distro stat: it writes nothing and
  // creates no directory.
  if (!want("sandbox")) {
    // sandbox section out of scope
  } else if (sandboxDisabled) {
    check("sandbox.grants", "skipped", "Writable roots", "skipped: the sandbox is disabled; no extra roots are bound");
  } else {
    const shell = rootsForDistro(effective.writableRoots, effective.writableRootsByDistro);
    const fs = rootsForDistro(effective.writableRootsFs, effective.writableRootsFsByDistro);
    const sandbox = effective.writableRootsSandbox === undefined && effective.writableRootsSandboxByDistro === undefined
      ? undefined
      : rootsForDistro(effective.writableRootsSandbox ?? [], effective.writableRootsSandboxByDistro);
    const shellRoots = shell.roots;
    const fsRoots = fs.roots;
    const sandboxRoots = sandbox?.roots;
    /** Compare the rows' resolved lists; order is a presentation detail.
     * @param {readonly string[]} a - one row's resolved roots.
     * @param {readonly string[]} b - another row's resolved roots.
     * @returns {boolean} whether the two rows grant the same set. */
    const sameRoots = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const mismatch = !sameRoots(shellRoots, fsRoots)
      || (sandboxRoots !== undefined && !sameRoots(shellRoots, sandboxRoots));
    /** @type {string[]} */
    const configured = [...new Set([...shellRoots, ...fsRoots, ...(sandboxRoots ?? [])])];
    if (configured.length === 0) {
      if (shell.overridden || fs.overridden || (sandbox?.overridden ?? false)) {
        // A per-distro `[]` is an explicit posture: this distro gets no extra
        // roots, while the workspace and the temp areas remain writable. That
        // is exactly what the runtime does, so it passes instead of carrying
        // the "toolchain caches are not configured" advice meant for the
        // shared-list case.
        check("sandbox.grants", "ok", "Writable roots", `none for ${target} — workspace, /tmp and /dev/shm stay writable; this distro grants no extra roots`);
      } else {
        // An empty shared list is a real posture, not a pass: the fence still
        // binds the workspace and the temp areas, but the toolchain caches
        // under $HOME stay unwritable. `info` — not `ok` — keeps the advice
        // out of the "nothing to look at" bucket while still never blocking a
        // first command, since most sessions never write a cache.
        check("sandbox.grants", "info", "Writable roots", "none configured — workspace, /tmp and /dev/shm only; toolchain caches under $HOME need writableRoots", "add writableRoots to both wsl-shell and wsl-fs (npm/pnpm/cargo caches), or accept that those writes fail closed inside the fence; see docs/CONFIGURATION.md#toolchain-caches-and-extra-writable-roots");
      }
    } else {
      /** @type {string | undefined} */
      let failure;
      /** @type {string | undefined} */
      let remedy;
      // A physical-path problem with a bound root is not advice: the runtime
      // refuses every confined command *and* every confined write until the
      // entry exists, is readable and is its own physical directory.
      let blocking = false;
      try {
        validateWritableRootsConfig(shellRoots);
        validateWritableRootsConfig(fsRoots);
        if (sandboxRoots !== undefined) validateWritableRootsConfig(sandboxRoots);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        remedy = "fix the writableRoots entry on both rows — an absolute Linux path or ~/...; see docs/CONFIGURATION.md#toolchain-caches-and-extra-writable-roots";
      }
      /** @type {string[]} */
      let roots = [];
      if (failure === undefined) {
        /** @type {string} */
        let home = "";
        if (configured.some((root) => root === "~" || root.startsWith("~/"))) {
          home = (facts.HM ?? "").trim();
          if (home.length === 0 || !home.startsWith("/")) {
            failure = "the distro home did not answer, so ~ in writableRoots cannot be resolved";
            remedy = `run "wsl.exe -d ${target} --exec sh -c 'printf %s \\"$HOME\\"'" and retry`;
          }
        }
        if (failure === undefined) {
          roots = configured.map((root) => normalize(root === "~" ? home : root.startsWith("~/") ? `${home}/${root.slice(2)}` : root));
          const answer = await run(writableRootsCheckArgv(WSL, target, roots), probeTimeout);
          if (!answer.ok) {
            const match = /(\d+)\|(missing|unreadable|symlink)(?: -> (.*))?/u.exec(`${answer.stdout}\n${answer.stderr}`);
            const index = match === null ? -1 : Number(match[1] ?? -1);
            const root = roots[index];
            if (root === undefined) {
              const first = answer.stderr.trim().split(/\r?\n/u)[0] ?? "";
              failure = `the writable-root check did not answer${first.length > 0 ? `: ${first.slice(0, 120)}` : ""}`;
              remedy = "rerun the doctor; if it persists, check that wsl.exe can run a command in the distro";
            } else {
              const reason = match?.[2];
              failure = reason === "missing"
                ? `${root} is missing`
                : reason === "unreadable"
                  ? `${root} is unreadable`
                  : `${root} is a symlink to ${match?.[3] ?? "another path"}`;
              blocking = true;
              remedy = reason === "missing"
                ? `create the directory inside "${target}" (mkdir -p ${root}) or remove it from writableRoots`
                : reason === "unreadable"
                  ? `make ${root} readable and physically inside "${target}", or remove it from writableRoots`
                  : `use the physical path ${match?.[3] ?? ""} in writableRoots; symlinked grants are not supported`;
            }
          }
        }
      }
      const listed = roots.length === configured.length ? roots : configured;
      const detail = mismatch
        ? `wsl-shell: ${shellRoots.length === 0 ? "(none)" : shellRoots.join(", ")}; wsl-fs: ${fsRoots.length === 0 ? "(none)" : fsRoots.join(", ")}${sandboxRoots === undefined ? "" : `; sandbox-wsl: ${sandboxRoots.length === 0 ? "(none)" : sandboxRoots.join(", ")}`}`
        : `${listed.length} root(s): ${listed.join(", ")}`;
      if (failure !== undefined) {
        const detailText = blocking
          ? `${detail} — ${failure}; confined commands and file writes are refused until this is fixed`
          : `${detail} — ${failure}`;
        check("sandbox.grants", blocking ? "fail" : "warn", "Writable roots", detailText, remedy);
      } else if (mismatch) {
        check("sandbox.grants", "warn", "Writable roots", `${detail} — the command and write rows bind different roots`, "put the same writableRoots list on wsl-shell and wsl-fs; see docs/CONFIGURATION.md#toolchain-caches-and-extra-writable-roots");
      } else {
        check("sandbox.grants", "ok", "Writable roots", `${detail} — all usable`);
      }
    }
  }

  // ---- socket isolation ----------------------------------------------------
  // The mount profile does not govern process authority. This row names the
  // surface the command/write rows' socket stance covers and the escape
  // paths it leaves to the distro-level closure; the masks themselves are
  // verified by `pnpm run probe:sandbox`.
  if (!want("sandbox")) {
    // sandbox section out of scope
  } else if (sandboxDisabled) {
    check("sandbox.isolation", "skipped", "Socket isolation", "skipped: the sandbox is disabled; no socket masks are applied");
  } else {
    const stance = effective.socketIsolation;
    const sockText = facts.SOCK_B64 ?? "";
    if (sockText.length === 0) {
      check("sandbox.isolation", "unknown", "Socket isolation", "the socket-facts probe did not answer", "rerun the doctor; if it persists, check that wsl.exe can run a command in the distro");
    } else {
      const valid = stance === "off" || stance === "session-bus" || stance === "strict";
      if (!valid) {
        check("sandbox.isolation", "warn", "Socket isolation", `unknown stance ${JSON.stringify(stance)} in the effective configuration`, "use off, session-bus or strict on the confined rows");
      } else {
        const sockFacts = parseSocketIsolationFacts(sockText);
        const masks = socketMaskPaths(stance, sockFacts);
        const detected = [...sockFacts.userSockets, ...sockFacts.strictSockets];
        const surfaceText = detected.length === 0 ? "no matching socket detected" : detected.join(", ");
        if (stance === "off") {
          // `off` is the shipped default, and a default is not a finding of
          // its own. The finding is the reachable surface: when the probe
          // sees a socket a confined command could escape through, the row
          // warns so the panel's warning list carries it; a distro with none
          // of those sockets stays informational.
          const reachable = detected.length > 0;
          check("sandbox.isolation", reachable ? "warn" : "info", "Socket isolation",
            `off — confined commands can reach the user manager, system bus, container sockets and the interop transport${reachable ? "" : "; no matching socket is present in this distro right now"}; detected: ${surfaceText}`,
            "set socketIsolation: session-bus or strict on the confined rows (and fs-routing) to mask the sockets");
        } else if (stance === "session-bus") {
          check("sandbox.isolation", "ok", "Socket isolation", `session-bus — masks ${masks.length === 0 ? "no user-manager socket (none detected)" : masks.join(", ")}; the system bus, container sockets and the interop transport remain; enforcement stays partial`, "use strict to mask the system bus and reachable container sockets; close interop at the distro level");
        } else {
          check("sandbox.isolation", "ok", "Socket isolation", `strict — masks ${masks.length === 0 ? "no socket (none detected)" : masks.join(", ")}; the WSL interop transport is masked by the profile; same-user /proc remains; enforcement stays partial`, "the distro-level [interop] enabled=false still closes interop for the rest of the distro; same-user /proc is outside the mount profile");
        }
      }
    }
  }

  // ---- hidden paths (denyReads) -------------------------------------------
  // `denyReads` must stay equal across `wsl-shell`, `wsl-fs` and `subprocess-wsl`,
  // and commands only hold behind `interopVisibility: masked`/`disabled` plus
  // `socketIsolation: strict`. When non-empty, probe the configured entries
  // inside the distro so refused mounts or broken probes are caught up front.
  if (!want("sandbox")) {
    // sandbox section out of scope
  } else if (sandboxDisabled) {
    check("sandbox.deny-reads", "skipped", "Hidden paths", "skipped: the sandbox is disabled; no paths are hidden");
  } else {
    const shellDeny = effective.denyReads;
    const fsDeny = effective.denyReadsFs;
    const subDeny = effective.denyReadsSubprocess;
    const sandboxDeny = effective.denyReadsSandbox;
    const configured = [...new Set([...shellDeny, ...fsDeny, ...subDeny, ...(sandboxDeny ?? [])])];
    if (configured.length === 0) {
      check("sandbox.deny-reads", "info", "Hidden paths",
        "none configured — confined sessions can read credential paths under $HOME (~/.ssh, ~/.aws, ...); set denyReads to hide them",
        "run \"pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'\" (or add the same denyReads list to wsl-shell, wsl-fs and subprocess-wsl); see docs/CONFIGURATION.md#hidden-paths-denyreads");
    } else {
      const mismatch = JSON.stringify([...shellDeny].sort()) !== JSON.stringify([...fsDeny].sort())
        || JSON.stringify([...shellDeny].sort()) !== JSON.stringify([...subDeny].sort())
        || (sandboxDeny !== undefined && JSON.stringify([...shellDeny].sort()) !== JSON.stringify([...sandboxDeny].sort()));
      /** @type {string[]} */
      const missingPrereqs = [];
      if (shellDeny.length > 0 && effective.interopVisibility !== "disabled") {
        if (!interopMasked) missingPrereqs.push("interopVisibility: masked");
        if (effective.socketIsolation !== "strict") missingPrereqs.push("socketIsolation: strict");
      }
      /** @type {string | undefined} */
      let validationError;
      try {
        validateDenyReadsConfig(shellDeny);
        validateDenyReadsConfig(fsDeny);
        validateDenyReadsConfig(subDeny);
        if (sandboxDeny !== undefined) validateDenyReadsConfig(sandboxDeny);
      } catch (error) {
        validationError = error instanceof Error ? error.message : String(error);
      }
      if (validationError !== undefined) {
        check("sandbox.deny-reads", "warn", "Hidden paths",
          `invalid denyReads entry — ${validationError}; confined commands fail closed with SANDBOX_INVALID_ROOT`,
          "use ~, ~/... or an absolute Linux path on wsl-shell, wsl-fs and subprocess-wsl; see docs/CONFIGURATION.md#hidden-paths-denyreads");
      } else {
        const answer = await run(denyReadsProbeArgv(WSL, target, configured), probeTimeout);
        if (!answer.ok) {
          if (isFlake(answer)) flakeCheck("sandbox.deny-reads", "Hidden paths", answer);
          else {
            check("sandbox.deny-reads", "warn", "Hidden paths",
              `the deny-reads probe did not answer${outputTail(answer)} — confined commands fail closed with SANDBOX_UNAVAILABLE`,
              "rerun the doctor; if it persists, repair distro access or clear denyReads");
          }
        } else {
          const recognized = answer.stdout.split(/\r?\n/u).filter((raw) => parseDenyReadsFactLine(raw) !== undefined).length;
          if (recognized !== configured.length) {
            check("sandbox.deny-reads", "warn", "Hidden paths",
              `the deny-reads probe reported ${recognized} of ${configured.length} entries — confined commands fail closed with SANDBOX_UNAVAILABLE`,
              "rerun the doctor; if it persists, repair distro access or clear denyReads");
          } else {
            const parsed = parseDenyReadsFacts(answer.stdout, configured);
            // The conflict is judged for THIS distro: its own writable-root
            // override wins over the shared list, exactly as `sandbox.grants`
            // resolves it above.
            const grantRoots = writableRootsForDistro({ configured: effective.writableRoots, configuredByDistro: effective.writableRootsByDistro }, target);
            const expandedRoots = grantRoots.flatMap((root) => {
              if (root === "~" || root.startsWith("~/")) {
                return homeOk ? [normalize(root === "~" ? home : `${home}/${root.slice(2)}`)] : [];
              }
              return root.startsWith("/") ? [normalize(root)] : [];
            });
            const conflict = denyReadsConflict(parsed.masks, expandedRoots);
            if (parsed.refused.length > 0) {
              const refusalText = parsed.refused.map((entry) => `${entry.entry} (${entry.reason})`).join(", ");
              check("sandbox.deny-reads", "warn", "Hidden paths",
                `refused entry: ${refusalText} — the mask cannot hold on case-insensitive mounts or an unverifiable path, so confined commands fail closed with SANDBOX_INVALID_ROOT`,
                "use an ASCII-only path on the distro's own file system (or install stat and tr), or remove it from denyReads; see docs/CONFIGURATION.md#hidden-paths-denyreads");
            } else if (conflict !== undefined) {
              check("sandbox.deny-reads", "warn", "Hidden paths",
                `${conflict} lies inside a denyReads path — confined commands fail closed with SANDBOX_INVALID_ROOT`,
                "remove the overlapping path from writableRoots or from denyReads");
            } else if (mismatch) {
              const fmtList = (/** @type {string[]} */ items) => (items.length === 0 ? "(none)" : items.join(", "));
              const rowsText = `wsl-shell: ${fmtList(shellDeny)}; wsl-fs: ${fmtList(fsDeny)}; subprocess-wsl: ${fmtList(subDeny)}${sandboxDeny === undefined ? "" : `; sandbox-wsl: ${fmtList(sandboxDeny)}`}`;
              if (missingPrereqs.length > 0) {
                check("sandbox.deny-reads", "warn", "Hidden paths",
                  `${rowsText} — the three rows do not carry the same list, and commands still reach listed paths via Windows interop without ${missingPrereqs.join(" and ")}`,
                  "run \"pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'\" (or put the same denyReads list on wsl-shell, wsl-fs and subprocess-wsl with interopVisibility: masked and socketIsolation: strict); see docs/CONFIGURATION.md#hidden-paths-denyreads");
              } else {
                check("sandbox.deny-reads", "warn", "Hidden paths",
                  `${rowsText} — the three rows do not carry the same list`,
                  "run \"pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'\" or put the same denyReads list on wsl-shell, wsl-fs and subprocess-wsl; see docs/CONFIGURATION.md#hidden-paths-denyreads");
              }
            } else if (missingPrereqs.length > 0) {
              check("sandbox.deny-reads", "warn", "Hidden paths",
                `${configured.length} entry(s) configured (${configured.join(", ")}), but commands can still read listed paths via Windows interop without ${missingPrereqs.join(" and ")} (file tools and search still enforce it)`,
                "run \"pnpm run preset --strict --deny-reads '~/.ssh,~/.aws'\" or set interopVisibility: masked (or disabled with [interop] enabled=false) and socketIsolation: strict on wsl-shell and wsl-fs; see docs/CONFIGURATION.md#hidden-paths-denyreads");
            } else {
              const masked = [...parsed.masks.dirs, ...parsed.masks.files];
              const maskedText = masked.length === 0 ? "0 active masks" : `${masked.length} mask(s): ${masked.join(", ")}`;
              const skippedSuffix = parsed.skipped.length > 0
                ? `; ${parsed.skipped.length} skipped (${parsed.skipped.map((entry) => `${entry.entry}: ${entry.reason}`).join(", ")})`
                : "";
              check("sandbox.deny-reads", "ok", "Hidden paths", `${maskedText} — synced across wsl-shell, wsl-fs and subprocess-wsl${skippedSuffix}`);
            }
          }
        }
      }
    }
  }

  // ---- session sandbox prerequisites --------------------------------------
  // The statuses are config-aware: the scope is only *required* under
  // `sessionSandbox: true`; `auto` (the shipped default) falls back to the
  // per-command bwrap profile and `false` does not use the scope at all, so
  // in both cases a missing prerequisite downgrades to a warning — a `fail`
  // always blocks, which is the invariant the verdict leans on.
  let runtimeSystemd = false;
  let lingerMissing = false;
  let systemdPid = "";
  /** The agent-cache inventory the fix loop consumes: entries and unusable ones. */
  let cacheEntries = 0;
  let cacheBad = 0;
  /** The first cached native binary that passed its own exec check. */
  let cacheExecPath = "";
  /** Whether this package ships a native agent for the distro's architecture. */
  let nativePackaged = false;
  /** Whether the effective config makes the native backend mandatory. */
  const nativeRequired = effective.agentBackend === "native";
  if (want("session")) {
  const pid1 = (facts.PID1 ?? "").trim();
  if (!pid1.startsWith("systemd")) {
    check("session.systemd", sessionStatus(), "systemd as PID 1", withScopeNote(pid1.length > 0 ? pid1 : "not systemd"), `set [boot] systemd=true in /etc/wsl.conf inside "${target}", run "wsl.exe --shutdown", then reopen the session. Without it, sessionSandbox cannot run`);
  } else check("session.systemd", "ok", "systemd as PID 1", "running");

  const systemdRunPath = (facts.SYSTEMD_RUN ?? "").trim();
  if (systemdRunPath.length > 0) check("session.systemd-run", "ok", "systemd-run", systemdRunPath);
  else check("session.systemd-run", sessionStatus(), "systemd-run", withScopeNote("missing; the distro's systemd package is incomplete"), `reinstall systemd inside "${target}" (apt-get install --reinstall systemd, or the family's equivalent)`);

  if (batchBFlaked) flakeCheck("session.user-manager", "systemd user manager", batchB ?? { stderr: "", stdout: "" });
  else {
    const userState = (factsB.USER ?? "").trim();
    // `degraded` is accepted on purpose: it matches the session preflight's
    // own probe (src/session-scope.ts), where a partially failed unit
    // elsewhere does not stop the manager from creating a scope. The doctor
    // must not be stricter than the code path it diagnoses.
    if (userState === "running" || userState === "degraded") check("session.user-manager", "ok", "systemd user manager", userState);
    else check("session.user-manager", sessionStatus(), "systemd user manager", withScopeNote(userState.length > 0 ? userState : "unreachable"), `log in to "${target}" once, or enable lingering (next remedy), then retry`);
  }

  if (batchBFlaked) flakeCheck("session.linger", "Linger", batchB ?? { stderr: "", stdout: "" });
  else {
    const lingerState = (factsB.LINGER ?? "").trim();
    if (lingerState === "Linger=yes") check("session.linger", "ok", "Linger", lingerState);
    else {
      lingerMissing = true;
      check("session.linger", sessionStatus(), "Linger", withScopeNote(lingerState.length > 0 ? lingerState : "unset"), `wsl.exe -d ${target} -- loginctl enable-linger "$(id -un)" (this needs the user's own session; run it inside the distro)`);
    }
  }
  runtimeSystemd = pid1.startsWith("systemd");
  systemdPid = pid1;
  }

  // ---- /etc/wsl.conf cross-checks ------------------------------------------
  // The distro-level settings the plugin cannot change (LIMITATIONS): boot,
  // interop, automount. Each check reads the conf against the runtime facts
  // the probes above collected and names the terminate semantics — a conf
  // value that is not in effect is a different problem from one that is.
  // A flaked read earns three `unknown` rows, never a verdict: the conf is
  // on disk, and the read — not the file — is what failed.
  const confWanted = want("session") || want("conf");
  if (!confWanted) {
    // Scoped run: neither the boot cross-check nor the interop/automount
    // rows are in scope — the conf read rode batch A (the section rows
    // share it), but no rows report.
  } else {
  const bootSystemd = ((noConf ? undefined : conf.boot?.systemd) ?? "").trim().toLowerCase();
  if (!want("session")) {
    // boot row out of scope
  } else if (noConf) {
    check("distro.wsl-conf-boot", "info", "/etc/wsl.conf [boot]", "no /etc/wsl.conf — the default (systemd off) applies, and the runtime matches it");
  } else if (bootSystemd === "true" && !runtimeSystemd) {
    check("distro.wsl-conf-boot", "warn", "/etc/wsl.conf [boot]", `[boot] systemd=true but PID 1 is ${systemdPid || "not systemd"} — the value is set but not in effect`, `wsl.exe --terminate ${target} (or "wsl.exe --shutdown"), then reopen the session`);
  } else if (bootSystemd === "false" && runtimeSystemd) {
    check("distro.wsl-conf-boot", "warn", "/etc/wsl.conf [boot]", "[boot] systemd=false but PID 1 is systemd — the running boot predates the value", `wsl.exe --terminate ${target} applies it; check sessionSandbox first, because the scope needs systemd`);
  } else {
    check("distro.wsl-conf-boot", "ok", "/etc/wsl.conf [boot]", bootSystemd === "" ? "no [boot] systemd line (the off default) — the runtime matches" : `[boot] systemd=${bootSystemd} — the runtime matches`);
  }

  const interopEnabled = ((noConf ? undefined : conf.interop?.enabled) ?? "").trim().toLowerCase();
  if (!want("conf")) {
    // interop/automount rows out of scope
  } else {
    // The binfmt handler is the runtime fact behind the conf value: a conf
    // that says enabled while the handler is absent is a stale boot (or a
    // /proc that was not mounted), and every Windows-tool path — git.exe,
    // explorer.exe, the cmd.exe probes — fails with a confusing command-not-
    // found instead of naming interop. Probe it in BOTH directions.
    {
      const binfmt = (facts.BINFMT ?? "").trim() || "unreadable";
      if (interopEnabled === "false") {
        check("distro.wsl-conf-interop", "warn", "/etc/wsl.conf [interop]", `interop is disabled in wsl.conf${binfmt === "yes" ? " but the WSLInterop handler is still loaded (stale boot)" : ""} — Windows git, open-in-app and the cmd.exe probes are unreachable from this distro`, `remove the [interop] enabled=false line in /etc/wsl.conf, then wsl.exe --terminate ${target}`);
      } else if (binfmt === "no") {
        check("distro.wsl-conf-interop", "warn", "/etc/wsl.conf [interop]", `interop is enabled${noConf ? " (the default)" : " in wsl.conf"} but the WSLInterop handler is not registered — a stale boot, or /proc/sys/fs/binfmt_misc was not mounted; Windows git, open-in-app and the cmd.exe probes fail from this distro`, `wsl.exe --terminate ${target}; if it persists, check that /proc/sys/fs/binfmt_misc is mounted (WSL mounts it at boot)`);
      } else {
        const appendWindowsPath = ((noConf ? undefined : conf.interop?.appendWindowsPath) ?? "").trim().toLowerCase();
        check("distro.wsl-conf-interop", "ok", "/etc/wsl.conf [interop]", noConf
          ? "no /etc/wsl.conf — interop on (the default), and the WSLInterop handler is registered"
          : `enabled=${interopEnabled || "true (the default)"}, the WSLInterop handler is registered${appendWindowsPath === "false" ? "; appendWindowsPath=false (Windows PATH not appended — Windows tools need full paths)" : ""}`);
      }
    }
  }

  if (!want("conf")) {
    // automount row out of scope
  } else if (automountEnabled === "false") {
    check("distro.wsl-conf-automount", "warn", "/etc/wsl.conf [automount]", "automount is disabled — /mnt has no Windows drives and Windows files are unreachable from this distro; the masking stance is moot", `remove [automount] enabled=false in /etc/wsl.conf, then wsl.exe --terminate ${target}`);
  } else if (automountRoot.length > 0 && automountRoot !== "/mnt" && interopMasked) {
    check("distro.wsl-conf-automount", "warn", "/etc/wsl.conf [automount]", `the automount root is ${automountRoot}, not /mnt — the drive-masking stance is in effect and targets /mnt, so ${automountRoot} is not covered`, `reset [automount] root to /mnt in /etc/wsl.conf, then wsl.exe --terminate ${target}`);
  } else {
    check("distro.wsl-conf-automount", "ok", "/etc/wsl.conf [automount]", noConf
      ? "no /etc/wsl.conf — /mnt mounts (the default)"
      : `enabled=${automountEnabled || "true (the default)"}, root=${automountRoot || "/mnt"}`);
  }
  }

  // ---- clock ----------------------------------------------------------------
  // A sleeping host desyncs the WSL clock (the VM's clock stops with it);
  // the classic symptom is TLS and git failing with certificate or
  // timestamp errors minutes after resume. One comparison, one remedy.
  {
    const distroEpoch = Number((facts.DATE ?? "").trim());
    if (!Number.isFinite(distroEpoch) || distroEpoch <= 0) {
      check("distro.clock", "info", "Clock", "unreadable — date did not answer an epoch");
    } else {
      const skew = Math.abs(distroEpoch - Math.floor(Date.now() / 1000));
      if (skew > 60) {
        check("distro.clock", "warn", "Clock", `the distro clock is ${skew}s off the host — TLS and git fail with certificate/timestamp errors after a host sleep`, `"wsl.exe --shutdown", then reopen — the VM resyncs on boot`);
      } else {
        check("distro.clock", "ok", "Clock", `within ${skew}s of the host`);
      }
    }
  }

  // ---- dns ------------------------------------------------------------------
  // Name resolution breaks in four WSL-specific ways: the auto-generated
  // /etc/resolv.conf lost its nameserver (or generation was disabled); the
  // VPN-tunnel class where the file looks fine but queries die — under
  // `networkingMode=mirrored` a VPN virtual adapter can leave the distro with
  // no route at all; a hosts entry that points a name the first run needs at
  // the distro itself (WSL's generated /etc/hosts inherits the Windows hosts
  // entries, and under mirrored mode the Windows entry applies through the
  // host resolver without ever reaching that file — so the answer is judged,
  // not the file);
  // and one name that stays silent while others answer. The probes are
  // warn-grade and honest about offline — a machine without a network answers
  // the same as a broken resolver.
  if (want("net")) {
    const resolvBytes = Number((facts.RESOLV ?? "").trim());
    if (!Number.isFinite(resolvBytes) || resolvBytes === 0) {
      check("distro.dns", "warn", "DNS", "/etc/resolv.conf is missing or empty — name resolution fails (npm, git fetch, bootstrap installs)", `wsl.conf [network] generateResolvConf controls the file; "wsl.exe --shutdown" regenerates it unless disabled`);
    } else {
      const { answers, redirected, unresolved } = judgeDnsAnswers(facts);
      const first = redirected[0];
      const windowsHosts = "C:\\Windows\\System32\\drivers\\etc\\hosts";
      const networkingNote = 'see "WSL networking" in docs/CONFIGURATION.md';
      // Every redirected name is named: the first decides the sentence, the
      // rest ride its tail, so one pattern still localizes the whole line.
      const tail = redirected.length > 1 ? `; also ${redirected.slice(1).map((hit) => `${hit.name} (${hit.address})`).join(", ")}` : "";
      if (first !== undefined && (first.address === "0.0.0.0" || first.address === "::")) {
        check("distro.dns", "warn", "DNS", `resolv.conf present (${resolvBytes} bytes) but ${first.name} resolves to ${first.address} — a hosts entry blocks it; connections to it fail while other names resolve${tail}`, `"getent hosts ${first.name}" names the entry; a "${first.address}" line for it in ${windowsHosts} or /etc/hosts is a blocklist entry — remove it; ${networkingNote}`);
      } else if (first !== undefined) {
        check("distro.dns", "warn", "DNS", `resolv.conf present (${resolvBytes} bytes) but ${first.name} resolves to ${first.address} — a hosts entry points it at the distro itself; connections to it fail while other names resolve${tail}`, `"getent hosts ${first.name}" names the entry; look for it in ${windowsHosts} and /etc/hosts, then remove or correct it; ${networkingNote}`);
      } else if (answers.length === 0) {
        if (networkingMode === "mirrored") {
          check("distro.dns", "warn", "DNS", `resolv.conf present (${resolvBytes} bytes) but the probe name did not resolve — offline, the resolver is broken, or the mirrored-mode class (.wslconfig sets networkingMode=mirrored; a VPN virtual adapter can leave the distro without a route while Windows itself is online)`, `check the network first; if Windows is online, set "networkingMode=NAT" under [wsl2] in %USERPROFILE%\\.wslconfig and run "wsl.exe --shutdown" — the mode is read when the VM starts, so ending only the distro keeps the broken one; ${networkingNote}`);
        } else {
          check("distro.dns", "warn", "DNS", `resolv.conf present (${resolvBytes} bytes) but the probe name did not resolve — offline, or the resolver is broken (the VPN-tunnel class)`, `check the network; with a VPN up, ${networkingNote}`);
        }
      } else if (unresolved.length > 0) {
        check("distro.dns", "warn", "DNS", `resolv.conf present (${resolvBytes} bytes); ${unresolved.join(", ")} did not resolve while ${answers[0]?.name ?? "the probe name"} did — a hosts entry, a DNS filter or a split-horizon resolver is dropping ${unresolved.length === 1 ? "it" : "them"}`, `"getent hosts <name>" inside the distro names what answers for it; check ${windowsHosts} and /etc/hosts, then the network's DNS filter; ${networkingNote}`);
      } else {
        check("distro.dns", "ok", "DNS", `resolv.conf present (${resolvBytes} bytes); ${(answers[0]?.address ?? "?")} resolved the probe name; github.com and nodejs.org are not redirected`);
      }
    }
  }

  // ---- optional tools ------------------------------------------------------
  // Feature-degradation warnings, not first-command prerequisites. One
  // combined probe (one process a distro) runs them in the quick profile too,
  // so a missing rg is visible in the panel at startup instead of surfacing
  // as an opaque failure at the model's first grep/glob. None is a
  // fallback-free break — a missing rg still leaves bash grep, a missing git
  // still leaves file-tool edits, a missing inotifywait still polls.
  if (want("host")) {
    /** The optional tools, in the order users notice them losing. */
    /** @type {Array<[string, string]>} */
    const optionalTools = [["rg", "the fs-search tool fails (exit 127); the model can still run grep in a shell, slower"], ["git", "change review falls back to file-tool edits"], ["inotifywait", "the watcher falls back to polling"]];
    // The combined probe rides batch A: every name is answered in the same
    // shell, so the quick profile pays nothing extra for the full tool list.
    /** @type {Map<string, string>} */
    const toolPaths = new Map();
    for (const line of (facts.TOOLS_B64 ?? "").split(/\r?\n/)) {
      const match = /^(?:found|missing)\s+([a-z]+)(?:\s+(.*))?$/.exec(line.trim());
      if (match !== null && match[1] !== undefined) toolPaths.set(match[1], match[2] ?? "");
    }
    const layerBRipgrepNote = `environment-wsl bootstraps pinned ripgrep ${MANAGED_RIPGREP_VERSION} for the Layer B execution-host daemon when no compatible rg is present (set bootstrapRipgrep: false to require the distro rg); Layer A glob/grep still call the distro rg directly`;
    for (const [tool, cost] of optionalTools) {
      const found = toolPaths.get(tool);
      if (found === undefined) check(`tools.${tool}`, "info", tool, "the combined probe answered nothing for this tool, so this run cannot say whether it is installed");
      else if (found.length > 0 && tool === "rg") {
        const tab = found.indexOf("\t");
        const path = tab < 0 ? found : found.slice(0, tab);
        const version = tab < 0 ? "" : found.slice(tab + 1).trim();
        if (version.length === 0) check("tools.rg", "ok", tool, `${path}; ${layerBRipgrepNote}`);
        else if (isSupportedRipgrepVersion(version)) check("tools.rg", "ok", tool, `${path} (${version}); ${layerBRipgrepNote}`);
        else check("tools.rg", "warn", tool, `${path} reports "${version}", older than ripgrep 14.0.0 — the Layer B execution-host daemon bootstraps pinned ripgrep ${MANAGED_RIPGREP_VERSION} when ` + `bootstrapRipgrep is enabled, while Layer A glob/grep keep using this older rg`, install);
      }
      else if (found.length > 0) check(`tools.${tool}`, "ok", tool, found);
      else check(`tools.${tool}`, "warn", tool, tool === "rg" ? `missing; ${cost}; ${layerBRipgrepNote}` : `missing; ${cost}`, install);
    }
    const nodeVer = (facts.NODE_VER ?? "").trim();
    if (nodeVer.length === 0) {
      check("tools.node", "info", "node", `not installed in "${target}" — needed only if running the headless DSH daemon inside WSL; environment-wsl bootstraps pinned Node ${MANAGED_NODE_VERSION} on demand (set bootstrapNode: false to require this binary, ${DAEMON_NODE_RANGE})`);
    } else if (isSupportedDaemonNode(nodeVer)) {
      check("tools.node", "ok", "node", `${nodeVer} (compatible with headless DSH daemon ${DAEMON_NODE_RANGE}; managed Node bootstrap not needed)`);
    } else {
      check("tools.node", "warn", "node", `${nodeVer} is unsupported for the headless DSH daemon (expects ${DAEMON_NODE_RANGE}); environment-wsl bootstraps pinned Node ${MANAGED_NODE_VERSION} on demand`, `set bootstrapNode: false and install Node ${DAEMON_NODE_RANGE} inside "${target}" to require the distro's own Node`);
    }

    const credHelpers = (facts.GIT_CRED_B64 ?? "").split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
    const sshState = (facts.SSH_STATE ?? "none").trim() || "none";
    const effInterop = effective.interopVisibility !== ""
      ? effective.interopVisibility
      : effective.maskWindowsDrive === "true" || interopMasked
        ? "masked"
        : "visible";
    const configuredDeny = [...new Set([...effective.denyReads, ...effective.denyReadsFs, ...effective.denyReadsSubprocess])];
    const cred = gitCredentialsVerdict({
      helpers: credHelpers,
      sshState,
      interopVisibility: effInterop,
      socketIsolation: effective.socketIsolation,
      maskWindowsDrive: interopMasked,
      denyReads: configuredDeny,
      home,
    });
    check("git.credentials", cred.status, "Git credentials", cred.detail, cred.remedy);
  }

  // ---- agents and caches ---------------------------------------------------
  // Gated on the agent section: this region is the expensive chain (arch,
  // cache inventory, handshake, resident smokes). A scoped run without it
  // (quick included) stops after the session rows.
  if (want("agent")) {
  // The native backend is preferred by `auto` and required by `native`; the
  // check is config-aware because the consequence differs: a missing or
  // unrunnable binary degrades to the shell agent under `auto`, but fails
  // the first command (and every file operation) under `native`.
  {
    const arch = (facts.ARCH ?? "").trim();
    const packaged = ["x86_64", "aarch64"].includes(arch) ? join(ROOT, "agent", "native", `linux-${arch}`, "dsh-wsl-agent") : "";
    if (arch === "") {
      check("agent.native", nativeRequired ? "fail" : "info", "Native agent", "the distro architecture is unreadable, so the packaged native agent cannot be named", nativeRequired ? "probe the distro by hand (uname -m), or use agentBackend: auto" : undefined);
    } else if (packaged === "") {
      check("agent.native", nativeRequired ? "fail" : "info", "Native agent", `${arch} has no packaged native agent; only the shell agent can serve this distro`, nativeRequired ? "use agentBackend: auto (falls back to the shell agent) or shell" : undefined);
    } else if (existsSync(packaged)) {
      nativePackaged = true;
      check("agent.native", "ok", "Native agent", `${packaged.slice(ROOT.length + 1)} for ${arch}${effective.agentBackend === "shell" ? " (agentBackend: shell does not use it)" : ""}`);
    } else {
      check("agent.native", nativeRequired ? "fail" : effective.agentBackend === "shell" ? "info" : "warn", "Native agent", `missing for ${arch}${effective.agentBackend === "shell" ? "; agentBackend: shell does not use it" : ""}`, "reinstall the plugin (the binaries ship with the package), or use agentBackend: auto/shell");
    }
  }

  {
    const cache = (facts.CACHE_B64 ?? "").trim();
    if (cache === "none" || cache.length === 0) check("agent.cache", "info", "Agent cache", "empty (a first command populates it)");
    else {
      const entries = cache.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const bad = entries.filter((line) => line.startsWith("noexec ") || line.startsWith("broken ")).length;
      cacheEntries = entries.length;
      cacheBad = bad;
      cacheExecPath = entries.find((line) => line.startsWith("exec "))?.slice("exec ".length).trim() ?? "";
      const badNote = bad > 0 ? `, ${bad} not executable or not runnable` : "";
      const cacheTone = bad === 0 ? "ok" : nativeRequired ? "fail" : effective.agentBackend === "shell" ? "info" : "warn";
      check("agent.cache", cacheTone, "Agent cache", `${entries.length} cached binary(ies)${badNote}${bad > 0 && effective.agentBackend === "shell" ? " (agentBackend: shell does not use the cache)" : ""}`, bad > 0 ? `run pnpm run doctor --fix-owned for "${target}" (or the panel repair action); it purges only a physical cache path and refuses symlinked ancestors; the next command repopulates it` : undefined);
    }
  }

  // ---- home writability and execution -------------------------------------
  // The native agent is streamed into `$HOME/.local/lib/dsh-wsl/agent` and
  // executed from there; a read-only home, or a home on a `noexec` mount
  // (DrvFs when HOME points at /mnt/c), breaks that before any command runs.
  // One temp dir answers both facts and is removed again.
  {
    const homeState = (facts.HOMEEXEC ?? "").trim();
    const homeTone = (/** @type {"fail" | "warn" | "info"} */ tone) => nativeRequired ? "fail" : effective.agentBackend === "shell" ? "info" : tone;
    if (homeState === "ok") check("agent.home-writable", "ok", "Home writability", "a temp dir under $HOME was writable and executable (the native cache can live there)");
    else if (homeState === "noexec") check("agent.home-writable", homeTone("warn"), "Home writability", `$HOME is writable but files there cannot execute (a noexec mount) — the native agent cache cannot run${effective.agentBackend === "shell" ? "; agentBackend: shell does not need it" : "; auto falls back to the shell agent"}`, "move HOME onto an exec-capable Linux filesystem (DrvFs is often noexec), or use agentBackend: shell");
    else check("agent.home-writable", homeTone("warn"), "Home writability", `a temp dir under $HOME could not be created — the native agent cache cannot be extracted${effective.agentBackend === "shell" ? "; agentBackend: shell does not need it" : "; auto falls back to the shell agent"}`, "make $HOME writable (it is a read-only mount, or the user's entry is wrong), or use agentBackend: shell");
  }
  }

  // ---- session scopes (section: session) ------------------------------------
  let stale = 0;
  /** @type {string[]} */
  let livePids = [];
  /** @type {string[]} */
  let scopeLines = [];
  /** ok | fail | info — the handshake state the smoke legs read. */
  let handshakeState = "info";
  /** The shell-agent smoke, kept so the native legs can say whether the fallback works. */
  let shellSmoke = /** @type {{ execOk: boolean, fsOk: boolean } | undefined} */ (undefined);
  if (want("session")) {
    if (batchBFlaked) flakeCheck("runtime.scopes", "Session scopes", batchB ?? { stderr: "", stdout: "" });
    else {
      const scopes = (factsB.SCOPES_B64 ?? "").trim();
      scopeLines = scopes === "none" || scopes.length === 0 ? [] : scopes.split(/\r?\n/);
      stale = scopeLines.filter((line) => /\sstale(\s|$)/.test(line)).length;
      livePids = scopeLines.flatMap((line) => {
        const m = /\spids:([0-9 ]+)$/.exec(line);
        if (m === null) return [];
        return (m[1] ?? "").trim().split(/\s+/).filter((p) => p.length > 0);
      });
    }
  }

  // ---- resident handshake (section: agent) ----------------------------------
  /** ok | fail | info — the legs skip with a story that matches. */
  handshakeState = "info";
  if (!want("agent")) {
    // agent section out of scope: no handshake, no resident smokes.
  } else if (!existsSync(agentScript)) {
    check("agent.handshake", "fail", "Agent handshake", "agent/wsl-agent.sh is missing from this install", "reinstall the plugin; the shell agent ships with the package");
    handshakeState = "fail";
  } else if (agentScriptDistro === undefined) {
    check("agent.handshake", "info", "Agent handshake", `skipped: the package root (${ROOT}) has no path inside "${target}" — ${automountEnabled === "false" ? "automount is disabled in /etc/wsl.conf, so Windows drives are not mounted there" : "run the doctor from Windows or from inside the target"}`);
  } else {
    // The script is a Linux path in the checkout's OWN distro; another
    // distro cannot read it, and "exited before its HELLO" would be a
    // lie about a broken install. The readability probe rode batch B.
    const readable = (factsB.AGENT_READ ?? "").trim() === "yes";
    if (!readable) {
      check("agent.handshake", "info", "Agent handshake", `skipped: agent/wsl-agent.sh is not readable at ${agentScriptDistro} inside "${target}" — this doctor runs from the ${(process.env.WSL_DISTRO_NAME ?? "host")} filesystem; run it from Windows or inside "${target}"`);
    } else {
      const handshake = await probeHandshake(target, agentScriptDistro, wslExe, agentScript);
      handshakeState = handshake.ok && handshake.digestMatches ? "ok" : "fail";
      if (handshake.ok) {
        const live = livePids.length > 0
          ? `; a live resident (pid${livePids.length > 1 ? "s" : ""} ${livePids.join(", ")}) is already running in this distro — this check starts a fresh one, which cannot read its last error; the app-side doctorReport() merge surfaces it`
          : "";
        check("agent.handshake", handshake.digestMatches ? "ok" : "fail", "Agent handshake",
          `probed: a fresh resident, pid ${handshake.pid}, protocol ${PROTOCOL_VERSION}, digest ${handshake.digestMatches ? "matches" : "MISMATCH — the distro reads a different script than this package"}${live}${handshake.detail === undefined ? "" : `; ${handshake.detail}`}`,
          handshake.digestMatches ? undefined : "resync the runtime copy (pnpm run sync:windows), then restart the app");
      } else {
        check("agent.handshake", "fail", "Agent handshake", handshake.detail, "restart the DSH app; if it persists, run pnpm run doctor --fix-owned (or the panel repair action) and rerun the doctor");
      }
    }
  }

  // ---- stale session scopes ------------------------------------------------
  if (!want("session") || batchBFlaked) {
    // session section out of scope, or the batch flaked: `runtime.scopes`
    // (unknown) was already reported above and must not be reported twice.
  } else if (scopeLines.length === 0) check("runtime.scopes", "info", "Session scopes", "no leftover session scopes — this distro has no systemd user manager, or every past run cleaned up after itself; nothing to sweep");
  else if (stale === 0) check("runtime.scopes", "ok", "Session scopes", `${scopeLines.length} session scope(s) in use, none leftover`);
  else check("runtime.scopes", "warn", "Session scopes", `${stale} leftover (stale) session scope(s) of ${scopeLines.length} — a past run ended without cleaning up`, "the repair (--fix) sweeps them; they are safe to stop when no agent process is inside");

  // ---- smoke legs ----------------------------------------------------------
  // The handshake proves HELLO; the legs prove the chain the session rides:
  // one EXEC round trip, the confined profile's allow/refuse shape, and one
  // FSB stat+list batch over a temp dir (cleaned after). A leg whose
  // prerequisite failed is `skipped` with the blocker named — absence is
  // never silent, and a skipped leg never blocks (its blocker already does).
  const residentBlocked = handshakeState !== "ok";
  const sandboxBlocked = !sandboxDisabled && (bwrapPath.length === 0 || !bwrapUsable);
  const residentBlocker = handshakeState === "fail" ? "blocked by agent.handshake" : "the handshake could not run in this distro";
  // A quick run skips both smokes — their worth is the deep verdict, and
  // the quick profile's promise is a fast prerequisite answer.
  const residentSmokeWanted = want("agent") && !quick;
  const sandboxSmokeWanted = want("sandbox") && !quick;
  if (!residentSmokeWanted) {
    // resident smokes out of scope (or quick)
  } else if (residentBlocked) {
    check("functional.exec", "skipped", "Smoke: EXEC", `skipped: ${residentBlocker}`);
    check("functional.fs", "skipped", "Smoke: FSB batch", `skipped: ${residentBlocker}`);
  } else {
    // One retry for both smoke sessions: under concurrent probing a wedge
    // can kill an otherwise healthy chain, and a smoke `fail` is the most
    // alarming row the report can carry — it must not rest on one flaked
    // transport.
    let smoke = await runSmokeLegs(target, ["sh", agentScriptDistro ?? ""], wslExe);
    if (!smoke.execOk || !smoke.fsOk) {
      await new Promise((resolve) => setTimeout(resolve, FLAKE_SETTLE_MS));
      smoke = await runSmokeLegs(target, ["sh", agentScriptDistro ?? ""], wslExe);
    }
    // The shell agent is the fallback once `auto` can use the native binary
    // (and the only path under `agentBackend: shell`). A BusyBox distro
    // without GNU findures breaks the fallback's FSB enumeration, not the
    // selected path — so it warns with the real cause instead of blocking.
    const shellFallback = effective.agentBackend !== "shell" && nativePackaged;
    const shellTone = shellFallback ? "warn" : "fail";
    const fallbackNote = shellFallback ? ` (the shell agent is the fallback; agentBackend: ${effective.agentBackend} runs the native agent)` : "";
    const findutilsHint = smoke.fsError !== undefined && /find: unrecognized: -printf|BusyBox/i.test(smoke.fsError.message)
      ? `the shell agent needs GNU findutils (BusyBox find lacks -printf): wsl.exe -d ${target} -u root -- ${FINDUTILS[family] ?? FINDUTILS["apt-get"]}; or set agentBackend: auto/native`
      : "restart the DSH app; if it persists, run pnpm run doctor --fix-owned (or the panel repair action) and rerun the doctor";
    shellSmoke = smoke;
    check("functional.exec", smoke.execOk ? "ok" : shellTone, "Smoke: EXEC", `shell agent: ${smoke.execDetail}${smoke.execOk ? "" : fallbackNote}`, smoke.execOk ? undefined : "restart the DSH app; if it persists, run pnpm run doctor --fix-owned (or the panel repair action) and rerun the doctor");
    check("functional.fs", smoke.fsOk ? "ok" : shellTone, "Smoke: FSB batch", `shell agent: ${smoke.fsDetail}${smoke.fsOk ? "" : fallbackNote}`, smoke.fsOk ? undefined : findutilsHint);
  }

  // ---- native smoke (section: agent) ---------------------------------------
  // The legs above prove the SHELL agent; `auto` prefers the native binary,
  // so the binary the session will actually exec runs the SAME chain here:
  // HELLO, one EXEC round trip, one FSB batch. The cache directory is named
  // after the binary's sha256, so the HELLO self-digest binds the running
  // process to the cache entry without reading the bytes again. A fresh
  // machine has no cache yet (the first command extracts one), and `shell`
  // never uses it.
  if (!residentSmokeWanted) {
    // out of scope (quick runs skip it too)
  } else if (effective.agentBackend === "shell") {
    check("functional.native", "skipped", "Smoke: native agent", "skipped: agentBackend: shell");
  } else if (cacheExecPath === "") {
    check("functional.native", "skipped", "Smoke: native agent", "skipped: no executable native binary in ~/.local/lib/dsh-wsl/agent yet — the first command extracts one");
  } else {
    const cachedDigest = cacheExecPath.split("/").slice(-2)[0] ?? "";
    let native = await runSmokeLegs(target, [cacheExecPath], wslExe, cachedDigest);
    if (!native.execOk || !native.fsOk) {
      await new Promise((resolve) => setTimeout(resolve, FLAKE_SETTLE_MS));
      native = await runSmokeLegs(target, [cacheExecPath], wslExe, cachedDigest);
    }
    const nativeOk = native.execOk && native.fsOk && native.digestMatches;
    // `auto` falls back to the shell agent, so a native failure alone is a
    // warning — unless the fallback fails too (then neither backend serves
    // the session) or the backend is pinned.
    const shellWorks = shellSmoke !== undefined && shellSmoke.execOk && shellSmoke.fsOk;
    if (nativeOk) {
      check("functional.native", "ok", "Smoke: native agent", `native agent: ${native.execDetail}; ${native.fsDetail}`);
    } else if (!native.digestMatches) {
      check("functional.native", nativeRequired ? "fail" : "warn", "Smoke: native agent", "native agent: the HELLO self-digest does not match the cache directory — the entry is stale or corrupt", "run pnpm run doctor --fix-owned (or the panel repair action) to purge only a physical cache path; the next command re-extracts it");
    } else {
      const nativeTone = nativeRequired || (effective.agentBackend === "auto" && !shellWorks) ? "fail" : "warn";
      check("functional.native", nativeTone, "Smoke: native agent", `native agent: ${native.execDetail}; ${native.fsDetail}${nativeTone === "fail" && !nativeRequired ? " (the shell fallback failed too — neither backend answers the chain)" : ""}`, nativeTone === "fail" ? "agentBackend: native cannot fall back; use auto/shell, or reinstall the plugin" : "auto falls back to the shell agent; run pnpm run doctor --fix-owned to re-extract it");
    }
  }
  if (!sandboxSmokeWanted) {
    // fence smoke out of scope (or quick)
  } else if (sandboxDisabled) {
    check("functional.sandbox", "skipped", "Smoke: confined profile", "skipped: the sandbox is disabled by configuration");
  } else if (sandboxBlocked) {
    check("functional.sandbox", "skipped", "Smoke: confined profile", `skipped: blocked by ${bwrapPath.length === 0 ? "sandbox.bwrap" : "sandbox.bwrap-usable"}`);
  } else {
    let sandbox = await runSandboxSmoke(target);
    // Only a transport FLAKE is worth a second try: a deterministic refusal
    // answers the same way twice, and a flake is what a retry can clear.
    if (!sandbox.ok && sandbox.flaked) {
      await new Promise((resolve) => setTimeout(resolve, FLAKE_SETTLE_MS));
      sandbox = await runSandboxSmoke(target);
    }
    if (sandbox.flaked) flakeCheck("functional.sandbox", "Smoke: confined profile", { stderr: sandbox.detail, stdout: "" });
    else check("functional.sandbox", sandbox.ok ? "ok" : "fail", "Smoke: confined profile", sandbox.detail, sandbox.ok ? undefined : "the shipped profile refused a write it must allow, or allowed one it must refuse — see docs/LIMITATIONS.md and pnpm run probe:sandbox");
  }

  return { checks: collected, reachable: true, bwrapPath, stale, cacheEntries, cacheBad, cacheExecPath, family, agentScriptDistro, systemdReady: runtimeSystemd, lingerMissing };
}
