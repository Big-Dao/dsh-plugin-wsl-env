# Native in-distro agent (`dsh-wsl-agent`, ADR 0002)

Rust crate for the shipped static-musl `dsh-wsl-agent` binaries
(`agent/native/linux-x86_64/dsh-wsl-agent` and
`agent/native/linux-aarch64/dsh-wsl-agent`). Under `agentBackend: auto` (the
shipped default), both the session runtime and the shared per-distro agent
select the native binary when available and fall back to
[`agent/wsl-agent.sh`](../../wsl-agent.sh) otherwise.

## Protocol and scope

Implemented: `HELLO` (with SHA-256 of `/proc/self/exe`), `PING`, `SHUTDOWN`,
`SETENV`, `EXEC`, `KILL`, `FS`, and `FSB` — protocol v7 frames, per-request ids,
`ACK`/`RES`/`ERR`/`FSERR`, per-stream output caps, per-request session/process
groups (`setsid`), and capability advertisement (`conc,batch`).

Filesystem operations implement: `stat`, `lstat`, `read` (strict numeric window
bounds + `O_NONBLOCK` `regular` fd check), `write` (mode, `no-replace`,
`replace`, expected-version re-check, staging + file `sync_all` + atomic
publish + best-effort parent directory fsync via `sync_dir`), `list`, `realpath`
(nearest existing ancestor walk with `..`-in-missing-suffix refusal), `delete`
(expected-version guard + unlink + best-effort `sync_dir`), and `move`
(same-filesystem `rename`/`renameat2(RENAME_NOREPLACE)` or cross-filesystem
staged copy with `sync_all` + publish + best-effort `sync_dir` + source removal).
Mutations (`write`, `delete`, `move`, and batches containing them) serialize on
`fs_lock`; read-only ops run without taking `fs_lock`, `ACK` precedes the lock,
and `EXEC` requests execute concurrently with all of them.

## Build and verify

The crate's dependencies (`base64`, `sha2`, `rustix`) are pinned in
`Cargo.lock`; run `cargo fetch --locked` once (or build online) before an
offline build. Keep Cargo's local state out of read-only distro mounts when
building inside a session:

```sh
CARGO_HOME="$PWD/.cargo-home" \
CARGO_TARGET_DIR="$PWD/agent/native/crate/target" \
cargo build --locked --release --manifest-path agent/native/crate/Cargo.toml

node agent/native/crate/test.mjs
```

Without `cargo-zigbuild`, rustup's self-contained musl objects also link static
binaries for functional verification:

```sh
CARGO_HOME="$PWD/.cargo-home" \
CARGO_TARGET_DIR="$PWD/agent/native/crate/target" \
RUSTFLAGS="-C link-self-contained=yes" \
cargo build --locked --release --target x86_64-unknown-linux-musl --manifest-path agent/native/crate/Cargo.toml

RUSTFLAGS="-C link-self-contained=yes -C linker=aarch64-linux-gnu-gcc" \
cargo build --locked --release --target aarch64-unknown-linux-musl --manifest-path agent/native/crate/Cargo.toml

DSH_NATIVE_TEST_RUNNER=qemu-aarch64 node agent/native/crate/test.mjs agent/native/crate/target/aarch64-unknown-linux-musl/release/dsh-wsl-agent
```

The CI `native-package` job is the release verification gate: it checks
`agent/native/SHASUMS256.txt`, rebuilds both targets with the pinned recipe
(`rust-toolchain.toml` `1.99.1` + `rust-src`, `cargo-zigbuild 0.24.1`, `zig 0.17.1`,
and `--remap-path-prefix` for sysroot/workspace/Cargo home), and requires byte-for-byte
reproducibility against `agent/native/linux-*/dsh-wsl-agent` (#118).

`pnpm run native:rebuild` (`scripts/native-rebuild.sh`) runs that exact pinned
recipe locally, updates `agent/native/linux-<arch>/dsh-wsl-agent`, and refreshes
`agent/native/SHASUMS256.txt`. After rebuilding, run `node agent/native/crate/test.mjs`
against both shipped binaries (with `DSH_NATIVE_TEST_RUNNER=qemu-aarch64` for
aarch64) and commit the binaries together with `SHASUMS256.txt`.

## Host wiring

`wsl-shell.agentBackend` (and `wsl-fs.agentBackend`) controls selection: `auto`
prefers the native binary and falls back on evidence; `native` requires it;
`shell` forces `agent/wsl-agent.sh`. For x86_64 and aarch64 distros, the host
hashes the packaged static-musl binary (or `DSH_WSL_AGENT_NATIVE`), copies it
into `~/.local/lib/dsh-wsl/agent/<sha>/dsh-wsl-agent`, verifies the digest
distro-side, probes execution once under `</dev/null`, and passes the digest as
`expectedDigest` on `HELLO`. Run the opt-in live-distro smoke check with:

```sh
node scripts/native-wiring-check.mjs
```
