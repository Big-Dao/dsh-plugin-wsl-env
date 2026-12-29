/**
 * The language the plugin's runtime refusal and remedy messages render in,
 * following the harness app's locale setting.
 *
 * The preference lives in the host composition as the `locale` entry's
 * `preference` field (`@deepseek-ai/dsh-client-locale`'s host half declares it
 * volatile), persisted through the host `settings` service. This module reads
 * it through an OPTIONAL `settings` injection — the service belongs to the
 * base bundle, and a profile without it (or a `settings` that never resolves)
 * keeps the English defaults, which is also every test's default. A language
 * switch re-reads on the service's `settings/document-updated` event, so
 * following the remedy or switching language needs no app restart.
 *
 * Only plugin-authored text is cataloged here. The `fs-decisions` refusals and
 * the fsio replica stay byte-identical English — the tool layer matches on
 * those strings (see `src/fs-decisions.ts` and `docs/UPSTREAM-FSIO-EXPORT.md`).
 *
 * This is a TypeScript source built to `lib/messages.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/messages
 */

import type { Context } from "@deepseek-ai/cordis";

/** The languages the catalogs ship. More locales are additive: add a table and widen the resolver. */
type MessagesLocale = "en" | "zh";

/**
 * The message templates, keyed by call site. Each entry owns its parameter
 * shape; the `zh` table is type-checked against the `en` table's key and
 * parameter union, so the two catalogs cannot drift apart silently.
 */
const en = {
  /** `sessionScopeProblem`: systemd is not PID 1 in the distro. */
  sessionScopeNoSystemd: ({ distro }: { distro: string }): string =>
    `sessionSandbox needs systemd as PID 1 in "${distro}": set [boot] systemd=true in /etc/wsl.conf, run "wsl --shutdown", and reopen the session.`,
  /** `sessionScopeProblem`: `systemctl --user` does not answer. */
  sessionScopeNoUserManager: ({ distro }: { distro: string }): string =>
    `sessionSandbox needs a reachable systemd user manager in "${distro}": log in to the distro once, or enable lingering (see the next refusal).`,
  /** `sessionScopeProblem`: the `systemd-run` binary is missing. */
  sessionScopeNoSystemdRun: ({ distro }: { distro: string }): string =>
    `sessionSandbox needs "systemd-run" in "${distro}"; the distro's systemd package is incomplete or missing.`,
  /** `sessionScopeProblem`: the user manager would stop with the last session. */
  sessionScopeNoLinger: ({ distro }: { distro: string }): string =>
    `sessionSandbox needs the user manager to outlive a login session: run "loginctl enable-linger $USER" in "${distro}" and retry.`,
  /**
   * `sessionScopeProblem`: the probe's answer is empty or unrecognized. The
   * caller renders `answer` (the quoted word, or `(nothing)`) and `errorSuffix`
   * (`""` or `": <error>"`) so both languages keep one sentence shape.
   */
  sessionScopeUnknownAnswer: ({ distro, answer, errorSuffix }: { distro: string, answer: string, errorSuffix: string }): string =>
    `the sessionSandbox preflight in "${distro}" answered ${answer}${errorSuffix}; see docs/adr/0001-session-scoped-sandbox.md.`,
  /** `missingBwrapRemedy` without a detected package family. */
  bwrapMissingGeneric: ({ distro }: { distro: string }): string =>
    `bwrap is not usable inside distro "${distro}". Install it with ` +
    `"scripts/bootstrap.sh ${distro} --install" (from the package), or install the ` +
    `"bubblewrap" package with the distro's package manager.`,
  /** `missingBwrapRemedy` with a family's direct install command. */
  bwrapMissingFamily: ({ distro, direct }: { distro: string, direct: string }): string =>
    `bwrap is not usable inside distro "${distro}". Install it with ` +
    `"scripts/bootstrap.sh ${distro} --install" (from the package), or directly: ` +
    `wsl.exe -d ${distro} -u root -- ${direct}`,
  /** `composeBwrapFailure`: bwrap ran and refused — present but unusable. */
  bwrapBroken: ({ distro, output }: { distro: string, output: string }): string =>
    `bwrap is installed inside distro "${distro}" but failed the usability probe: ${output}. ` +
    `This is usually the kernel (unprivileged user namespaces disabled) or an unusable bwrap build rather than a missing package, so reinstalling will not help. ` +
    `Check \`wsl.exe -d ${distro} --exec bwrap --version\` inside the distro, or set \`sandbox: false\` on the wsl-shell and wsl-fs rows to run unconfined.`,
  /** `bwrapInstallHint`: bwrap probed healthy but failed a real command. */
  bwrapRuntimeFailure: ({ distro }: { distro: string }): string =>
    `bwrap failed at run time inside distro "${distro}". Check \`bwrap --version\` there, ` +
    `or reinstall it: "scripts/bootstrap.sh ${distro} --install".`,
  /** `composeBwrapFailure`: the unclassified probe's raw output, appended to a remedy. */
  bwrapProbeFailedSuffix: ({ output }: { output: string }): string =>
    ` The probe failed with: ${output}`,
  /** `throwIfDistroUnavailable`: wsl.exe says the distro is gone. */
  distroUnavailable: ({ code, distro }: { code: string, distro: string }): string =>
    `wsl.exe reported ${code} for distro "${distro}": it is not installed, or not running. ` +
    `Start it with \`wsl.exe -d ${distro}\`, check \`wsl.exe -l -v\`, or point \`distro\` at another one. ` +
    `This is not a sandbox denial, so running with wider permissions will not help.`,
  /** `throwIfWorkdirMissing`: `wsl.exe --cd` fell back to `/`. */
  workdirMissing: ({ missing }: { missing: string }): string =>
    `wsl.exe could not enter the working directory "${missing}" inside the distro, so the command ran from "/" instead. ` +
    `Create it, or point \`cwd\` (or the request's \`workdir\`) at a directory that exists.`,
  /** `throwIfWorkdirInAnotherDistro`: the workspace names a pinned-against distro. */
  workdirAnotherDistro: ({ workdir, distro }: { workdir: string, distro: string }): string =>
    `"${workdir}" names a workspace in another WSL distro, and this profile pins its commands to "${distro}" — ` +
    `running them here would act on a different machine's tree. Open a session in that distro, ` +
    `or point cwd/workdir at this distro.`,
  /** The sandbox policy's workspace names a distro the command is not pinned to. */
  policyWorkspaceAnotherDistro: ({ workspace, distro }: { workspace: string, distro: string }): string =>
    `the sandbox policy's workspace "${workspace}" belongs to another WSL distro, while this profile runs commands in "${distro}" — ` +
    `refusing before that path is bound read-write as if it belonged to this distro. Open the session in the workspace's distro, ` +
    `or align the shell and workspace configuration.`,
  /**
   * `search-exec`: the agent could not start the search program. The native
   * agent cannot tell a missing executable from a missing directory, so both
   * causes and the install remedy are named.
   */
  searchProgramMissing: ({ program, distro, detail }: { program: string, distro: string, detail: string }): string =>
    `${program} could not be started inside distro "${distro}" (${detail}). Commands run with wsl.exe's default PATH, so a user-local install under ~/.local/bin is invisible, and the search directory may also be gone. ` +
    `Install ripgrep with "scripts/bootstrap.sh ${distro} --install" (from the package), or with the distro's own package manager.`,
  /** `search-exec`: the working directory a search asked for does not exist. */
  searchWorkdirMissing: ({ path }: { path: string }): string =>
    `The search directory "${path}" does not exist inside the distro. Create it, or point the session's working directory at a directory that exists.`,
  /** `search-exec`: the denyReads guard refused a search whose target is a listed path. */
  searchPathDenied: ({ path }: { path: string }): string =>
    `The search target "${path}" is hidden from this session by denyReads (an operator setting). It is not a workspace fence, so a wider permission mode is not the remedy; ask the user to run the step themselves or to change denyReads.`,
  /** `search-exec`: the denyReads guard refused a target whose spelling no exclude can be written for. */
  searchPathUnenforceable: ({ path }: { path: string }): string =>
    `The search target "${path}" is written in a form the denyReads check cannot enforce (it leaves the working directory, or contains "..", "//" or "." segments). With denyReads on, search inside the working directory with a plain relative path; to search elsewhere, use a command — it runs in the sandbox where the listed paths are hidden.`,
  /** `search-exec`: the denyReads guard could not check the search, so it was refused. */
  searchDenyUnresolved: ({ distro, detail }: { distro: string, detail: string }): string =>
    `The search was refused: the session's denyReads could not be checked inside distro "${distro}" (${detail}). A configured denyReads that cannot be checked must not fall back to an unchecked search; fix the distro access or clear denyReads.`,
  /**
   * `git-exec`: the agent could not start git. The native agent cannot tell a
   * missing executable from a missing directory, so both causes and the
   * install remedy are named.
   */
  gitProgramMissing: ({ distro, detail }: { distro: string, detail: string }): string =>
    `git could not be started inside distro "${distro}" (${detail}). Commands run with wsl.exe's default PATH, so a user-local install under ~/.local/bin is invisible, and the snapshot directory may also be gone. ` +
    `Install git with "scripts/bootstrap.sh ${distro} --install" (from the package), or with the distro's own package manager.`,
  /** `git-exec`: the working directory a git snapshot asked for does not exist. */
  gitWorkdirMissing: ({ path }: { path: string }): string =>
    `The git snapshot directory "${path}" does not exist inside the distro. Create it, or point the session's working directory at a directory that exists.`,


  /**
   * `auto-preset`: a distro workspace is recorded as Windows access (9p), so
   * the session runs the host preset. The model-facing half of the reminder;
   * the human sees the web client's banner.
   */
  hostModeWindowsAccess: ({ cwd, distro }: { cwd: string, distro: string }): string =>
    `The workspace "${cwd}" is inside WSL distro "${distro}" but is recorded as a Windows-access workspace, ` +
    `so this session runs the host (Windows) environment: commands execute in Windows PowerShell, file access ` +
    `crosses the 9p share, and the distro's Linux toolchain is unavailable. Do not assume Linux commands, paths, ` +
    `or tooling here; using the distro requires opening a new session in this workspace with the WSL preset.`,
  /** `auto-preset`: the session began its first turn before the WSL preset could be selected. */
  hostModeLocked: ({ cwd, distro }: { cwd: string, distro: string }): string =>
    `The workspace "${cwd}" is inside WSL distro "${distro}", but this session became interactive before the WSL ` +
    `preset could be selected, so it keeps the host (Windows) environment: commands execute in Windows PowerShell, ` +
    `file access crosses the 9p share, and the distro's Linux toolchain is unavailable. Do not assume Linux commands, ` +
    `paths, or tooling here; a new session in this workspace adopts the WSL preset.`,
  /** `auto-preset`: the profile composes no WSL preset, so the session keeps the host environment. */
  hostModePresetUnavailable: ({ cwd, distro }: { cwd: string, distro: string }): string =>
    `The workspace "${cwd}" is inside WSL distro "${distro}", but this profile composes no WSL preset, so this ` +
    `session runs the host (Windows) environment: commands execute in Windows PowerShell, file access crosses the ` +
    `9p share, and the distro's Linux toolchain is unavailable. Do not assume Linux commands, paths, or tooling ` +
    `here; the operator can run /wsl-doctor to diagnose the profile.`,

  /** `wsl-status`: the route's method guard. */
  statusMethodNotAllowed: (): string =>
    "Only GET, POST and DELETE are supported",
  /** `wsl-status`: `wsl.exe -l -q` did not answer. */
  statusDistroListFailed: ({ detail }: { detail: string }): string =>
    `Cannot read the distro list: ${detail}`,
  /** `wsl-status`: a repair POST named no distro. */
  statusRepairNeedsDistro: (): string =>
    "Repair requires a distro",
  /** `wsl-status`: the requested name is not in `wsl.exe -l -q`. */
  statusUnknownDistro: ({ distro }: { distro: string }): string =>
    `Unknown distro: ${distro}`,
  /** `wsl-status`: an explicit POST named an unsupported action query parameter. */
  statusUnknownAction: ({ action }: { action: string }): string =>
    `Unknown repair action: ${action}`,
  /** `wsl-open-in-app`: the route's method guard. */
  openInAppPostOnly: (): string =>
    "Only POST is supported",
  /** `wsl-open-in-app`: the route requires a JSON content type. */
  openInAppJsonContentType: (): string =>
    "content-type must be application/json",
  /** `wsl-open-in-app`: the request body did not parse as JSON. */
  openInAppInvalidJson: (): string =>
    "The request body is not valid JSON",
  /** `wsl-open-in-app`: the body parsed but is not an object. */
  openInAppBodyNotObject: (): string =>
    "The request body must be an object",
  /** `wsl-open-in-app`: the body's `path` is not a string. */
  openInAppPathMustBeString: (): string =>
    "path must be a string",
  /** `wsl-open-in-app`: the path is not a WSL UNC workspace. */
  openInAppNotWslWorkspacePath: (): string =>
    "Not a WSL workspace path",
  /** `wsl-open-in-app`: the detached launch failed. */
  openInAppLaunchFailed: (): string =>
    "VS Code failed to launch",
  /** `wsl-open-in-app`: no editor executable could be resolved. */
  openInAppExecutableMissing: (): string =>
    "VS Code was not found; configure executable on the wsl-open-in-app row",
  /** The directory picker's root crumb, shared by every level. */
  pickerWorkspace: (): string =>
    "Workspace",
  /** The directory picker's Windows branch label. */
  pickerWindowsPaths: (): string =>
    "Windows paths",
  /** The directory picker's WSL branch label. */
  pickerWslDistros: (): string =>
    "WSL distros",
  /** `/wsl-doctor`: the usage block a grammar violation settles with. */
  doctorUsage: ({ sections }: { sections: string }): string =>
    `Usage: /wsl-doctor [quick|full|<section>] [--distro <name>]\n` +
    `section ∈ ${sections}; an empty input means quick. Without --distro the distro is inferred from the session's working directory.`,
  /** `/wsl-doctor`: a token that matches no mode, section or distro spelling. */
  doctorUnknownToken: ({ token }: { token: string }): string =>
    `Unrecognized argument: ${token}`,
  /** `/wsl-doctor`: `--distro` was not followed by a name. */
  doctorDistroNeedsName: (): string =>
    "--distro needs a name",
  /** `/wsl-doctor`: the CLI run was cancelled. */
  doctorCliCancelled: (): string =>
    "the doctor CLI was cancelled",
  /** `/wsl-doctor`: the CLI produced no report before the deadline. */
  doctorCliTimeout: ({ seconds }: { seconds: number }): string =>
    `the doctor CLI produced no report within ${seconds} seconds; narrow to one distro with --distro <name>, or retry with quick / <section>`,
  /** `/wsl-doctor`: the CLI exited without a report. `detail` is "" or ": <stderr>". */
  doctorCliNoReport: ({ status, detail }: { status: string, detail: string }): string =>
    `the doctor CLI produced no report (exit ${status})${detail}`,
  /** `/wsl-doctor`: the resolved target is one named distro. */
  doctorTargetDistro: ({ distro }: { distro: string }): string =>
    `distro ${distro}`,
  /** `/wsl-doctor`: no distro resolved, so the CLI's configured target decides. */
  doctorTargetConfigured: (): string =>
    "the configured target (no distro was resolved from the session working directory; auto checks every installed distro)",
  /** `/wsl-doctor`: the CLI run failed; `target` is the localized target phrase. */
  doctorRunFailed: ({ target, message }: { target: string, message: string }): string =>
    `doctor run failed (${target}): ${message}`,
  /** `/wsl-doctor`: the command-plane description. */
  doctorCommandDescription: (): string =>
    "Run the WSL environment doctor (standalone CLI): the report appears here and stays out of the model conversation. No arguments means a quick check.",
  /** `/wsl-doctor`: the input hint under the command name. */
  doctorInputHint: (): string =>
    "[quick|full|<section>] [--distro <name>]",
  /** `wsl_doctor` digest: the verdict line. `verdict` is the report's own `ready`/`blocked`. */
  doctorDigestVerdict: ({ verdict }: { verdict: string }): string =>
    `wsl doctor verdict: ${verdict}`,
  /** `wsl_doctor` digest: the host-wide group heading. */
  doctorDigestHostLabel: (): string =>
    "(host — Windows and global checks)",
  /** `wsl_doctor` digest: the heading for checks the run's scope never executed. */
  doctorDigestNotRunLabel: (): string =>
    "(not run in this scope)",
  /** `wsl_doctor` digest: marks which distro group is the session's own. */
  doctorDigestSessionLabel: ({ name }: { name: string }): string =>
    `${name} (this session's distro)`,
  /** `wsl_doctor` digest: one summary line for the checks the run's scope never executed; `reason` says why (the run's scope profile). */
  doctorDigestSkipRow: ({ n, reason, ids }: { n: number, reason: string, ids: string }): string =>
    `[SKIP] not run in this scope — ${reason} (${n}): ${ids}`,
  /** `wsl_doctor` digest: the scope reason for a quick run's skip line. */
  doctorSkipReasonQuick: (): string =>
    "the quick profile covers the prerequisites and the optional tools only",
  /** `wsl_doctor` digest: the scope reason for a section-filtered run's skip line. */
  doctorSkipReasonSections: ({ sections }: { sections: string }): string =>
    `the run covered only: ${sections}`,
  /** `wsl_doctor` digest: the scope reason when the report recorded none. */
  doctorSkipReasonGeneric: (): string =>
    "no scope recorded for this report",
  /** `wsl_doctor` digest: one line per check a failed prerequisite gated out; `reason` names the blocker. */
  doctorSkipGated: ({ id, reason }: { id: string, reason: string }): string =>
    `[SKIP] ${id} — skipped: ${reason}`,
  /** `wsl_doctor` digest: per-group tallies, one entry per non-zero status. */
  doctorTallyOk: ({ n }: { n: number }): string => `${n} ok`,
  doctorTallyWarn: ({ n }: { n: number }): string => `${n} warn`,
  doctorTallyFail: ({ n }: { n: number }): string => `${n} fail`,
  doctorTallyUnknown: ({ n }: { n: number }): string => `${n} unknown`,
  doctorTallyInfo: ({ n }: { n: number }): string => `${n} info`,
  doctorTallySkipped: ({ n }: { n: number }): string => `${n} skipped`,
  /** `wsl_doctor` digest: the remedy prefix under a failed check. */
  doctorDigestFixPrefix: ({ remedy }: { remedy: string }): string =>
    `        fix: ${remedy}`,
  /** `wsl_doctor` digest: the ready note; the report is not a promise about a call. */
  doctorDigestNoteReady: (): string =>
    "ready covers the checks in this run; it does not promise every command will succeed",
  /** `wsl_doctor` digest: the blocked note (the rerun is the re-verification). */
  doctorDigestNoteBlocked: (): string =>
    "apply each remedy above, then call this tool again — the re-run is the re-verification",
  /** `wsl_doctor` digest: the blocked summary tail; `noneBlocking` is the fixed clause. */
  doctorDigestBlockedTail: ({ blockers, warnings, skipped, note }: { blockers: string, warnings: number, skipped: number, note: string }): string =>
    `blocked by: ${blockers}; ${warnings} warning(s), ${skipped} skipped leg(s) — none blocking; ${note}`,
  /** `wsl-policy`: unsupported HTTP method. */
  policyMethodNotAllowed: (): string =>
    "Only GET and POST are supported on this route",
  /** `wsl-policy`: POST request lacked application/json or failed JSON parsing. */
  policyInvalidJson: (): string =>
    "The request body must be a valid JSON object",
  /** `wsl-policy`: request body exceeded the maximum allowed size. */
  policyPayloadTooLarge: (): string =>
    "The policy request body is too large",
  /** `wsl-policy`: POST save/reset lacked the optimistic-lock expectedRevision. */
  policyRevisionRequired: (): string =>
    "expectedRevision is required; reload the policy before saving",
  /** `wsl-policy`: the patch changed since the client loaded its revision. */
  policyConflict: (): string =>
    "The policy file changed since it was loaded; reload it and try again",
  /** `wsl-policy`: writing the profile patch file failed. */
  policyWriteFailed: ({ detail }: { detail: string }): string =>
    `Failed to update cordis.patch.yml: ${detail}`,
  /** `wsl-policy`: distro cache detection failed. */
  policyDetectFailed: ({ distro, detail }: { distro: string, detail: string }): string =>
    `Failed to probe toolchain caches in "${distro}": ${detail}`,
  /** `wsl-policy`: creating missing writableRoots directories failed. */
  policyMkdirFailed: ({ distro, detail }: { distro: string, detail: string }): string =>
    `Failed to create writableRoots directories in "${distro}": ${detail}`,
};

/** The Chinese catalog; the type keeps every key and parameter in step with `en`. */
const zh: typeof en = {
  sessionScopeNoSystemd: ({ distro }) =>
    `sessionSandbox 需要在 "${distro}" 中以 systemd 作为 PID 1：在 /etc/wsl.conf 中设置 [boot] systemd=true，运行 "wsl --shutdown"，然后重新打开会话。`,
  sessionScopeNoUserManager: ({ distro }) =>
    `sessionSandbox 需要能访问 "${distro}" 中的 systemd 用户管理器：先在发行版中登录一次，或启用 lingering（见下一条拒绝说明）。`,
  sessionScopeNoSystemdRun: ({ distro }) =>
    `sessionSandbox 需要 "${distro}" 中存在 "systemd-run"；该发行版的 systemd 软件包不完整或缺失。`,
  sessionScopeNoLinger: ({ distro }) =>
    `sessionSandbox 需要用户管理器在登录会话结束后继续存活：在 "${distro}" 中运行 "loginctl enable-linger $USER"，然后重试。`,
  sessionScopeUnknownAnswer: ({ distro, answer, errorSuffix }) =>
    `"${distro}" 中的 sessionSandbox 预检应答为 ${answer}${errorSuffix}；参见 docs/adr/0001-session-scoped-sandbox.md。`,
  bwrapMissingGeneric: ({ distro }) =>
    `bwrap 在发行版 "${distro}" 中不可用。请用 "scripts/bootstrap.sh ${distro} --install"（随包提供）安装，` +
    `或用发行版的包管理器安装 "bubblewrap" 软件包。`,
  bwrapMissingFamily: ({ distro, direct }) =>
    `bwrap 在发行版 "${distro}" 中不可用。请用 "scripts/bootstrap.sh ${distro} --install"（随包提供）安装，` +
    `或直接执行：wsl.exe -d ${distro} -u root -- ${direct}`,
  bwrapBroken: ({ distro, output }) =>
    `bwrap 已安装在发行版 "${distro}" 中，但未通过可用性探测：${output}。` +
    `这通常是内核原因（未特权用户命名空间被禁用）或 bwrap 构建不可用，而不是缺少软件包，重新安装不会有帮助。` +
    `请在发行版内检查 \`wsl.exe -d ${distro} --exec bwrap --version\`，或将 wsl-shell 与 wsl-fs 行设为 \`sandbox: false\` 以无隔离运行。`,
  bwrapRuntimeFailure: ({ distro }) =>
    `bwrap 在发行版 "${distro}" 中运行时失败。请在该发行版内检查 \`bwrap --version\`，` +
    `或重新安装："scripts/bootstrap.sh ${distro} --install"。`,
  bwrapProbeFailedSuffix: ({ output }) =>
    `（探测失败输出：${output}）`,
  distroUnavailable: ({ code, distro }) =>
    `wsl.exe 对发行版 "${distro}" 报告了 ${code}：该发行版未安装或未在运行。` +
    `用 \`wsl.exe -d ${distro}\` 启动它，用 \`wsl.exe -l -v\` 检查，或将 \`distro\` 指向另一个发行版。` +
    `这不是沙箱拒绝，放宽权限也不会有帮助。`,
  workdirMissing: ({ missing }) =>
    `wsl.exe 无法进入发行版中的工作目录 "${missing}"，命令改从 "/" 运行。` +
    `请创建该目录，或将 \`cwd\`（或请求的 \`workdir\`）指向一个已存在的目录。`,
  workdirAnotherDistro: ({ workdir, distro }) =>
    `"${workdir}" 指向另一个 WSL 发行版中的工作区，而本 profile 将命令固定在 "${distro}" —— ` +
    `在这里运行会作用于另一台机器的目录树。请在该发行版中打开会话，或将 cwd/workdir 指向本发行版。`,
  policyWorkspaceAnotherDistro: ({ workspace, distro }) =>
    `沙箱策略的工作区 "${workspace}" 属于另一个 WSL 发行版，而本 profile 在 "${distro}" 中运行命令 —— ` +
    `在此处拒绝，以免把该路径当作本发行版的路径绑定为可写。请在工作区所属的发行版中打开会话，或对齐 shell 与工作区配置。`,
  searchProgramMissing: ({ program, distro, detail }) =>
    `无法在发行版 "${distro}" 内启动 ${program}（${detail}）。命令使用 wsl.exe 给出的默认 PATH，因此安装在 ~/.local/bin 下的用户级版本不可见；搜索目录也可能已不存在。` +
    `请用 "scripts/bootstrap.sh ${distro} --install"（随包提供）安装 ripgrep，或使用该发行版自己的包管理器。`,
  searchWorkdirMissing: ({ path }) =>
    `搜索目录 "${path}" 在发行版中不存在。请创建它，或将会话的工作目录指向一个已存在的目录。`,
  searchPathDenied: ({ path }) =>
    `搜索目标 "${path}" 已被 denyReads 对本会话隐藏（操作者的设置）。这不是工作区围栏，放宽权限模式解决不了；请让用户自己执行这一步，或修改 denyReads。`,
  searchPathUnenforceable: ({ path }) =>
    `搜索目标 "${path}" 的写法无法用 denyReads 核对（它离开了工作目录，或含有 ".."、"//"、"." 段）。开启 denyReads 后，请用工作目录内的普通相对路径搜索；要搜索别处，请用命令——命令在沙箱里运行，名单内的路径在那里是隐藏的。`,
  searchDenyUnresolved: ({ distro, detail }) =>
    `搜索被拒绝：无法在发行版 "${distro}" 内核对本次会话的 denyReads（${detail}）。配置了 denyReads 却核对不了，就不能退回到不带检查的搜索；请修复发行版访问，或清空 denyReads。`,
  gitProgramMissing: ({ distro, detail }) =>
    `无法在发行版 "${distro}" 内启动 git（${detail}）。命令使用 wsl.exe 给出的默认 PATH，因此安装在 ~/.local/bin 下的用户级版本不可见；快照目录也可能已不存在。` +
    `请用 "scripts/bootstrap.sh ${distro} --install"（随包提供）安装 git，或使用该发行版自己的包管理器。`,
  gitWorkdirMissing: ({ path }) =>
    `git 快照目录 "${path}" 在发行版中不存在。请创建它，或将会话的工作目录指向一个已存在的目录。`,


  hostModeWindowsAccess: ({ cwd, distro }) =>
    `工作区 "${cwd}" 位于 WSL 发行版 "${distro}" 内，但被记录为 Windows 访问工作区，` +
    `因此本会话运行在宿主（Windows）环境：命令经 PowerShell 执行，文件访问经过 9p 共享，发行版的 Linux 工具链不可用。` +
    `不要在此假设 Linux 命令、路径或工具；如需在发行版内运行，须由操作者以 WSL preset 在本工作区新开会话。`,
  hostModeLocked: ({ cwd, distro }) =>
    `工作区 "${cwd}" 位于 WSL 发行版 "${distro}" 内，但本会话在选中 WSL preset 之前就已开始交互，` +
    `因此保留宿主（Windows）环境：命令经 PowerShell 执行，文件访问经过 9p 共享，发行版的 Linux 工具链不可用。` +
    `不要在此假设 Linux 命令、路径或工具；在本工作区新开的会话会采用 WSL preset。`,
  hostModePresetUnavailable: ({ cwd, distro }) =>
    `工作区 "${cwd}" 位于 WSL 发行版 "${distro}" 内，但本 profile 未装配 WSL preset，` +
    `因此本会话运行在宿主（Windows）环境：命令经 PowerShell 执行，文件访问经过 9p 共享，发行版的 Linux 工具链不可用。` +
    `不要在此假设 Linux 命令、路径或工具；操作者可运行 /wsl-doctor 诊断该 profile。`,

  statusMethodNotAllowed: () =>
    "只支持 GET、POST 与 DELETE",
  statusDistroListFailed: ({ detail }) =>
    `无法读取发行版清单：${detail}`,
  statusRepairNeedsDistro: () =>
    "修复需要指定发行版",
  statusUnknownDistro: ({ distro }) =>
    `未知发行版：${distro}`,
  statusUnknownAction: ({ action }) =>
    `未知修复动作：${action}`,
  openInAppPostOnly: () =>
    "只支持 POST",
  openInAppJsonContentType: () =>
    "content-type 必须是 application/json",
  openInAppInvalidJson: () =>
    "请求体不是合法 JSON",
  openInAppBodyNotObject: () =>
    "请求体必须是对象",
  openInAppPathMustBeString: () =>
    "path 必须是字符串",
  openInAppNotWslWorkspacePath: () =>
    "不是 WSL 工作区路径",
  openInAppLaunchFailed: () =>
    "VS Code 启动失败",
  openInAppExecutableMissing: () =>
    "找不到 VS Code；可在 wsl-open-in-app 行配置 executable",
  pickerWorkspace: () =>
    "工作区",
  pickerWindowsPaths: () =>
    "Windows 路径",
  pickerWslDistros: () =>
    "WSL 发行版",
  doctorUsage: ({ sections }) =>
    `用法：/wsl-doctor [quick|full|<section>] [--distro <名称>]\n` +
    `section ∈ ${sections}；空输入等价 quick。省略 --distro 时用当前会话的工作目录推断 distro。`,
  doctorUnknownToken: ({ token }) =>
    `无法识别的参数：${token}`,
  doctorDistroNeedsName: () =>
    "--distro 需要一个名称",
  doctorCliCancelled: () =>
    "doctor CLI 已取消",
  doctorCliTimeout: ({ seconds }) =>
    `doctor CLI 在 ${seconds} 秒内没有给出报告；用 --distro <名称> 收窄到单个发行版，或改用 quick / <分区> 重试`,
  doctorCliNoReport: ({ status, detail }) =>
    `doctor CLI 未能给出报告（exit ${status}）${detail}`,
  doctorTargetDistro: ({ distro }) =>
    `发行版 ${distro}`,
  doctorTargetConfigured: () =>
    "按配置自动选择目标（未从当前工作目录识别出发行版，auto 模式会检查所有可用 Linux 发行版）",
  doctorRunFailed: ({ target, message }) =>
    `doctor 运行失败（${target}）：${message}`,
  doctorCommandDescription: () =>
    "运行 WSL 环境诊断：直接在此查看结果，不进入模型对话、不消耗 token。不传参数默认运行快速检查。",
  doctorInputHint: () =>
    "[quick|full|<section>] [--distro <名称>]",
  doctorDigestVerdict: ({ verdict }) =>
    `wsl doctor 裁决：${verdict}`,
  doctorDigestHostLabel: () =>
    "（宿主——Windows 与全局检查）",
  doctorDigestNotRunLabel: () =>
    "（本次未运行）",
  doctorDigestSessionLabel: ({ name }) =>
    `${name}（当前会话所在发行版）`,
  doctorDigestSkipRow: ({ n, reason, ids }) =>
    `[SKIP] 本次未运行——${reason}（${n}）：${ids}`,
  doctorSkipReasonQuick: () =>
    "快速检查仅检测首条命令前置项与常用可选工具",
  doctorSkipReasonSections: ({ sections }) =>
    `本次只运行了这些分区：${sections}`,
  doctorSkipReasonGeneric: () =>
    "报告未记录运行范围",
  doctorSkipGated: ({ id, reason }) =>
    `[SKIP] ${id}——被前置阻断：${reason}`,
  doctorTallyOk: ({ n }) => `通过 ${n}`,
  doctorTallyWarn: ({ n }) => `警告 ${n}`,
  doctorTallyFail: ({ n }) => `失败 ${n}`,
  doctorTallyUnknown: ({ n }) => `未知 ${n}`,
  doctorTallyInfo: ({ n }) => `信息 ${n}`,
  doctorTallySkipped: ({ n }) => `跳过 ${n}`,
  doctorDigestFixPrefix: ({ remedy }) =>
    `        修复建议: ${remedy}`,
  doctorDigestNoteReady: () =>
    "ready 只覆盖本次检查涵盖的项目，不代表后续所有命令都不会出错",
  doctorDigestNoteBlocked: () =>
    "请先按上方建议逐项修复，再重新运行诊断（重跑即复核）",
  doctorDigestBlockedTail: ({ blockers, warnings, skipped, note }) =>
    `阻断项：${blockers}；${warnings} 项警告，${skipped} 项已跳过——均不阻断使用；${note}`,
  policyMethodNotAllowed: () =>
    "此路由仅支持 GET 与 POST 请求",
  policyInvalidJson: () =>
    "请求体必须是合法的 JSON 对象",
  policyPayloadTooLarge: () =>
    "策略请求体过大",
  policyRevisionRequired: () =>
    "缺少 expectedRevision；请重新加载策略后再保存",
  policyConflict: () =>
    "策略文件在加载后已被修改，请重新加载后再试",
  policyWriteFailed: ({ detail }) =>
    `更新 cordis.patch.yml 失败：${detail}`,
  policyDetectFailed: ({ distro, detail }) =>
    `在 "${distro}" 中探测工具链缓存失败：${detail}`,
  policyMkdirFailed: ({ distro, detail }) =>
    `在 "${distro}" 中创建可写目录失败：${detail}`,
};

type Catalog = typeof en;
type MessageKey = keyof Catalog;

/** The active language; English until a settings service reports otherwise. */
let current: MessagesLocale = "en";

/**
 * The locale the message builders render in.
 *
 * @returns the active catalog language.
 */
export function messagesLocale(): MessagesLocale {
  return current;
}

/**
 * Force the message language. The wiring calls this from the resolved
 * `locale.preference`; tests call it directly and reset afterwards.
 *
 * @param locale - the language to render in.
 */
export function configureMessagesLocale(locale: MessagesLocale): void {
  current = locale;
}

/**
 * Render one message in the active language, falling back to the English
 * template when the active catalog somehow lacks the key (the catalogs are
 * type-checked against each other, so this guards runtime drift only).
 *
 * The `params` type correlates the parameters with the key: the conditional
 * resolves per call site, so `t("sessionScopeNoLinger", { distro })`
 * typechecks while `t("sessionScopeNoLinger", { missing })` does not. It
 * lives in the JSDoc because a comment between the parameters would have the
 * type-stripping build emit a line with trailing whitespace, which the style
 * gate refuses.
 *
 * @typeParam K - the message key.
 * @param key - the message to render.
 * @param params - the key's parameters, as the template declares them.
 * @returns the rendered message.
 */
export function t<K extends MessageKey>(
  key: K,
  params: Catalog[K] extends (first: infer P) => string ? P : never,
): string {
  // Key and parameter parity between the catalogs is the type system's job
  // (`zh` is `typeof en`), so the lookup needs no runtime fallback.
  const template = current === "zh" ? zh[key] : en[key];
  return (template as (first: typeof params) => string)(params);
}

/**
 * Map one `locale.preference` value onto a catalog language. The app's
 * language ids are BCP 47-style tags (`zh`, `en`, `ja`, …); the plugin ships
 * zh and en, and every other id renders English.
 *
 * @param preference - the stored preference, or anything else when unset.
 * @returns the catalog language the preference selects.
 */
export function resolveMessagesLocale(preference: unknown): MessagesLocale {
  return typeof preference === "string" && /^zh/iu.test(preference) ? "zh" : "en";
}

/** The `settings` service's read surface this module consumes, narrowed locally: the plugin does not peer-depend on `@deepseek-ai/dsh-settings`, so the ambient typings do not carry it. */
type SettingsFormsView = {
  /** Live volatile values keyed by profile entry id. */
  describe: () => Array<{ ns: string, value?: unknown }>;
};

/** The inject scope with the optional `settings` view this module reads through. */
type SettingsScope = Context & {
  /** The host settings service, present when the profile mounts `@deepseek-ai/dsh-settings`. */
  settings?: SettingsFormsView;
};

/**
 * Whether `current` was resolved from a settings service in this process.
 * Every plugin row calls {@link installMessagesLocale}, but all rows render
 * from this module's single catalog: only the first one pays for the
 * `settings.describe()` read, and later rows share its result.
 */
let localeResolved = false;

/** One queued refresh, shared by every row's update listener. */
let localeReadQueued = false;

/** Whether a `settings.describe()` started by this module is on the stack. */
let localeReading = false;

/** Bumped by the test reset so a refresh queued before it is ignored. */
let localeEpoch = 0;

/**
 * Read the stored locale preference through the settings service.
 *
 * @param settings - the injected settings service view.
 */
function readMessagesLocale(settings: SettingsFormsView): void {
  localeReading = true;
  try {
    const row = settings.describe().find((entry) => entry.ns === "locale");
    // The active `locale` entry is described even before the user picks a
    // language in Settings: the row exists with no `preference` field. Treat
    // that — or a blank/non-string preference — like the missing-row
    // provisional case so the OS ICU fallback applies instead of forcing
    // English. An explicit Settings choice still wins over the fallback.
    const preference = (row?.value as { preference?: unknown } | undefined)?.preference;
    const selected = typeof preference === "string" ? preference.trim() : "";
    configureMessagesLocale(
      selected.length > 0 ? resolveMessagesLocale(selected) : hostFallbackLocale(),
    );
    localeResolved = true;
  } catch {
    // A describe failure must never fail a row's load; keep the last language.
  } finally {
    localeReading = false;
  }
}

/**
 * Coalesce a settings update burst into one read after the synchronous emit
 * returns. `settings.describe()` reloads and parses the profile patches on
 * every call, and emits `settings/document-updated` from inside that work;
 * describing synchronously in the listener re-enters the emitter for every
 * row and every changed entry, multiplying the startup cost.
 *
 * @param settings - the injected settings service view.
 */
function queueMessagesLocaleRead(settings: SettingsFormsView): void {
  if (localeReadQueued) return;
  localeReadQueued = true;
  const epoch = localeEpoch;
  queueMicrotask(() => {
    if (epoch !== localeEpoch) return;
    localeReadQueued = false;
    readMessagesLocale(settings);
  });
}

/**
 * Follow the harness locale for the caller's composition. Every row wires its
 * own injection (the shell executor, the fs provider and the preflight all
 * call this), so a hot-reloaded row re-wires too; the redundant reads converge
 * on the same app-wide preference. Only the first row reads the settings on
 * install; later rows reuse the process-wide language, and update bursts are
 * coalesced into a single deferred read.
 *
 * The `settings` service is optional — a profile without it (some CLI
 * compositions) keeps English. When it is present, the preference is read once
 * the service resolves and again when the `locale` entry's
 * `settings/document-updated` event fires, which also covers the `locale` entry
 * activating after this row did. A read that throws keeps the previous
 * language: this is presentation, not gating.
 *
 * A browser whose user never picked a language in Settings has NO persisted
 * `locale.preference` — its Chinese UI came from the navigator's provisional
 * match, which the Host settings never record. The Host still describes the
 * active `locale` entry, with an empty or preference-less value, so both that
 * shape and a missing row fall back to the process's ICU default locale
 * (Electron: the OS UI language): a zh-CN Windows with a provisional-Chinese
 * UI still renders Chinese. An explicit Settings choice always wins over the
 * fallback.
 *
 * @param ctx - the row's composition context.
 */
export function installMessagesLocale(ctx: Context): void {
  // Provisional fallback first: the settings read below is asynchronous (it
  // waits for the injection), and the OS language is the best guess until a
  // stored preference replaces it. After a row resolved the preference, a
  // later row's install must not reset it to the fallback while sharing it.
  if (!localeResolved) configureMessagesLocale(hostFallbackLocale());
  if (typeof ctx.inject !== "function") return;
  ctx.inject(["settings"], (scope) => {
    // Narrow once to the shape this module reads; see `SettingsScope`.
    const view = scope as SettingsScope;
    const settings = view.settings;
    if (settings?.describe === undefined) return;
    if (!localeResolved) readMessagesLocale(settings);
    // The event name lives in the host's own `Events` augmentation, which this
    // plugin's typings do not carry; widen the registration. The harness emits
    // `(namespace, revision)`.
    (view.on as unknown as (event: string, listener: (ns: unknown) => void) => unknown)(
      "settings/document-updated",
      (ns: unknown) => {
        if (ns !== "locale") return;
        // Our own describe emits while it is already computing the fresh row.
        if (localeReading) return;
        queueMessagesLocaleRead(settings);
      },
    );
  });
}

/**
 * Restore English. Tests only: production wiring is process-wide by design.
 */
export function resetMessagesLocaleForTests(): void {
  current = "en";
  localeResolved = false;
  localeReadQueued = false;
  localeEpoch += 1;
}

/**
 * The no-settings fallback: the process's ICU default locale, which in the
 * desktop app follows the OS UI language (a zh-CN Windows yields `zh-CN`).
 * Under Node's small-icu builds this is `en-US`, which maps to English — the
 * previous default. Exported for tests.
 *
 * @returns {"en" | "zh"} the language the OS-level locale selects.
 */
export function hostFallbackLocale(): MessagesLocale {
  try {
    return localeFromTag(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return "en";
  }
}

/**
 * Map one BCP 47-style tag onto a catalog language: `zh*` renders Chinese,
 * everything else English.
 *
 * @param tag - the locale tag (may be empty).
 * @returns {"en" | "zh"} the catalog language the tag selects.
 */
function localeFromTag(tag: string): MessagesLocale {
  return /^zh/iu.test(tag) ? "zh" : "en";
}
