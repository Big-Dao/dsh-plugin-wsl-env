# Peer parity — the fsio replication, verified

The agent substrate's text mechanics (`lib/fsio-text.js`) and its provider
orchestration messages (`lib/fs-substrate.js`, `lib/fsio-agent.js`) are a
deliberate replica of the pinned peer's fsio module, so the model reads the
same refusal dialect on both substrates. The **read path** holds end to end;
the **edit path** carries two declared divergences, listed at the end. This
file records the verification against the real peers.

- Peers: `@deepseek-ai/dsh-fs-local@0.2.3-alpha.3` (the exact version the
  devDependencies pin, and the floor the peer range `>=0.2.3-alpha.3` is
  verified against), plus `@deepseek-ai/dsh-fs@0.2.3-alpha.3` for the
  `FsVersion` brand the local package imports. Divergence 2 is measured
  against a third peer, `@deepseek-ai/dsh-bash-local@0.2.3-alpha.3` — the shell
  executor carries the collect-budget/spill machinery; `spill` and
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
npm pack @deepseek-ai/dsh-fs-local@0.2.3-alpha.3 @deepseek-ai/dsh-fs@0.2.3-alpha.3 @deepseek-ai/dsh-bash-local@0.2.3-alpha.3 --pack-destination .
openssl dgst -sha512 -binary deepseek-ai-dsh-fs-local-0.2.3-alpha.3.tgz | base64 -w0
tar xzf deepseek-ai-dsh-fs-local-0.2.3-alpha.3.tgz   # -> package/lib/index.js
wc -l package/lib/index.js                        # expect 1050
```

The tarballs this audit compared, by content — the same values
`npm view <pkg>@0.2.3-alpha.3 dist.integrity` reports (re-recorded
2026-12-01; the values they supersede are in git history):

```
@deepseek-ai/dsh-fs-local@0.2.3-alpha.3  sha512-rWcZ9CUrSR4RM1smXre3PP7oZsvlO1CAb0UkxEU3Rz3wUajjUotL3GIpDNXResstLKPdupup46n7wW8aVYpkFQ==
@deepseek-ai/dsh-fs@0.2.3-alpha.3        sha512-Zlsgx9Z8QLkii7PdFJSs/g8zkEiWKibG7rSldZcUgoczVSU/aNBIHgPeg/qAG2DWTTV9/oNbKb8eh4hmT0AzQQ==
@deepseek-ai/dsh-bash-local@0.2.3-alpha.3  sha512-O7OhNbWZ7jvKlXUhpcnYRyVPNl0aWtiW3tX7NnT0zixAR7NPJ+1uTHZ+Crwv1lrA5Mjp6X4I+7u9kA0CratQyg==
```

Each row of the table below names the peer's `lib/index.js` line and the
literal both sides must produce. Verified 2026-10-03; the read/edit split
re-verified 2026-10-06; the whole table re-checked against `0.2.1-rc.2`,
2026-10-17, against `0.2.1-rc.3`, 2026-10-26, against `0.2.2-rc.1`,
2026-11-05, against `0.2.2-rc.2`, 2026-11-12 (line numbers shifted; strings
identical), and against `0.2.2-rc.5`, 2026-11-30 (byte-identical to rc.2; the
table stands unchanged), and against `0.2.3-alpha.3`, 2026-12-01 (line
numbers re-anchored; strings identical).

## Verdict

**The read path is faithful; the edit path differs in two declared places.**
Every load-bearing line of the read path matches the peer's shipped code. The
edit path's refusal verb and NUL-sampling bound (divergence 4) and `editText`'s
missing-file split (divergence 5) are deviations rather than unknown drift:
divergence 4 is the consequence of `readForEdit` sharing `readWholeText`, whose
guard is pinned at `test/fsio-agent.test.mjs:409`, and divergence 5 is pinned
by `test/fs-substrate.test.mjs`. The remaining differences are the substrate's
declared extensions, listed at the end.

## Verified identical (except where marked)

| Item | Evidence (peer `lib/index.js`) | Ours |
|---|---|---|
| `normalizeLineEndings` | `:616` `content.replaceAll("\r\n", "\n")` | identical |
| `detectLineEndings` | `:619` 4096-char sample; `crlf > lf - crlf` (`:621`) | identical |
| `restoreLineEndings` | `:631` LF unchanged; CRLF re-normalizes then `\n` → `\r\n` | identical (`replaceAll` vs `split/join` — equivalent) |
| occurrence counting | `:634` non-overlapping left-to-right | `split(needle).length - 1` — equivalent |
| `applyLiteralEdit` | `:729` empty needle, not-found, and ambiguous refusals; single-pass `split/join` without rescanning | identical |
| edit refusal strings | `:731`, `:734`, `:735` — `old_string must be a non-empty string` (`FS_EDIT_NOT_FOUND`); ``old_string was not found in "${displayPath}"``; ``old_string matched ${n} times in "${displayPath}"; provide a more specific old_string or set replace_all to true`` (`FS_AMBIGUOUS_EDIT`) | identical |
| invalid UTF-8, read path | `:332` — ``cannot ${verb} "${displayPath}": invalid UTF-8 text`` (`FS_NOT_TEXT`), verb `read` | identical (the edit path's verb differs; see 4) |
| binary detection, read path | `:100`/`:374` (sample const, guard), stream at `:460` — 8192-byte sample, NUL check; ``cannot read "${displayPath}": binary file`` (`FS_NOT_TEXT`) | identical — both accept a NUL at offset 8500, past the sample; the edit path's bound differs, see 4 |
| size caps | `:390`, `:401` — ``cannot read "${displayPath}": ${size} bytes exceeds the ${maxBytes}-byte limit`` and ``content exceeds the ${maxBytes}-byte limit`` (`FS_TOO_LARGE`) | identical |
| `writeText` guards | `:493`, `:494`, `:496` — not-regular (`FS_NOT_REGULAR_FILE`), `file no longer exists` / `file changed since it was read` (`FS_STALE_VERSION`) via `writeTarget` at `:1022-1027`, ``cannot overwrite existing "${displayPath}" without reading it first`` (`FS_NOT_OBSERVED`) | identical |
| `editText` guards — not-regular and stale version | `:940`, `:941` — ``cannot edit "${displayPath}": not a regular file`` (`FS_NOT_REGULAR_FILE`); `file changed since it was read` (`FS_STALE_VERSION`) when the expected version differs (`requireFile` at `:1031-1034`) | identical |
| `editText` guards — missing file | `:939` — one refusal for every caller: `file changed since it was read` (`FS_STALE_VERSION`), with or without an expected version | **diverges by design** — we split on the caller's evidence: with an expected version `file no longer exists` (`FS_STALE_VERSION`), without one `file does not exist` (`FS_NOT_FOUND`). See 5 |
| `listDir` refusal | `:299` — ``cannot list "${displayPath}": not a directory`` (`FS_NOT_DIRECTORY`) | identical |
| diff-basis gate | `:908` — `existing !== null && Buffer.byteLength(content) < diffBasisMaxBytes` — keyed on the NEW content's size, `null` above the cap (the move path inherits the same keying at `:985`/`:999`) | identical — the gate's new-size keying is inherited by design, not a divergence |
| outcome shapes | `:916`, `:994` — `operation: "update" \| "create"`, the `missing:${targetKey}` sentinel version (`:1046`), `before`/`after` | identical |
| version join | `:148` — `` `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` `` (branded by `dsh-fs`'s `FsVersion`) | `versionOf` — identical shape |

## Deliberate divergences (declared, not drift)

1. **Distro-side version re-verification.** A `replace` write carrying an
   expected version is re-checked by the agent against a fresh stat one
   syscall before the rename (`FS_STALE_VERSION` on mismatch). The peer's
   check-then-write window stops at the host; ours narrows to kernel-adjacent.
2. **Per-stream truncation flags.** The EXEC frame carries an output budget;
   the RES line reports which streams the agent cut, surfaced as honest
   `truncated` flags. The collect-budget/spill machinery of the shell peer,
   `@deepseek-ai/dsh-bash-local@0.2.3-alpha.3` (`lib/index.js:30`, `:110`), is the
   spill-file path we deliberately do not run.
3. **The transport around the ops** (ACK, KILL, the confined resident) is
   protocol this package owns; the peer has no agent.
4. **The edit path's read dialect.** `readForEdit` delegates to `readWholeText`
   (`src/fsio-agent.ts:526`). That is a shared guard rather than a chosen
   dialect, but a divergence all the same, so it is declared: an edit refused
   for its bytes reads ``cannot read "…": binary file`` or
   ``cannot read "…": invalid UTF-8 text`` — verb `read`, where the peer's
   `readForEdit` (`lib/index.js:652`) says ``cannot edit "…": …``. The NUL
   check is likewise the read path's 8192-byte sample
   (`src/fsio-agent.ts:377-384`, guard at `:380`), where the peer scans the
   whole buffer (`lib/index.js:656`): a file whose first 8192 bytes are clean
   but that carries a NUL later is edited by us and refused by the peer.
   Measured on a 9000-byte fixture with a NUL at offset 8500 — ours `EDITED`,
   the peer `FS_NOT_TEXT: cannot edit "…"`.
5. **`editText` on a missing file splits by evidence.** An edit that carries an
   expected version was grounded in a read, so a vanished file is a stale
   guard (`file no longer exists`, `FS_STALE_VERSION`); an edit with no read
   behind it names a file that never answered the stat, so it takes the read
   path's missing-file dialect (`cannot edit "…": file does not exist`,
   `FS_NOT_FOUND`). The peer throws `file changed since it was read`
   (`FS_STALE_VERSION`, `lib/index.js:939` via `requireFile` at `:1031`) for
   both. Pinned by `test/fs-substrate.test.mjs`.
6. **Publication durability (shell agent, 2026-11-06).** After the publish
   rename, the shell agent fsyncs the destination's containing directory
   (`sync -d`, best effort), so a power loss cannot lose an entry whose file
   contents already survived. The peer's publication makes no directory-fsync
   promise, and the native agent keeps its file-level `sync_all` only
   (`agent/native/spike/src/main.rs` stat write path) — the divergence holds
   until the native binary's next build. Filesystems that refuse a directory
   fsync (and `sync` builds without `-d`) degrade to the peer's promise
   silently.

7. **Frame-validation hardening (shell agent, 2026-11-06).** The shell agent
   validates every numeric frame field it acts on — EXEC/FS `timeout_s` and
   `nargs` (mirroring the FSB checks), and fs_read's `offset`/`max`, where a
   malformed or non-positive window is a protocol-class refusal rather than a
   silent empty answer. The native binary trusts the host's numerics the same
   way it always has; the divergence holds until its next build. The host
   always sends numerics, so this is drift-hardening at the trust boundary,
   not a behavioral change for any caller.

8. **Permission classification on the distro path.** The local peer (rc.2 through alpha.3) routes
   `EACCES`/`EPERM` through `fsErrorFromErrno` to `FS_PERMISSION_DENIED` with
   ``cannot <op> "<path>": permission denied``. The WSL agent keeps ordinary
   permission refusals at `FS_IO_ERROR` with the agent's stderr text; only the
   sandbox's read-only-bind denial is classified as `FS_SANDBOX_DENIED`. This is
   pinned by `test/fsio-agent.test.mjs` ("a write refused on ordinary
   permissions keeps its I/O classification"). A consumer that switches between
   the host and distro backends will see both the code and the text differ for a
   plain permission refusal: the distro path carries the agent's stderr text,
   not the peer's `cannot <op> "<path>": …` shape.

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
  instead of the stderr sniffing notation (which stays parsed for older
  agents).
- **Batched FS frames** (`FSB`): one round trip for the GUI preview's
  stat+list+read shape; `readWholeText` and `listChildren` use it when the
  resident advertises `batch`. Benchmark: `test/probe/gui-preview-batch.sh`.
- **Negotiation**: the host accepts agents 6–7 and gates every v7 frame on
  the HELLO version, so a half-updated mirror degrades to v6 behaviour.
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
`agent/native/spike/test.mjs` (both agents: batch, delete, move, capabilities)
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
2026-12-01 ([PEER-ALPHA-0.2.3](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/PEER-ALPHA-0.2.3.zh.md));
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
