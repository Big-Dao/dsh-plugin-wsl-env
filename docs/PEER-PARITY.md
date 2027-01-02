# Peer parity — the fsio replication, verified

The agent substrate's text mechanics (`lib/fsio-text.js`) and its provider
orchestration messages (`lib/fs-substrate.js`, `lib/fsio-agent.js`) are a
deliberate replica of the pinned peer's fsio module, so the model reads the
same refusal dialect on both substrates. Both the **read path** and the
**edit path** held end to end against `dsh-fs-local@0.2.3-alpha.4`. This
file records the verification against the real peers. The dev pins moved to
`0.3.0-rc.1` on 2026-12-13; the bump notes below record what was compared
against each line and what was not.

- Peers: `@deepseek-ai/dsh-fs-local@0.2.3-alpha.4` and
  `@deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4` (the versions the
  devDependencies pinned when this walk ran; the pins moved to
  `0.3.0-alpha.1` on 2026-12-12 — see the bump note below — and since alpha.4
  the shared file-operation rules live in the latter), plus
  `@deepseek-ai/dsh-fs@0.2.3-alpha.4` for the `FsVersion`
  brand the local package imports. The peer range floor was
  `>=0.2.3-alpha.3` when this walk ran (verified against the alpha.3 line on
  2026-12-01, with no string or behavior difference to alpha.4 — see the
  re-walks below); it moved to `>=0.3.0-rc.1` on 2026-12-13 with the
  `engines.dsh` bump, while the comparisons below stay anchored to the pinned
  lines named here. Divergence 2 is
  measured against a third peer, `@deepseek-ai/dsh-bash-local@0.2.3-alpha.4` —
  the shell executor carries the collect-budget/spill machinery; `spill` and
  `maxSpillBytes` do not appear in `dsh-fs-local` at all.
- The `0.2.2-rc.2` move shrinks `dsh-fs-local`'s shipped `lib/index.js` from
  1048 to 1035 lines: the local peer now routes permission/IO faults through
  `fsErrorFromErrno` (imported from `dsh-fs`) instead of its own
  `listingIoError`/pass-through arms. Every replicated string survived verbatim;
  the fsio **read path** holds end to end and the **edit path** carries the same
  two declared divergences, listed at the end. The `FS_ERROR_CODES` export with
  `FS_PATCH_MISMATCH`/`FS_SAME_TARGET` remains. The plugin serves those
  operations for real over protocol v7 — see the new-peer-operations section
  at the end. The references below were re-walked on 2026-11-12.
  `dsh-bash-local@0.2.2-rc.5`'s `lib/index.js` is byte-identical to
  `0.2.1-rc.3`'s, `0.2.2-rc.1`'s and `0.2.2-rc.2`'s, so its references stand.
  `dsh-fs@0.2.2-rc.5` still has no `./invariant` export subpath; this
  plugin imports neither it nor `dsh-invariants`. The `0.2.2-rc.5` move
  (2026-11-30) leaves all three peers' shipped `lib/index.js` byte-identical
  to `0.2.2-rc.2`'s, re-packed and diffed (1035/147/332 lines), so the table
  below stands unchanged, line numbers and strings alike.
- The `0.2.3-alpha.3` re-walk (2026-12-01) re-anchored every line reference
  below: `dsh-fs-local` grew 1035 → 1050 lines (the `writeBytes` override and
  the bytes-aware `writeFileAtomic`), `dsh-fs` 147 → 166 (the `writeBytes`
  base with its default `FS_IO_ERROR` rejection, `FsWriteBytesOutcome`),
  `dsh-bash-local` stays 332 lines with the spill anchors (`:30`, `:110`)
  unchanged. Every replicated string survived verbatim; the read/edit split
  and the declared divergences stand.
- The `0.2.3-alpha.4` devDependencies bump (2026-12-06): `devDependencies`
  updated to `@deepseek-ai/dsh-*@0.2.3-alpha.4`, `cordis@4.2.0-alpha.3`,
  `schemastery@3.20.0-alpha.3` (while keeping `peerDependencies` floor
  `>=0.2.3-alpha.3` for dual compatibility). `dsh-fs-local@0.2.3-alpha.4`
  delegates text mechanics to `@deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4`
  (`lib/index.js` 400 lines; `dsh-fs` 166 lines; `dsh-bash-local` 332 lines);
  the preset snapshot matches `dsh-0.2.3-alpha.4` with zero diff and all
  fsio/sandbox/environment tests pass against `0.2.3-alpha.4`. The full table
  re-walk of 2026-12-07 is recorded in the `0.2.3-alpha.4` re-walk section
  below; every line reference now anchors to `dsh-util-file-operations`
  (794 lines) unless a row names another file.
- What "not imported" means: the peer's **fsio module** is not reachable from
  the package's exports, so `lib/fsio-text.js` reimplements it and imports
  nothing from it (the export is proposed in `docs/UPSTREAM-FSIO-EXPORT.md`).
  The peer **packages** are ordinary build-time imports that stay in the
  shipped artifact — `lib/fs-routing.js` and `lib/wsl-filesystem.js` both
  import `LocalFileSystem` from `@deepseek-ai/dsh-fs-local`, and
  `lib/wsl-filesystem.js` also imports `FsError` from `@deepseek-ai/dsh-fs`.
  Neither dependency is removable.
- Method: `npm pack` both pins, confirm the bytes, extract, and compare the
  shipped `lib/index.js` (unminified ESM) function-by-function and
  string-by-string against this repository.

```sh
mkdir -p /tmp/peer-audit && cd /tmp/peer-audit
npm pack @deepseek-ai/dsh-fs-local@0.2.3-alpha.4 @deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4 @deepseek-ai/dsh-fs@0.2.3-alpha.4 @deepseek-ai/dsh-bash-local@0.2.3-alpha.4 --pack-destination .
openssl dgst -sha512 -binary deepseek-ai-dsh-util-file-operations-0.2.3-alpha.4.tgz | base64 -w0
tar xzf deepseek-ai-dsh-util-file-operations-0.2.3-alpha.4.tgz   # -> package/lib/index.js
wc -l package/lib/index.js                        # expect 794 (dsh-fs-local: 400)
```

The tarballs this audit compared, by content — the same values
`npm view <pkg>@0.2.3-alpha.4 dist.integrity` reports (recorded
2026-12-07 from `pnpm-lock.yaml`; the alpha.3 values are in git history):

```
@deepseek-ai/dsh-fs-local@0.2.3-alpha.4              sha512-LczWqko5DAp44kaxSgQRhbryYl9WmN1j6BVgu/Y7FnLLkFLWXdmh57wnezCei1ulPt6pcEVCPxDKnBC9zO0D5Q==
@deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4  sha512-2dIDIrBm0N6rdn0MSRUwARoNm2IN8VIx1OjKajQ6JAjsuDinMGCvwDp2TEiMqdSpVIV8HLrUH9v1Bf1ir0NHfA==
@deepseek-ai/dsh-fs@0.2.3-alpha.4                    sha512-6X9NltX0ONbQwvnt0ajDfpASCxhIg9zMvSdros8I+NSXmWqanEtpH3EY3/hS7LWWKZb1t5Vg80Wu2T3Aqa6V8g==
@deepseek-ai/dsh-bash-local@0.2.3-alpha.4            sha512-AzQWpOUmPX/LZdcTKuzyp2tzocqRRRdgT4Xy9ddsGKKK81wXyvmOkf1NF7Gwumnmz25h6TV2QSjYNDWikh5gRw==
```

Each row of the table below names the peer's `lib/index.js` line and the
literal both sides must produce. Verified 2026-10-03; the read/edit split
re-verified 2026-10-06; the whole table re-checked against `0.2.1-rc.2`,
2026-10-17, against `0.2.1-rc.3`, 2026-10-26, against `0.2.2-rc.1`,
2026-11-05, against `0.2.2-rc.2`, 2026-11-12 (line numbers shifted; strings
identical), and against `0.2.2-rc.5`, 2026-11-30 (byte-identical to rc.2; the
table stands unchanged), against `0.2.3-alpha.3`, 2026-12-01 (line
numbers re-anchored; strings identical), and against `0.2.3-alpha.4`,
2026-12-07 (rules moved to `dsh-util-file-operations`; line numbers
re-anchored; strings identical).

## Verdict

**Both the read path and the edit path are faithful to `@deepseek-ai/dsh-fs-local@0.2.3-alpha.4` (rules in `@deepseek-ai/dsh-util-file-operations@0.2.3-alpha.4`).**
Every load-bearing line of the read path, edit path, and `FS_PERMISSION_DENIED`
mapping matches the peer's shipped code; the earlier behavioral divergences (#4,
#5, #8) were closed and pinned by `test/fsio-agent.test.mjs` and
`test/fs-substrate.test.mjs`. The remaining entries below are structural or
protocol-layer differences (version re-verification, collect budget flags,
agent transport, directory fsync, frame validation).

## Verified identical (except where marked)

| Item | Evidence (`dsh-util-file-operations@0.2.3-alpha.4` `lib/index.js`) | Ours |
|---|---|---|
| `normalizeLineEndings` | `:87` `text.replaceAll("\r\n", "\n")` | identical |
| `detectLineEndings` | `:88`-`:92` 4096-char sample; `crlf > lf - crlf` (`:91`) | identical |
| `restoreLineEndings` | `:93` LF unchanged; CRLF re-normalizes then `\n` → `\r\n` | identical (`replaceAll` vs `split/join` — equivalent) |
| occurrence counting | `:206` non-overlapping left-to-right (`indexOf` stepping by needle length) | `split(needle).length - 1` — equivalent |
| `applyLiteralEdit` | `:202` (`literalEdit`) empty needle, not-found, and ambiguous refusals; single-pass `split/join` without rescanning | identical |
| edit refusal strings | `:204`, `:207`, `:208` — `old_string must be a non-empty string` (`FS_EDIT_NOT_FOUND`); ``old_string was not found in "${displayPath}"``; ``old_string matched ${n} times in "${displayPath}"; provide a more specific old_string or set replace_all to true`` (`FS_AMBIGUOUS_EDIT`) | identical |
| invalid UTF-8, read & edit paths | `:102` (decode), `:450` (streamed) — ``cannot ${verb} "${displayPath}": invalid UTF-8 text`` (`FS_NOT_TEXT`), verb `read` / `edit` | identical (`readWholeText` uses `read`, `readForEdit` uses `edit`) |
| binary detection, read & edit paths | `:96`/`:106`/`:128` (8192-byte sample on read); `:128`/`:144` (full-buffer NUL check on edit via `readForEdit`) — ``cannot ${verb} "${displayPath}": binary file`` (`FS_NOT_TEXT`) | identical — read accepts NUL at offset 8500; `readForEdit` scans the whole buffer and rejects it with `cannot edit` |
| size caps | `:455`, `:477` — ``cannot read "${displayPath}": ${size} bytes exceeds the ${maxBytes}-byte limit`` and ``content exceeds the ${maxBytes}-byte limit`` (`FS_TOO_LARGE`) | identical |
| `writeText` guards | `:75`, `:77`-`:79` — not-regular (`FS_NOT_REGULAR_FILE`), `file no longer exists` / `file changed since it was read` (`FS_STALE_VERSION`) via `writeTarget` at `:73-81` (create race `:229`), ``cannot overwrite existing "${displayPath}" without reading it first`` (`FS_NOT_OBSERVED`) | identical |
| `editText` guards — not-regular and stale version | `:69`, `:70` — ``cannot edit "${displayPath}": not a regular file`` (`FS_NOT_REGULAR_FILE`); `file changed since it was read` (`FS_STALE_VERSION`) when the expected version differs (`requireFile` at `:66-72`, called from `edit` `:499`) | identical |
| `editText` guards — missing file | `:68` — one refusal for every caller (`requireFile`, also `load` `:513`, `store` `:523`, `delete` `:529`, `move` `:540`): `file changed since it was read` (`FS_STALE_VERSION`), with or without an expected version | identical (`FS_STALE_VERSION` with `file changed since it was read`) |
| `listDir` refusal | `:391`-`:392` — ``cannot list "${displayPath}": not a directory`` (`FS_NOT_DIRECTORY`) | identical |
| diff-basis gate | `:489` — `existing !== null && typeof content === "string" && Buffer.byteLength(content, "utf8") < basisMaxBytes` — keyed on the NEW content's size, `null` above the cap (the move path inherits the same keying at `:544`) | identical — the gate's new-size keying is inherited by design, not a divergence |
| outcome shapes | `:492`, `:552` — `operation: "update" \| "create"`, the `missing:${path}` sentinel version (`:85`), `before`/`after` (`:494`, `:507-508`, `:775-776`) | identical |
| version join | `:44` — `` `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` `` (branded by `dsh-fs`'s `FsVersion`) | `versionOf` — identical shape |

## Deliberate divergences (declared, not drift)

1. **Distro-side version re-verification.** A `replace` write carrying an
   expected version is re-checked by the agent against a fresh stat one
   syscall before the rename (`FS_STALE_VERSION` on mismatch). The peer's
   check-then-write window stops at the host; ours narrows to kernel-adjacent.
2. **Per-stream truncation flags.** The EXEC frame carries an output budget;
   the RES line reports which streams the agent cut, surfaced as honest
   `truncated` flags. The collect-budget/spill machinery of the shell peer,
   `@deepseek-ai/dsh-bash-local@0.2.3-alpha.4` (`lib/index.js:31`, `:110`), is the
   spill-file path we deliberately do not run.
3. **The transport around the ops** (ACK, KILL, the confined resident) is
   protocol this package owns; the peer has no agent.
4. **The edit path's read dialect (closed).** Previously `readForEdit` delegated
   to `readWholeText`. `readForEdit` (`src/fsio-agent.ts`) now reads raw bytes
   with verb `"edit"`, scans the full buffer (`raw.includes(0)`) for NUL bytes,
   and decodes via `decodeUtf8(raw, "edit", target.displayPath)`, matching
   `dsh-util-file-operations@0.2.3-alpha.4` (`lib/index.js:127-130`, `:143-149`) on both `readForEdit`
   and `patchText`. Pinned by `test/fsio-agent.test.mjs`.
5. **`editText` on a missing file (closed).** `src/fs-substrate.ts` (`editText`)
   now throws `FS_STALE_VERSION` (`cannot edit "${displayPath}": file changed since it was read`)
   whenever `!existing`, matching `dsh-util-file-operations@0.2.3-alpha.4`
   (`lib/index.js:68`, `:499`) and sibling `patchText`. Pinned by
   `test/fs-substrate.test.mjs`.
6. **Publication durability (shell and native agents).** After a publish
   rename/hard-link (`write` or `move`), and after an unlink (`delete`), both
   the shell agent (`sync -d`, best effort) and the native agent (`sync_dir` in
   `agent/native/crate/src/main.rs`, plus `sync_all` on cross-device `move`
   staging) fsync the containing directory best effort so a power loss cannot
   lose a directory entry whose file contents already survived. The peer's
   publication makes no directory-fsync promise. Filesystems that refuse a
   directory fsync (and `sync` builds without `-d`) degrade silently to the
   peer's promise.

7. **Frame-validation hardening (shell and native agents).** Both the shell
   agent and the native agent (`agent/native/crate/src/main.rs`) validate
   numeric frame bounds on `fs_read` (`offset`/`max`), where a malformed or
   non-positive window is refused with `protocol` rather than answered as an
   empty slice. The shell agent also validates EXEC/FS `timeout_s` and `nargs`.
   The host always sends numerics, so this is drift-hardening at the trust
   boundary, not a behavioral change for any caller.

8. **Permission classification on the distro path (closed).** `REASON_CODES.perm`
   in `src/fsio-agent.ts` now maps ordinary distro permission refusals
   (`EACCES`/`EPERM`) to `FS_PERMISSION_DENIED`, aligning the error code with
   `dsh-fs-local`'s `fsErrorFromErrno` (`:8`, `:168`, `:201`, `:244`) and
    `dsh-util-file-operations`'s `classify` (`:30-37`) while preserving `FS_SANDBOX_DENIED`
   for kernel read-only-bind (`read-only file system`) refusals on mutations.
   Pinned by `test/fsio-agent.test.mjs`.

## The peer's 0.2.2 operations: implemented over protocol v7

The `0.2.2` line added three operations to the peer's `FileSystem` base —
`patchText` (hunks via `@deepseek-ai/dsh-fs-patch`, refusal
`FS_PATCH_MISMATCH`), `deleteFile`, and `moveFile` (same-target refusal
`FS_SAME_TARGET`). 0.18.0 shipped them as an honest refusal (an inherited
host call would touch the wrong filesystem); protocol v7
([AGENT-PROTOCOL-V7.md](AGENT-PROTOCOL-V7.md)) now serves them for real:

- **`delete` / `move`** ride two new FS ops in both agent implementations,
  with the peer's guard dialects (source `requireFile`, destination
  `writeTarget`, version re-verification distro-side before the destructive
  step, staging + atomic/no-replace publication, the two-effect
  `sourceDeleted: false` outcome).
- **`patchText`** has no frame on purpose: hunks are applied in-process by
  the peer's own `applyHunks` (`@deepseek-ai/dsh-fs-patch` is now a peer
  dependency), so the mismatch dialect is the peer's byte-for-byte, then the
  result publishes through the same guarded atomic write an edit takes.
- **Structured FS errors**: failed FS ops answer with `FSERR|id|reason|b64`
  instead of the legacy stderr sniffing notation.
- **Batched FS frames** (`FSB`): one round trip for the GUI preview's
  stat+list+read shape; `readWholeText` and `listChildren` use it when the
  resident advertises `batch`. Benchmark: `test/probe/gui-preview-batch.sh`.
- **Negotiation**: the host accepts protocol-7 agents only.
- **`writeBytes` (alpha.3, 2026-12-01)**: the base's exact-byte write
  (`0808eb8248`) is served host-side over the SAME write op — the frame's
  base64 payload already goes straight to `base64 -d`, so no protocol,
  agent, or native-binary change was needed. The substrate mirrors the
  peer's forwarded guards with no decoding, no diff basis, and no
  line-ending normalization; the outcome is the peer's
  `{operation, version}` (`FsWriteBytesOutcome` dropped the draft `bytes`
  field before release). Pinned by `test/fs-substrate.test.mjs` (NUL/high
  bytes round trip, guards) and `test/composition.test.mjs` (routing).

Pinned by `test/fs-substrate.test.mjs` (patch/delete/move over the live v7
script), `test/composition.test.mjs` (routing forwards the three ops),
`agent/native/crate/test.mjs` (both agents: batch, delete, move, capabilities)
and `test/agent-protocol.test.mjs` (HELLO caps, FSERR, FSB encoding).
Divergence 4's binary/UTF-8 dialect note now also covers the patch path, which
re-reads through `readForEdit`.

## The check that reports this set

`peers.versions` names the versions the plugin is loaded against, which is not
always what a native lookup beside the runtime mirror finds. The host's profile
resolution projects this package's declared peers onto the installation's single
copies (a linked plugin's own `node_modules` is the input, not the answer), and
the in-app doctor spawners pass that resolved map to the CLI in
`DSH_WSL_DOCTOR_PEERS`; the variable's presence is authoritative even when the
map is partial or empty, so a peer the host could not resolve is unchecked
rather than looked up beside the mirror. The standalone CLI has no projection,
so it counts only a copy at the plugin's own peer position and reports every
other peer as unchecked instead of failing it — a stale `node_modules` above the
mirror (the previous harness installation's tree, for example) is not this
plugin's peer set. The versions above remain the ones the
standalone `pnpm run doctor` reports from this checkout's pinned dev set.

## 0.2.3-alpha.3 re-walk (2026-12-01)

The peer floor and dev pins moved to the `0.2.3-alpha.3` line on
2026-12-01 (`docs/PEER-ALPHA-0.2.3.zh.md`, archived in git history);
the full re-walk ran the same day (plan W8). The three alpha.3 tarballs
were packed, their sha512 checked against `npm view dist.integrity`
(values above), and every table row re-anchored against the shipped
`lib/index.js` — the strings are identical, the line numbers shifted as
tabulated. The alpha.3 fsio change (`0808eb8248`) widens `writeFileAtomic`
to `string | Uint8Array`; the text path still names `utf8`, so the
replicated text mechanics are untouched. The `FileSystem` base gained
`writeBytes` with a default `FS_IO_ERROR` rejection ("This filesystem
provider cannot write bytes.", `@deepseek-ai/dsh-fs@0.2.3-alpha.3`
`lib/index.js:162`), which `fs-local` overrides (`:922`) and this plugin's
WSL providers serve since 2026-12-01 (plan W3). Divergences 4, 5, and 8
were re-verified against the alpha.3 bytes (`readForEdit` `:652`/`:656`,
`editText` missing-file `:939`, `fsErrorFromErrno` import `:8`); the
earlier spot-check delta this section replaces is superseded.

## 0.2.3-alpha.4 re-walk (2026-12-07)

The dev pins sit on `0.2.3-alpha.4` (peer floor unchanged at
`>=0.2.3-alpha.3`). The four tarballs' integrity values are recorded above
(from `pnpm-lock.yaml`) and the installed `lib/index.js` files were read
against every table row. `dsh-fs-local` shrank to 400 lines: the shared file
operations moved into `@deepseek-ai/dsh-util-file-operations` (794 lines),
while `dsh-fs-local` keeps the local lock ordering, the windowed/streamed reads
(`readByteWindow` `:182`, `streamWholeText` `:213`), the Win32 replace hooks
and the self-move guard (`:395`). `dsh-fs` stays at 166 lines (`writeBytes`
base rejection `:162`) and `dsh-bash-local` at 332 lines (spill anchors `:31`,
`:110`). Every replicated string, guard and declared divergence survived
verbatim; only the line anchors and the file that owns them moved. No source
change was needed.

## 0.3.0-alpha.1 pin bump (2026-12-12)

The dev pins moved to `0.3.0-alpha.1` with the environment-provider migration
(`@deepseek-ai/dsh-environment` → `@deepseek-ai/dsh-exec-host`); the peer
range floor stays `>=0.2.3-alpha.3`. The four packages above were diffed
between `dsh-v0.2.3-alpha.4` and `dsh-v0.3.0-alpha.1`:

- `dsh-fs-local`: `src/` is unchanged, so the local lock ordering, the
  windowed/streamed reads, the Win32 replace hooks and the self-move guard are
  byte-identical and every replicated string still holds.
- `dsh-util-file-operations`: adds the `readRegular` operation (compound
  resolve, stat and bounded UTF-8 read) and renames `ctx.environments` to
  `ctx.execHosts` in comments. It is additive: `readRegular` is not on the
  `FileSystem` seam yet and no shipped consumer calls it, while `text`,
  `bytes`, `edit` and the `FS_*` dialect are untouched, so the replica
  (`lib/fsio-text.js`) still matches.
- `dsh-fs`: comment-only wording (`environment` → `execution host`) plus
  `HarnessError` now imported from `@deepseek-ai/dsh-error` instead of
  `@deepseek-ai/dsh-llm`; `writeBytes`, `FS_ERROR_CODES` and `FsVersion`
  stand.
- `dsh-bash-local`: `LocalBashExecutor` now reports a `program`
  (`{ dialect: 'bash', executable: 'bash' }`) and spawns through it; the
  collect-budget/spill anchors named above are unchanged, and the plugin's
  `WslShellExecutor` inherits both.

The table's line anchors were not re-walked against the new tarballs; the
string and divergence assertions that pin the replica
(`test/fs-substrate.test.mjs`, `test/fsio-agent.test.mjs`) pass on the bumped
pins.

## 0.3.0-rc.1 pin bump (2026-12-13)

The dev pins, peer floors and `engines.dsh` moved to `0.3.0-rc.1`. The line
between `dsh-v0.3.0-alpha.1` and `dsh-v0.3.0-rc.1` is 21 commits; every
package this replica depends on is source-identical:

- `dsh-fs-local`, `dsh-util-file-operations`, `dsh-fs-patch`, `dsh-fs`,
  `dsh-bash-local`, `dsh-shell`, `dsh-subprocess*`, `dsh-sandbox*` and
  `dsh-exec-host` have zero `src/` changes between the two tags; only their
  `package.json` versions moved.
- `packages/bundle/base/cordis.patch.yml`, `packages/bundle/web-app/cordis.patch.yml`
  and `packages/bundle/web-app/presets/standard.patch.yml` are byte-identical,
  so `preset-wsl` needed no regeneration; the snapshot was renamed to
  `test/fixtures/standard.patch.dsh-0.3.0-rc.1.yml` (since replaced; see the rc.2 bump below).
- The user-visible changes are outside these seams: the
  `@deepseek-ai/dsh-client-ui-rewind` bundle and `ctx.rewind` were removed
  (audited in `REVIEWED_UPGRADE_GUIDES`), `ui-session-panel` gained the
  `conversation.session.panel.activity.item.actions` slot (additive; this
  plugin uses none of the session-panel activity slots), and the vendors
  published stable `cordis@4.2.0` / `schemastery@3.20.0` with no source diff
  from the `alpha.4` builds.

No `src/` adaptation was required; the change is the pin/floor move plus the
refreshed snapshot, and `test/fsio-parity.test.mjs` now runs against the
`0.3.0-rc.1` tarballs.

The manifest floor stays `>=0.3.0-rc.1`. The same contract check passes against
a `dsh-v0.3.0-alpha.1` tree, and the seam sources are identical between the two
tags, so the code is source-compatible with alpha.1; the floor is narrower on
purpose because rc.1 is the official tested line. Lowering it would mean
`engines.dsh` and the `dsh-*` peers back to `>=0.3.0-alpha.1`, the vendor peer
ranges back to `^4.2.0-alpha.2` / `^3.20.0-alpha.2`, and an alpha.1 CI matrix;
without that matrix the manifest would advertise an untested install target.

## 0.3.0-rc.2 pin bump (2026-12-16)

The dev pins and the `pnpm-workspace.yaml` override list moved to
`0.3.0-rc.2`; the peer floors and `engines.dsh` stay at `>=0.3.0-rc.1`. The
line between `dsh-v0.3.0-rc.1` and `dsh-v0.3.0-rc.2` is 68 commits, almost
all of them the Computer Use packages leaving the experimental group and the
`.agents/notes` archive move. What the plugin reads is unchanged:

- `dsh-bash-local`, `dsh-fs-local`, `dsh-fs-patch`, `dsh-fs`,
  `dsh-subprocess*`, `dsh-sandbox*`, `dsh-file-reference*`,
  `dsh-host-directory-picker`, `dsh-skill-filesystem` and `dsh-llm` have
  zero `src/` changes between the two tags; only their `package.json`
  versions moved. `dsh-tools/src/contracts.ts` and
  `dsh-subprocess-local/src/index.ts` each rename one comment link, and
  `dsh-exec-host/lib/daemon.js` changes its banner version only (protocol
  1.0, capabilities `[]`, the same node range).
- The seams `check:upstream` audits all stand on an rc.2 tree: the
  `spawnSpec` seam is private at arity 4, `fs-local/fsio.ts` still exports
  the four mirrored helpers, the nine `host: 'bound'` tools still declare
  it, the `/api` fetch route still dispatches by method membership, and the
  composition produces no warning.
- `packages/bundle/web-app/presets/standard.patch.yml` is byte-identical to
  the rc.1 snapshot, so `preset-wsl` needed no regeneration; the copy is
  `test/fixtures/standard.patch.dsh-0.3.0-rc.2.yml`.
  `packages/bundle/base/cordis.patch.yml` changes one comment line.
- The release's one upgrade guide retires `@deepseek-ai/dsh-cua-bundle`
  into the built-in `ui-cua` setting; this plugin never referenced it, and
  the startup migration only rewrites a profile that had selected the
  bundle. The post-rc.2 guides (`agent-testing-register`,
  `cua-native-cleanup`, `pi-ai-1-10-model-catalog`, `pi-image-dimensions`)
  touch no surface this plugin uses. All five are now in
  `REVIEWED_UPGRADE_GUIDES`.

No `src/` adaptation was required for the release. The floor is not raised:
the code is identical on rc.1 and rc.2, and `engines.dsh` alone decides
admission, so a higher floor would refuse rc.1 installs for no gain.

## 0.3.0-rc.3 pin bump (2026-12-17)

The dev pins and the `pnpm-workspace.yaml` override list moved to
`0.3.0-rc.3` (with the vendor pins at cordis 4.2.1, include/loader 1.2.1 and
schemastery 3.20.1); the peer floors and `engines.dsh` stay at
`>=0.3.0-rc.1`. The line between `dsh-v0.3.0-rc.2` and `dsh-v0.3.0-rc.3` is 98
commits (84 non-merge). Most changes are in Computer Use (`cua`,
`cua-windows`, `cua-macos`, `app-cast`, `cua-animations`), user
questions/approval, and the Chat preset and native tool registry.

- `dsh-bash-local`, `dsh-exec-host`, `dsh-file-reference*`, `dsh-fs*`,
  `dsh-host-directory-picker`, `dsh-llm`, `dsh-sandbox*`,
  `dsh-skill-filesystem`, `dsh-subprocess*` and `dsh-tools` have no `src/`
  changes and no manifest changes beyond their version strings. The fsio,
  spawn, exec-host and tool seams this plugin reads therefore stand unchanged.
  The vendor packages only move their package versions in the tag.
- `packages/bundle/web-app/presets/standard.patch.yml` is byte-identical to
  the rc.2 snapshot, so `preset-wsl` needed no regeneration; the committed
  copy is `test/fixtures/standard.patch.dsh-0.3.0-rc.3.yml`.
- The three new guides under `upgrade-guide/v0.3.0-rc.2/` — `chat-tools`,
  `computer-use-skill` and `cua-default-enabled` — were reviewed and added to
  `REVIEWED_UPGRADE_GUIDES`. Computer Use is now enabled by default upstream,
  and Chat offers only web search/fetch without optional runtime context;
  this plugin sets none of those rows. Its WSL working-directory adapter now
  renders an empty entry while the live preset is `chat`, so it does not
  override Chat's optional working-directory context even when a blank Session
  switches preset after the agent-scoped registration was installed.

The shell/fs/sandbox/exec-host seams needed no adaptation; only the prompt
adapter above changed. The floor is not raised: those seams are unchanged
from rc.1 through rc.3, and `engines.dsh` alone decides admission.

## 0.3.0-rc.4 pin bump (2026-12-17)

The dev pins and the `pnpm-workspace.yaml` override list moved to
`0.3.0-rc.4`; the vendor pins (cordis 4.2.1, include/loader 1.2.1,
schemastery 3.20.1) and the `>=0.3.0-rc.1` peer floors/`engines.dsh` stay
where they were. The line is four commits past rc.3. All 450 changed
`package.json` files differ only in `version`; the other twelve changed files
are docs, tests, a session snapshot, and two runtime files.

- `dsh-tool-bash` now accepts an omitted `description` during execution and
  replays while keeping it required in the model-facing schema; the terminal
  card model classifies a description-less bash call as a persistent shell
  unless its recorded `meta.cwd` identifies a one-shot call. This plugin
  mounts the upstream `tool-bash` row unchanged and reads neither
  `terminal-card-model` nor `dsh-tool-bash`; `bash-local`, `fs-local`,
  `dsh-util-file-operations`, `dsh-exec-host` and the shell executor
  interface are unchanged in rc.4.
- `packages/bundle/web-app/presets/standard.patch.yml` is byte-identical to
  the rc.3 snapshot, so `preset-wsl` needed no regeneration; the fixture is
  renamed to `test/fixtures/standard.patch.dsh-0.3.0-rc.4.yml`.
- There is no `upgrade-guide/v0.3.0-rc.3/` directory in this tag and no new
  guide at or above the peer floor; `REVIEWED_UPGRADE_GUIDES` is unchanged.

`scripts/check-upstream-contract.mjs --upstream <0.4.0-rc.1 tree>` passes every
leg. The next-line preparation from the same day is separate from this release:
`wsl_doctor` reads `execHostPolicy.currentHost(session)` on the 0.4.0-rc.1
line (the rc.4 selector shape and its fallback were retired with that pin),
`scripts/preset-sync.mjs --write` can
regenerate `preset-wsl` from a newer snapshot with byte-level parity
validation, and the weekly upstream-contract canary fails on unreviewed
guides as well as preset drift, auditing from the declared `engines.dsh` floor
instead of the dev pin so guides filed under an earlier version directory are
not missed. The master-only guides (including the five under
`v0.3.0-rc.3/`) and master preset changes are not part of rc.4; they will be
landed with the next upstream release that ships them. The exec-host example
and its prose name `exec-host-policy` on the 0.4.0-rc.1 line.

## Next-line review (2026-12-18): the master guides after rc.4

The harness `master` tree at `9e7a095561` (the rc.4 release merged, package
version still `0.3.0-rc.4`) carries eleven upgrade guides that no release has
shipped yet; `--strict-upgrades` reported every one of them against the
plugin's floor. Each was read against this plugin's sources on 2026-12-18 and enters
`REVIEWED_UPGRADE_GUIDES` with its verdict. Nothing below changes a pin: these
land with the next upstream release that ships them.

| Guide | Verdict |
|---|---|
| `v0.3.0-rc.2/agent-testing-register` | No surface: nothing under `src/`, `client/`, `test/` or `scripts/` calls `ctx.agents.register()`; the plugin creates no Agent. |
| `v0.3.0-rc.2/chat-session-stats` | No surface: the plugin's `client/` imports neither `ChatSnapshot` nor `LegacyConversationSlice` and reads no `turnTimings`. |
| `v0.3.0-rc.2/pi-ai-1-10-model-catalog`, `pi-image-dimensions` | No surface: the plugin names no model id, no `modelOverrides`, no `requestImageMaxDimension`. |
| `v0.3.0-rc.2/session-fork-origin-removed`, `session-fork-stored-cut`, `session-persistence-fork-continuation` | No surface: `src/` calls neither `session.fork` / `forkSession` nor `SessionPersistence.create`; the plugin ships no persistence backend. |
| `v0.3.0-rc.3/exec-host-policy-rename` | Served since 0.39.0 and now the only shape: `wsl_doctor` reads `execHostPolicy.currentHost(session)`; the legacy selector fallback was removed with the 0.4.0-rc.1 pin, and `auditExecHostSelection` (seam registry row 12) is the detector. The exec-host example and prose name `exec-host-policy`. |
| `v0.3.0-rc.3/exec-host-allowed-hosts` | No `allowHostSwitch` anywhere in the plugin; the plugin registers no execution host, so the per-Session allowed list does not touch it. |
| `v0.3.0-rc.3/exec-host-workspaces` | Client-bundle change; the plugin's `client/` calls none of the removed `execHostOption` methods. Product note for later: a folder added as a workspace on a host now pins that workspace's new Sessions to that host — the WSL preset's creation-time binding (`auto-preset`) is the shape that will meet it. |
| `v0.3.0-rc.3/session-history-events` | No surface: neither `src/` nor `client/` calls `session/page`. |
| `v0.3.0-rc.3/workflow-ralph-removal` | **Preset-affecting at the pin bump.** Master's `standard.patch.yml` dissolves the `delegation` group (`tool-subagent-control`, `tool-subagent`, `tool-subagent-fork` become top-level rows), drops `workflow-ptc` and `tool-workflow`, and adds `progress-updates`. `preset-wsl` wraps the standard rows, so the bump regenerates it (`preset:sync --write`); the `ptc-runtime` refusal in the sandbox's `stdio.control` path and its LIMITATIONS paragraphs become dead and are removed with the same commit. |

Against that master tree `check:upstream --strict-upgrades` is clean on
guides and reports the preset rows above as parity drift — the expected
signal until the pins move. The checklist for the bump is in
`docs/superpowers/plans/2026-12-18-next-line-prep.md`.

## 0.3.0-rc.4 peer floor bump (2026-12-21)

The weekly canary (`#162`, `#163`) reported that, while the dev pins were
already `0.3.0-rc.4`, the peer floor and the hosted gate/smoke pins were still
`0.3.0-rc.1`, so the peer canary's rc.4 rewrite failed the pin-consistency
gates. It also reported the expected preset drift from unreleased upstream
`master` (`9e7a095561`, package version still `0.3.0-rc.4`): master dissolves
the `delegation` group into top-level `tool-subagent-control` /
`tool-subagent` / `tool-subagent-fork` rows, adds `progress-updates`, and drops
`workflow-ptc` / `tool-workflow`. **That master tree is not rc.4**: the
`dsh-v0.3.0-rc.4` release line does not carry `progress-updates` or any of
those other preset rows.

- Moved `engines.dsh` and every `@deepseek-ai/dsh-*` `peerDependencies` floor
  from `>=0.3.0-rc.1` to `>=0.3.0-rc.4`; the exact dev pins were already
  `0.3.0-rc.4`.
- Updated the hosted gate (`HARNESS_REF`/`HARNESS_VERSION`) and both
  official-harness smoke pins in `release.yml` to `0.3.0-rc.4`, plus the
  user-facing floor statements in `SUPPORT`, `README`, `MIGRATION`,
  `COMPATIBILITY` and `API`.
- `test/fixtures/standard.patch.dsh-0.3.0-rc.4.yml`, `preset-wsl` and
  `preset-wsl-exec-host` stay on the released rc.4 row set: the
  `delegation` group with `workflow-ptc` / `tool-workflow`, the three nested
  subagent rows, no `progress-updates`. The `ptc-runtime` control-pipe
  refusal in `src/subprocess.ts` remains a generic transport rule for any
  caller that requests `stdio.control: "pipe"` over `wsl.exe`.
- A short-lived refresh from master HEAD briefly put those unreleased rows
  into both WSL presets. The rc.4 app does not contain
  `@deepseek-ai/dsh-progress-updates`, so mounting `wsl-exec-host` failed
  with `agent-preset/invalid: progress-updates
  (@deepseek-ai/dsh-progress-updates): never started` and creating a remote
  WSL workspace failed at session creation. The refresh was reverted; adopt
  the master-only rows only with the next published release line
  (`docs/superpowers/plans/2026-12-18-next-line-prep.md`).
- `node scripts/check-upstream-contract.mjs --upstream <rc.4 release tree>
  --strict-upgrades` passes every leg: preset parity is clean and no new
  upgrade guide exists at or above rc.4. Against upstream master HEAD the
  preset leg keeps reporting the rows above as drift — the expected
  next-line signal until a release ships them; do not regenerate the WSL
  presets from that tree early.
- `pnpm run check:preset-release` checks the other direction: it fetches the
  **published** `@deepseek-ai/dsh-web-app@0.3.0-rc.4` tarball and requires
  the committed snapshot to be byte-identical to its
  `presets/standard.patch.yml`, its committed manifest metadata to match the
  tarball, and every enabled non-plugin row of both WSL presets to belong to
  a package that `dsh-web-app` depends on. CI runs it on pushes and pull
  requests; `test/published-preset.test.mjs` runs the offline digest and
  dependency guard against the committed manifest extracted from that
  tarball. The local snapshot/parity tests alone could not catch the rc.4
  failure because the snapshot and both presets had been refreshed from the
  same unreleased master tree.

## 0.4.0-alpha.1 pin bump (2026-12-23)

The dev pins moved to `0.4.0-alpha.1`; the exact vendor pins are Cordis
`4.2.2-alpha.3`, cordis-plugin-include/loader `1.2.2-alpha.3` and Schemastery
`3.20.2-alpha.3`. `engines.dsh` and every `@deepseek-ai/dsh-*`
`peerDependencies` floor moved to `>=0.4.0-alpha.1`, which currently matches
the npm `alpha` tag; `latest` and `next` remain on the 0.3.0 line and are
refused by the compatibility check.

- `@deepseek-ai/dsh-workspace` joins the dev pins at `0.4.0-alpha.1` and the
  peer floors at `>=0.4.0-alpha.1` (declared optional, like the other DSH
  peers) for the Layer B workspace-migration service's `WorkspaceRegistry`
  types.
- `test/fixtures/standard.patch.dsh-0.4.0-alpha.1.yml` is the published
  `@deepseek-ai/dsh-web-app@0.4.0-alpha.1` preset; `preset-wsl` and
  `preset-wsl-exec-host` were regenerated from it. Compared with rc.4, the
  standard preset adds `progress-updates`, dissolves the `delegation` group
  into top-level `tool-subagent-control` / `tool-subagent` /
  `tool-subagent-fork`, and drops `workflow-ptc` / `tool-workflow`. The old
  rc.4 snapshot and manifest fixtures were removed.
- Cordis 4.2.2 throws on a property read of an uninjected service.
  `wsl-doctor-command` now waits for the optional `commands` service with
  `ctx.inject`, so the row no longer fails to activate when `commands`
  activates after it, and still stays a no-op in headless compositions.
- Client services use the colon spelling for associated keys
  (`remote:settings`, `remote:agentPresets`, `remote:workspaceFiles`,
  `remote:desktopFiles`, `remote:execHostOption`), and the workspace
  directory picker also occupies the new `workspace.dialogs.directoryFlow`
  slot so the Edit workspace dialog's Add folder uses the WSL picker.
- Hosted gate/smoke pins and the user-facing floor statements moved with the
  floor. The `check-upstream-contract` reviewed-guide ledger records the
  `v0.4.0-alpha.1` guides; the code-relevant ones were the Cordis
  associated-key, workspace-environment, workspace-client-environments and
  directory-picker slot items above.

## 0.4.0-alpha.2 pin bump (2026-12-26)

The dev pins moved to `0.4.0-alpha.2`; the exact vendor pins are Cordis
`4.2.2-alpha.4`, cordis-plugin-include/loader `1.2.2-alpha.4` and Schemastery
`3.20.2-alpha.4` (`dsh-fs@0.4.0-alpha.2` declares peer `@deepseek-ai/cordis:
~4.2.2-alpha.4`). `engines.dsh` and every `@deepseek-ai/dsh-*`
`peerDependencies` floor moved to `>=0.4.0-alpha.2`. The npm `alpha` tag for
`dsh-web-app` is `0.4.0-alpha.2`, while some individual `@deepseek-ai/dsh-*`
packages already publish `0.4.0-alpha.3`; pins stay exact on `0.4.0-alpha.2`.

- **Preset & manifest**: `test/fixtures/standard.patch.dsh-0.4.0-alpha.2.yml`
  is byte-identical to `0.4.0-alpha.1` (sha256
  `9319099c4137596bee93ce923f8b87ccb5144d99ebdd8c72748cd8b70c834358`), so
  `preset-wsl` and `preset-wsl-exec-host` needed no row changes.
  `dsh-web-app@0.4.0-alpha.2` adds `@deepseek-ai/dsh-client-commands` and
  `@deepseek-ai/dsh-client-input-trigger`; `base/cordis.patch.yml` adds
  `session-search-sqlite` (`warmup: false`), and `web-app/cordis.patch.yml`
  flips `warmup: true` and mounts `input-trigger` and `client-commands`.
- **Source adaptations**:
  - `explicit-hostid-workspace-files` (PR #10893): `remote:workspaceFiles`
    RPCs take `location: WorkspaceLocation` (`{ path, hostId? }`),
    `WorkspaceFileScope` uses `roots`, and `dsh-resource://file/session/...`
    encodes `?host=<hostId>`. `client/remote-workspace-display.js` preserves
    `localPath` on rewritten `sessions.list` rows, passes non-empty `hostId`
    targets and `?host=` resource URLs straight through without calling
    `/resolve`, wraps `search`, maps `readBytes` `options.baseFile`, and unwraps
    `RemoteResult` / `WorkspaceFileWatchFrame` envelopes. `client/index.js`
    (`wsl-env.openInVSCode`) reads `localPath` when it is a placeholder so
    "Open in VS Code (WSL)" stays available. `src/windows-paths.ts` and
    `client/windows-paths.js` suppress mapped-drive guidance and preview-strip
    fetching on Layer B / `workingDirectoryHost` sessions.
  - `subagent-fork-step` (PR #11034): local forks can inherit `turn/start`
    and lock the child preset before the first completed turn;
    `src/auto-preset.ts` skips subagents (`origin === "subagent"` or
    `parentSession !== undefined`) in `consider(agent)`.
  - `auditWorkspaceFilesContract` (seam registry row 15) guards the
    `WorkspaceLocation`, 6 `@Remote` method signatures, `WorkspaceFileScope.roots`,
    and `sessionFileAddress` `?host=` contract.
- **Unchanged core seams**: `bash-local`, `fs-local/fsio.ts`,
  `client/connection`, `session-controller/src/agent.ts`, `subprocess`,
  `exec-host-policy`, `client-ui-exec-host`, `file-reference-local`, and all 9
  `EXEC_HOST_BOUND_SOURCES` tool files are unchanged between
  `dsh-v0.4.0-alpha.1` and `dsh-v0.4.0-alpha.2`. `dsh-util-file-operations`
  adds `byteRange` (additive; the replicated text/edit dialect is untouched).
- **Reviewed upgrade guides (15 added to `REVIEWED_UPGRADE_GUIDES`)**:

| Guide | Verdict |
|---|---|
| `v0.4.0-alpha.1/compaction-pressure-trigger` | No surface: presets keep `compaction-basic`. |
| `v0.4.0-alpha.2/agent-loop-create` | No surface: no `agentLoop.create` call. |
| `v0.4.0-alpha.2/client-commands` | No surface: shipped by web bundle; plugin uses host `ctx.commands.register`. |
| `v0.4.0-alpha.2/conversation-scroll-marks` | No surface: no `conversation.view` or scroll-mark usage. |
| `v0.4.0-alpha.2/cordis-std-timer` | No surface: zero `timer` / `ctx.timer` / `ctx.timeout` / `ctx.interval` usage. |
| `v0.4.0-alpha.2/cua-helper-build` | No surface: no `dsh-cua` usage. |
| `v0.4.0-alpha.2/explicit-hostid-workspace-files` | Adapted in `client/remote-workspace-display.js`, `client/index.js`, `src/windows-paths.ts`, `client/windows-paths.js`, and audited by `auditWorkspaceFilesContract`. |
| `v0.4.0-alpha.2/forge-service-domains` | No surface: no `ctx.forge` or `ForgeProvider` usage. |
| `v0.4.0-alpha.2/input-trigger` | No surface: shipped by web bundle; no custom composition or imports. |
| `v0.4.0-alpha.2/ptc-remove-execution-mode` | No surface: no `executionMode` / `scriptPersistence` / `replScoped` usage. |
| `v0.4.0-alpha.2/session-search-remote-stream` | No surface: no `remote.session.search` usage. |
| `v0.4.0-alpha.2/session-search-service` | No surface: no `openAt` override; `sessionQuery.listSessions` preserved. |
| `v0.4.0-alpha.2/subagent-fork-step` | Adapted: `src/auto-preset.ts` skips subagents in `consider(agent)`. |
| `v0.4.0-alpha.2/team-menu-default` | No surface: no `TeamService` or `dsh-agent-team` usage. |
| `v0.4.0-alpha.2/workspace-session-stop-session-ids` | No surface: no `workspace/session-stop` listeners; cleanup uses `agent/disposed` / `session/disposed`. |

## 0.4.0-rc.1 pin bump (2026-12-27)

The dev pins moved across `0.4.0-alpha.3` (45 commits) and `0.4.0-rc.1` (8 commits) to `0.4.0-rc.1`; the exact vendor pins moved to stable Cordis `4.3.0`, `cordis-plugin-include`/`loader` `1.3.0`, Schemastery `3.21.0` and transitive `cosmokit` `1.11.0` (`dsh-fs@0.4.0-rc.1` declares peer `@deepseek-ai/cordis: ~4.3.0`). `engines.dsh` and every `@deepseek-ai/dsh-*` `peerDependencies` floor moved to `>=0.4.0-rc.1`, which matches the npm `next` tag (`alpha` is `0.4.0-alpha.3` and `latest` is `0.3.0-rc.5`). On the official CDN, `deepseek-harness-0.4.0-rc.1-win-x64.exe` is served on the `stable` channel (so `release.yml` switches `DSH_OFFICIAL_HARNESS_CHANNEL` back from `develop` to `stable`).

- **Preset & manifest**: `packages/bundle/base/cordis.patch.yml`, `packages/bundle/web-app/cordis.patch.yml`, and `test/fixtures/standard.patch.dsh-0.4.0-rc.1.yml` are byte-identical to `0.4.0-alpha.2` (preset sha256 `9319099c4137596bee93ce923f8b87ccb5144d99ebdd8c72748cd8b70c834358`). `dsh-web-app@0.4.0-rc.1` keeps the exact same 175 dependencies (only version strings and `schemastery: ~3.21.0` moved).
- **Seams & source changes**: 0 of the 21 audited upstream seam files (`bash-local`, `fs-local/fsio.ts`, `fs-exec-host`, `util/file-operations`, `client/connection`, `session-controller`, `subprocess`, `exec-host-policy`, `client-ui-exec-host`, `file-reference-local`, `workspace-files`, `workspace-path/file-address`, `slot-catalog`) changed blob SHA between `dsh-v0.4.0-alpha.2` and `dsh-v0.4.0-rc.1`. No `src/` or `client/` runtime changes were required.
- **Reviewed upgrade guides (2 added to `REVIEWED_UPGRADE_GUIDES`)**:

| Guide | Verdict |
|---|---|
| `v0.4.0-alpha.2/transcript-width-variables` | No surface: plugin only reads `--dsh-composer-card-max-width` in `client/ui.js` (`accessBanner`), which renders in `conversation.input.dock` outside the Chat transcript message column. |
| `v0.4.0-alpha.3/llm-type-map-declarations` | No surface: zero `declare module '@deepseek-ai/dsh-llm'` or `MessageSourceMap` / `ContentBlockMap` / `FinishReasonMap` / `ModelModalityMap` declarations in `src/`, `client/`, `test/`, or `scripts/`. |


## 0.4.1-alpha.1 pin bump (2026-12-29)

The dev pins, optional LSP pins, `engines.dsh`, and every `@deepseek-ai/dsh-*` `peerDependencies` floor moved to `>=0.4.1-alpha.1` (adding `@deepseek-ai/dsh-shell-local` as a peer/dev dependency). Vendor pins moved to `cordis` `4.3.1-alpha.1`, `cordis-plugin-include`/`loader` `1.3.1-alpha.1`, `schemastery` `3.21.1-alpha.1`, and `cosmokit` `1.11.1-alpha.1`. Plugin version `0.48.0-alpha.3` targets the npm `next` dist-tag while `0.47.0` stays on `latest` / `dsh-0.4.0` for `DSH 0.4.0-rc.1–rc.2`.

`0.48.0-alpha.3` adds `wsl-host-skills` (Layer B discovery of the Windows host's user skills, ranked one step below the distro's same-source roots) and the shared WSL host registry in `src/wsl-hosts.ts`, which lets a custom `environment-wsl` `handle:` resolve its distro in LSP, `run_code`, the ptc runtime, workspace migration and the remote-workspace entry route. No peer pin moved.

- **Preset & manifest**: `test/fixtures/standard.patch.dsh-0.4.1-alpha.1.yml` matches upstream `standard.patch.yml` (`order: 3`, `availability: legacy`, `tool-cua` enabled in Layer A matching `standard`, explicitly `disabled: true` in Layer B `preset-wsl-exec-host`); `test/fixtures/dsh-web-app-0.4.1-alpha.1.manifest.json` (`sha256: f5e0924098716d3734353116584e615d0f2669012c90173c6b3edf025a19cc97`, 177 deps).
- **Native `run_code` on WSL**: `preset-wsl-exec-host` now derives from the 0.4.1-alpha.1 `ptc` preset (snapshot `test/fixtures/ptc.patch.dsh-0.4.1-alpha.1.yml`: `tool-registry-ptc` mounted, `tool-cua` kept `exposedTool: cua` and disabled), and the new `ptc-runtime-wsl` row reuses the pinned peer's own `NodePtcRuntime` constructor and its self-contained `@deepseek-ai/dsh-ptc-runtime-node/process` worker inside the distro rather than re-implementing the PTC protocol. The seams that reuse depends on — the `./process` export, `NodePtcRuntime`'s inject and method surface, `LaunchConfig` `node-script` + `bootstrapPath`, inherited fd 7 behind `DSH_SUBPROCESS_CONTROL=pipe`, `tool-registry-ptc` `host: 'bound'`, and Layer B parity with `ptc.patch.yml` — are audited by `auditPtcRuntimeContract`.
- **`FsWriteOptions` dual-agent parity**: `src/wsl-filesystem.ts`, `src/fs-routing.ts`, and `src/fs-substrate.ts` enforce required `options: FsWriteOptions` (`createMode` integer `0o000–0o777` + optional `expected`), rejecting malformed calls with `FS_INVALID_ARGUMENT`. `src/fsio-agent.ts` encodes new-file creation modes with a `c`-prefixed octal token; both `agent/wsl-agent.sh` and `agent/native/crate/src/main.rs` mask `createMode` by the agent's current `umask`, stage temp files at `0600` during write/sync, and restore `final_mode` before publish. Overwrites preserve `existing.mode & 0o777`.
- **Reviewed upgrade guides (18 added to `REVIEWED_UPGRADE_GUIDES`)**:

| Guide | Verdict |
|---|---|
| `v0.4.0-rc.2/new-text-file-permissions` | Adapted via `FsWriteOptions` / `createMode` (`c`-prefixed token) in `fs-substrate.ts`, `fsio-agent.ts`, `wsl-agent.sh`, and native agent. |
| `v0.4.1-alpha.1/file-creation-mode` | Adapted: required `createMode` validated with `FS_INVALID_ARGUMENT`, masked by `umask` on both agents. |
| `v0.4.1-alpha.1/local-shell-providers` | Adapted: added `@deepseek-ai/dsh-shell-local`, rebound 3-arg `LocalShellExecutor.prototype.spawnSpec`, suppressed `TS2416` on `WslShellExecutor.argv`, added `isTimeout` cancel tracking in `agent.ts`/`agent-exec.ts`, and aligned preparation-phase caller abort rejection in `WslShellExecutor.execute()`/`executeViaAgent()`. |
| `v0.4.1-alpha.1/agent-preset-select` | Adapted: `src/session-modes.ts` calls `agentPresets.select(agent, target)`, avoids duplicate `agent-preset/selected` appends, handles `agent-preset/locked`; `src/preset-meta.ts` localizes `unavailable` and sync `remoteLabel`. |
| `v0.4.1-alpha.1/session-modes` | Adapted: fallback host preset switched to `"ptc"`, legacy `"standard"`/`"cordis"` classified as `"host"`, `client/preset-consent.js` dynamically resolves default host preset (`ptc` fallback). |
| `v0.4.1-alpha.1/cua-preset-tools` | Adapted: `cordis.patch.yml` keeps `tool-cua` in Layer A matching `standard` and explicitly sets `disabled: true` in Layer B `preset-wsl-exec-host`. |
| `v0.4.1-alpha.1/workspace-installation-directory` | Adapted: `client/remote-workspace-display.js` forwards `...rest` on `updateEnvironment` and maps `insideInstallationDirectory`. |
| `v0.4.1-alpha.1/browser-binary-results` | Adapted: `client/remote-workspace-display.js` preserves `Blob` payloads untouched on `readBytes` and optionally wraps `remote:officeKit.render` and `remote:officePreview.open` (immediate and lazy inject). |
| `v0.4.1-alpha.1/cordis-fiber-liveness` | Adapted: `src/service-takeover.ts` checks `fiber.isLive` when present, falling back to `fiber.state === FiberState.ACTIVE`. |
| `v0.4.1-alpha.1/cordis-fiber-error` | Audited: no direct fiber-error handling drift in plugin runtime code. |
| `v0.4.1-alpha.1/cordis-bail-result` | No surface. |
| `v0.4.1-alpha.1/cordis-fiber-signal` | No surface. |
| `v0.4.1-alpha.1/sidebar-text-preview` | No surface. |
| `v0.4.1-alpha.1/auto-review-response-review` | No surface. |
| `v0.4.1-alpha.1/deepseek-credential-sources` | No surface. |
| `v0.4.1-alpha.1/inbox-admitting-projection` | No surface. |
| `v0.4.1-alpha.1/pi-ai-1-12-model-catalog` | No surface. |
| `v0.4.1-alpha.1/schedule-cleanup` | No surface. |

## 0.4.1-alpha.2 pin bump (2027-01-02)

The dev pins, optional LSP pins, `engines.dsh`, and every `@deepseek-ai/dsh-*` `peerDependencies` floor moved to `0.4.1-alpha.2` / `>=0.4.1-alpha.2`. npm `dsh@0.4.1-alpha.2` and its `@deepseek-ai/dsh-*@0.4.1-alpha.2` dependency closure declare `@deepseek-ai/cordis: ~4.3.1-alpha.3`, `schemastery: ~3.21.1-alpha.3`, `cordis-plugin-include`/`loader: ~1.3.1-alpha.3` and transitive `cosmokit: ~1.11.1-alpha.3`, so the exact vendor dev pins and peer ranges moved to `cordis` `4.3.1-alpha.3` (`^4.3.1-alpha.3` peer), `cordis-plugin-include`/`loader` `1.3.1-alpha.3`, `schemastery` `3.21.1-alpha.3` (`^3.21.1-alpha.3` peer), and `cosmokit` `1.11.1-alpha.3`. On npm, `@deepseek-ai/dsh` `alpha` is `0.4.1-alpha.2` while `next` and `latest` remain `0.4.0-rc.2`; plugin `0.48.0-alpha.4` targets the plugin's own `next` dist-tag (`0.47.0` stays on `latest` / `dsh-0.4.0`). On the official CDN, `deepseek-harness-0.4.1-alpha.2-win-x64.exe` resolves with HTTP 200 on the `develop` channel (`stable` returns 404), so `release.yml` keeps `DSH_OFFICIAL_HARNESS_CHANNEL: "develop"`.

- **Preset & manifest**: upstream `packages/bundle/web-app/presets/standard.patch.yml` and `presets/ptc.patch.yml` at tag `dsh-v0.4.1-alpha.2` (`361c7c02f1`) are byte-identical to `0.4.1-alpha.1` (sha256 `f5e0924098716d3734353116584e615d0f2669012c90173c6b3edf025a19cc97` and `948fa9f1932f348c6b640f8fdba4c2d6f2e10f30b042a405ebdbf6ff33906edf`). The published `@deepseek-ai/dsh-web-app@0.4.1-alpha.2` tarball (integrity `sha512-CfbcfG4gzCmeQh7G78x7G8EI9tWajllQFaX3pXD+Bp44hKmIi4B4LQ09EgAkd/BLvT0UaX3Mo5bq3VB+yvJOdA==`, verified against registry `dist.integrity`) ships the same `standard.patch.yml` and keeps the same 177 dependency keys (`standardPresetSha256` unchanged). `standard.patch.dsh-0.4.1-alpha.2.yml`, `ptc.patch.dsh-0.4.1-alpha.2.yml` and `dsh-web-app-0.4.1-alpha.2.manifest.json` replace the alpha.1 fixtures.
- **fsio parity (re-packed peers verified)**: fetched from `registry.npmjs.org` tarballs with `dist.integrity` sha512 match (2027-01-02). All four peers' shipped `lib/index.js` files are byte-identical between `0.4.1-alpha.1` and `0.4.1-alpha.2` (sha256 and `wc -l` line counts below), so every anchored line reference and string comparison from the `0.4.1-alpha.1` pin holds verbatim; `test/fs-substrate.test.mjs`, `test/fsio-agent.test.mjs` and `test/fsio-text.test.mjs` pass against `0.4.1-alpha.2`:

```
@deepseek-ai/dsh-fs-local@0.4.1-alpha.2              wc -l 400  sha256 1e6fb46d1b7e9327969b72ff020cbaec66f74bdcb2d4eb141016e2f909ecb05d  sha512-4mTKE1g0klDy4jirV4NvXlghmh1nD7he5KIvgdLlol9pZHfcu0ZO9lCx4IS6O52JCRxXk6MjMNmgwk4giMDDRw==
@deepseek-ai/dsh-util-file-operations@0.4.1-alpha.2  wc -l 939  sha256 250480494d55761897ee0376d274f98ff33340110144ca0e53a205eef7d534dd  sha512-9oYxuAYalSqW2mTc5hCeep4lVoSxqTUEAYvloujkL1WNw25oWd6psc9n+QxEr2Ry/o19c/ZOc8mq75nHvJshvA==
@deepseek-ai/dsh-fs@0.4.1-alpha.2                    wc -l 179  sha256 7114086b71172ddc30ebe5b977a197744fd755b0f70a526025fa1188e80fb035  sha512-Od3bICDxFShUaXYYhSZfjo2XPiJ4fJIG8m2W6w5NGnvWDsZ3XV4pM773BvOmpSPCbLV3FJiijCBgW8Q47ihroQ==
@deepseek-ai/dsh-bash-local@0.4.1-alpha.2            wc -l 47   sha256 101d284b6de82c0c7a5d1a2778c174deac968aa392730865db1fdca3112f1c9e  sha512-kLvPpsMZZIQoz3EcErxHEDzOSt97RWWwIqL6teElaqW4StsUxwjhes+WvYaeIY8IyClYlB1M/Gur118B0LPJhA==
```

- **Cordis `4.3.1-alpha.3` runtime adaptations**: `src/service-takeover.ts` reads occupancy from `ctx[Context.services].store` via `ctx[Context.isolate]` (dropping deprecated `ctx.reflect` and the removed two-argument `get(name, strict)`, whose replacement `ServiceRegistry.get(name)` also hides not-ready provisions from callers outside their `inject`/provider tree, whereas takeover must still observe a draining provision). `src/ptc-runtime-wsl.ts` mounts `NodePtcRuntime` via `use()` first (`plugin()` deprecated alias fallback), so `await fiber` now genuinely waits for `ACTIVE` and rejects on `FAILED`/`PENDING` instead of resolving on a non-thenable wrapper. Structural `on` signatures in `auto-preset.ts`, `provider-common.ts`, `cwd-prompt.ts`, `preflight.ts`, `shell-env.ts` return `() => void` (`Disposable<void>` is `() => void`; assignable from old `() => boolean` too). Tests and probes migrated from `ctx.plugin(...).await()` / `await ctx.plugin(...)` (Fiber is now a thenable whose `await` resolves to the plugin instance, `undefined` for function plugins) and deprecated `fiber.await()` (resolves on `PENDING`) to `ctx.use(...)` + `await fiber` (`context.loader.await()` stays: that is `Loader`/`EntryTree.await()`, not `Fiber`).
- **Sidebar file editing (`workspaceFiles.writeBytes`)**: DSH `0.4.1-alpha.2` added `@Remote writeBytes(workspaceFileScope, location, data, options, signal)` on `WorkspaceFiles` for the sidebar's UTF-8 save. `WORKSPACE_FILES_METHODS` now lists all 7 RPCs (audit passes 7/7), and `client/remote-workspace-display.js` wraps `writeBytes` alongside `stat`/`read`/`readBytes`/`list`/`search` so displayed WSL paths map back to the Windows placeholder coordinate and the returned `absolutePath` maps back to the displayed path, leaving `version`, `bytes`, and `baseVersion` untouched. Host-qualified (`hostId`) locations pass through to upstream `ExecHostFiles.writeBytes`, which already delegates `write` to `@deepseek-ai/dsh-util-file-operations` on the exec host.
- **Reviewed upgrade guides (12 added + 2 revised re-audited; 14 total)**:

| Guide | Verdict |
|---|---|
| `v0.4.1-alpha.1/api-session-removed-event` | Audited: plugin does not listen to `api-session/removed` or call `handleSessionRemoved`. Updated `src/session-modes.ts`'s `wrapComposeAgent` comment to reflect that a stored session's release now publishes `api-session/added` (`agentAvailable: false`) and `api-session/removed` is reserved for absent/deleted records. |
| `v0.4.1-alpha.1/cordis-class-dispatch` | Audited: no `isConstructor` import; every default-exported row is a `class` (non-writable `prototype` descriptor) and every named `apply` returns `void`/`Promise<void>` (no non-effect return values). |
| `v0.4.1-alpha.1/cordis-component-type` | Audited: plugin imports no `Plugin` type from `@deepseek-ai/cordis` and no IM-core JSX type. `auditPtcRuntimeContract` now checks the `Component`-typed `use<P extends Component>(plugin: P, ...)` signature. |
| `v0.4.1-alpha.1/cordis-fiber-failure` | Audited: no `fiber.await()` left in `src/`; tests/probes await `Fiber` thenables or use `.settle()` where non-activation waiting is intended, handling non-`Error` thrown values without assuming `.message`. |
| `v0.4.1-alpha.1/cordis-fiber-settle` | Adapted: `src/ptc-runtime-wsl.ts` relies on `await fiber` waiting for `ACTIVE` (or rejecting on `PENDING`/`FAILED`); tests and probes migrated off deprecated `fiber.await()` and `await ctx.plugin(...)` to `ctx.use(...)` + `await fiber` (awaiting sequentially, never `Promise.all` over sibling fibers). |
| `v0.4.1-alpha.1/cordis-get-visibility` | Adapted: `src/service-takeover.ts` and `test/hot-swap.test.mjs` replaced `reflect.get(name, false)` with `ctx[Context.services].store[ctx[Context.isolate][name]]` so draining (`!isReady`) provisions still read as occupied; `test/probe/auto-preset-probe.mjs` dropped the second `ctx.get` argument. |
| `v0.4.1-alpha.1/cordis-listener-disposer` | Adapted: structural `on` return types in five `src/` modules changed from `() => boolean` to `() => void`; callers only invoke disposers. |
| `v0.4.1-alpha.1/cordis-symbol-hosts` | Adapted: `src/service-takeover.ts` and test store mocks migrated from `ctx.reflect` to `ctx[Context.services]` (`Context.isolate` + `ServiceRegistry.store`). |
| `v0.4.1-alpha.1/mcp-oversized-instructions` | No surface: plugin does not use `McpLocalError` or reference `MCP_INSTRUCTIONS_TOO_LARGE`. |
| `v0.4.1-alpha.1/web-search-default-search-api` | No surface: plugin does not configure `web.searchProvider`, reference `llmProvider`, or call `ctx.web.search`. |
| `v0.4.1-alpha.1/workspace-session-delete-client` | No surface: plugin's client code reads/wraps existing `workspaces` methods only; it implements no `IWorkspaces` and constructs no `WorkspaceSnapshot`/`WorkspaceBaseline` literal. |
| `v0.4.1-alpha.2/cordis-fiber-inject` | No surface: zero writes to `fiber.inject` in `src/`, `client/`, or `test/`. |
| `v0.4.1-alpha.1/cordis-fiber-error` (revised) | Re-audited: `PENDING` is now rejected by `await fiber` for waiting fibers; plugin imports neither `CordisError` nor `FiberError` and catches by structural error handling only. |
| `v0.4.0-alpha.2/explicit-hostid-workspace-files` (revised below floor) | Re-audited: plugin already requires explicit `location` on `workspaceFiles` and `workspaceFiles` seam audit extended to `writeBytes` (7/7); `explicit-hostid-workspace-files` is below the `>=0.4.1-alpha.2` ledger floor. |

## Maintenance

When a peer floor or dev pin moves in `package.json`, re-run the comparison
above — pack the new tarballs, check the sha512, and walk the table's peer line
references against the replicas. The weekly peer-canary resolves the `next`
dist-tag into a scratch tree and runs the gate chain against it, so the signal
to raise the floor arrives before a user reports a drift. The fastest canary:
stat a file, list its directory, and
compare the versions (`test/fsio-agent.test.mjs` asserts the intra-distro half
of this); the strings above are the other half. The split dialect has its own
regression: `test/fs-substrate.test.mjs` asserts the missing-file refusal, and
`test/fsio-agent.test.mjs:409` pins the read-path guard that `readForEdit`
shares with `readWholeText`.


## FileSystem contract cases (2026-12-08)

Byte parity of the fsio exports does not cover the `FileSystem` seam's path contract:
a `displayPath` the plugin hands back must resolve again after the HOST's `path.join`
has been applied to it, because upstream consumers (first seen: `skill-filesystem`
appending `SKILL.md` to a listed entry) re-resolve what they were given. The win32
join turns a Linux display path into a drive-less `\home\andy\…` form, which
`resolve()` refused until 2026-12-08 — every user and project skill root was skipped
while the host-read bundled root kept working. The contract is now pinned by
`test/provider.test.mjs` (the round trip, `path.win32` applied on every platform) and
`test/skill-filesystem.test.mjs` (the real upstream provider over the plugin fs), and
replayed on a real machine by `test/probe/skills.sh`. The consumer inventory lives in
`docs/upstream/promotion-map.md`, appendix D.
