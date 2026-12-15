#!/usr/bin/env bash
# Rebuild the shipped native agents with the pinned recipe and refresh the
# tracked checksums. The CI native-package gate verifies the committed bytes
# reproduce under this same recipe; this script is the local producer, so a
# source change to agent/native/crate/src does not require remembering the
# build flags by hand (#118).
#
#   pnpm run native:rebuild
#
# Prerequisites (the versions the CI native-package job pins):
#   - the rustup toolchain from rust-toolchain.toml (1.99.1, the musl targets
#     and the rust-src component);
#   - cargo-zigbuild 0.24.1 and zig 0.17.1 on PATH.
# The path remap keeps the std panic-location paths machine-independent, so the
# bytes match across machines and the CI gate. After rebuilding, run the native
# suites (agent/native/crate/test.mjs, aarch64 under qemu) and commit the
# binaries together with SHASUMS256.txt.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

for tool in cargo rustc cargo-zigbuild zig; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "native-rebuild: $tool not on PATH (rust-toolchain.toml toolchain; cargo-zigbuild 0.24.1 + zig 0.17.1)" >&2
    exit 1
  }
done

SYSROOT="$(rustc --print sysroot)"
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
export RUSTFLAGS="--remap-path-prefix=$SYSROOT=/rustc --remap-path-prefix=$PWD=/build --remap-path-prefix=$CARGO_HOME_DIR=/cargo"

echo "== unit tests (host toolchain)"
cargo test --locked --manifest-path agent/native/crate/Cargo.toml

for arch in x86_64 aarch64; do
  echo "== build $arch-unknown-linux-musl"
  cargo zigbuild --locked --release --target "$arch-unknown-linux-musl" --manifest-path agent/native/crate/Cargo.toml
  cp "agent/native/crate/target/$arch-unknown-linux-musl/release/dsh-wsl-agent" "agent/native/linux-$arch/dsh-wsl-agent"
done

sha256sum agent/native/linux-x86_64/dsh-wsl-agent agent/native/linux-aarch64/dsh-wsl-agent > agent/native/SHASUMS256.txt
sha256sum -c agent/native/SHASUMS256.txt
echo "native agents rebuilt; SHASUMS256.txt refreshed. Run the native test suites and commit the binaries + checksums."
