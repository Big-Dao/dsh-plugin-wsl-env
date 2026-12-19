# Pain journal — the value-signal log

Status: living log, started 2026-11-06.
Rule: one line per incident, at the moment it happens. A pain that recurs is a
feature candidate; a pain seen once is noise. No solution proposals in the log
— solutions are decided at triage, not at capture.

## Format

```
- YYYY-MM-DD | surface (shell/fs/search/git/terminal/picker/@/GUI/install) | what happened | seconds or minutes lost | recurs? (count)
```

## Log

- 2026-11-06 | session | long agent tasks are hostage to the desktop window:
  the maintainer wants "close the UI, the agent keeps working; reopen and
  reattach". **Measured the same day (two-probe experiment):** window close
  keeps everything alive (tray-resident process, Host, distro children — a
  setsid-detached distro process survived the whole cycle); the kill lands at
  **reopen**, when the session is re-adopted: the session's managed background
  jobs take SIGTERM at reattach (17:40:58 kill vs ~17:41:00 reopen; the
  detached control kept running). Verdict: upstream session-adoption bug —
  jobs are designed to outlive turns but die at reattach, contradicting the
  app's own "running tasks will not be interrupted" promise. Owner: upstream.
  Plugin innocent (transport chain survived). | each killed task: lost work |
  recurs: every task in flight at reopen
- 2026-11-06 | @ | triage observation, not an incident: `@` completion latency
- 2026-11-06 | @ | triage observation, not an incident: `@` completion latency
  is acceptable in real use — the human scanning the candidate list dominates
  the 9p walk (84.7 ms vs 1.5 ms). Recorded as the counter-example that killed
  the "per-file watch events" and "seam push" candidates.
- 2026-11-10 | shell | the default `workspace-write` sandbox refuses the
  package-manager caches under `$HOME`: `npm install` of an uncached package
  (`EROFS` on `~/.npm/_cacache`), `pnpm add is-number@6.0.0` (`ERR_PNPM_EROFS`
  on `~/.local/share/pnpm/store`), and `cargo fetch` of an uncached crate
  (`~/.cargo/registry/cache`) all fail. The quickstart's `pnpm install` recipe
  therefore fails for a dependency the store does not already hold. A retry
  under `danger-full-access` works; a per-command `--cache /tmp/...` works for
  npm. The sandbox-policy context advertises extra writable directories, but
  the WSL route drops them before the bwrap profile is built. | per install:
  one escalation approval plus a lost sandbox, or the task fails | recurs:
  every new dependency
- 2026-12-06 | doctor/network | a community member posted three WSL traps with
  real-machine numbers on upstream discussion #11251 (thirteen days with no
  reply; the closing line addresses this plugin's users): (1) WSL generates
  `/etc/hosts` from the Windows one by default, so a hosts-based DNS redirect
  (proxy clients, accelerators, hosts-based MITM) points the distro at itself —
  `getent hosts github.com` answers `127.0.0.1` and `git clone` fails on port
  443 while everything else resolves; (2) with `networkingMode=mirrored` and a
  VPN virtual adapter present the distro came up with no route at all —
  `ping <gateway>` 100% loss, every `curl` `000`, Windows itself online; ending
  the distro does not help because the mode is read at VM start; (3) `/dev/dxg`
  exists and `/dev/dri` does not, so NVENC/NVDEC work and VAAPI cannot. The
  symptom reaches the plugin first: a sandboxed agent reports "the network is
  down" when only DNS is redirected or the mode is wrong. | not quantified by
  the reporter: one misdiagnosis session per machine | recurs: every command
  on such a machine (1 report)

## Triage — the three questions

A candidate leaves this log only by answering all three, with evidence:

1. **谁在痛？** A user, the maintainer in real use, or only the roadmap's
   inferred gap? (The last one is not a pain.)
2. **痛的量级相对人的时间尺度是多少？** Seconds against a build, or against a
   keystroke? The @ triage is the model: a 56× machine ratio vanished against
   human list-scanning time.
3. **不做会怎样？** If "nothing observable", that IS the answer.

The same questions rank candidates: the one with the most human-time lost per
week wins the next feature slot. Internal quality work (refactors, coverage)
does not enter this queue — it has its own budget and never competes with a
logged pain.

## Triaged candidates (with evidence)

| Candidate | Triaged | Q1 who hurts | Q2 magnitude | Q3 cost of not doing | Verdict |
|---|---|---|---|---|---|
| The doctor names a redirected first-run name and the mirrored-with-VPN class | 2026-12-19 | A real user, with numbers (the 2026-12-06 report). `distro.dns` answers "offline, or the resolver is broken" for both faults, and its remedy points at WSL DNS tunneling notes that `docs/CONFIGURATION.md` does not carry | One misdiagnosis session per machine, minutes to hours; the doctor is the surface a setup report is required to paste | The sandbox is blamed for a WSL-level fault, and the setup report cannot say so | **Accepted (S).** Judge the probe answers by address class (loopback) rather than read `/etc/hosts`: under `networkingMode=mirrored` a Windows hosts override acts through the host resolver and never reaches the distro's file (measured 2026-12-19 — the distro resolved an overridden public name to the Windows hosts address while its `/etc/hosts` carried no trace of it). Make the remedy follow `.wslconfig`'s `networkingMode`, and write the missing configuration note |
| GPU inside a confined command | 2026-12-19 | Nobody has reported it yet — the report's third trap measured the host side | Whole-feature absence, measured 2026-12-19: `--dev /dev` gives a confined command a minimal `/dev`, and `/dev/dxg` and `/dev/dri` are not in it, so CUDA, NVENC/NVDEC and VAAPI cannot run under `read-only` / `workspace-write` while `/usr/lib/wsl/lib` stays readable | Users widen the session to `danger-full-access` and lose the sandbox | **Document now, grant later.** A LIMITATIONS entry, Chinese first; an opt-in device grant is a new configuration key and waits for a pain logged from inside the sandbox |

## Killed / shelved candidates (with reasons, so nothing is re-litigated)

| Candidate | Date | Reason | Reopen trigger |
|---|---|---|---|
| Per-file watch events | 2026-11-06 | fs.watch callback has no payload; the only consumer stats the target once per invalidation (2.7 ms p95). Source audit, promotion-map.md §5 + appendix B | upstream adds an event payload to the fs.watch contract |
| `@` seam active upstream push | 2026-11-06 | maintainer observation: latency acceptable, human is the bottleneck (UPSTREAM-FILE-REFERENCE-SEAM.md) | a logged pain names `@`; or the canary reports the seam landed (then it is a wire-up, not a push) |
| Clean-machine first-run timing | 2026-11-06 | execution conditions absent on this machine (configured environment, single distro); measurement, not a feature | a resettable clean Windows+WSL environment, or the 1.0 release pre-gate |
