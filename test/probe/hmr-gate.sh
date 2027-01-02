#!/usr/bin/env bash
# Run the HMR update gate: install a Git-pinned copy of this plugin into a
# throwaway profile, update it to another pinned commit through the real plugin
# manager, and assert that `dsh.profile.bundles` keeps the bundle, the restart
# composes this plugin's three takeover services, and the profile's patch layer
# stays empty.
#
# The probe uses its own DSH_HOME and `--port 0`, so it can run next to a live
# app; it does need GitHub access for both pinned commits. The session leg is
# best effort: a profile without a model provider still exercises the update.
#
#   test/probe/hmr-gate.sh
#
# After the update and restart legs, a toggle leg boots the updated profile
# once more and drives `pluginManager.setBundleEnabled` false then true,
# asserting both apply live, upstream's local subprocess serves while
# disabled, and every takeover provider returns afterwards. Set
# HMR_GATE_TOGGLE=0 to skip that leg.
#
# Override a leg with HMR_GATE_NAME, HMR_GATE_FROM_SPEC, HMR_GATE_TO_VERSION or
# HMR_GATE_TO_SPEC. The report lands in the gitignored
# test/probe/hmr-gate-report.txt.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=test/probe/env.sh
. "$HERE/env.sh"

NAME="${HMR_GATE_NAME:-dsh-plugin-wsl-env}"
# Pin selection contract (asserted by test/cloud-wsl-gate.test.mjs):
# - FROM cold-boots on the hosted Desktop line (cold start has empty service
#   slots, so a pre-Context.services mountTakeover only affects HMR mounting,
#   not its cold boot);
# - TO is what updateBundle mounts live: it must carry the Cordis 4.3.1
#   Context.services mountTakeover (added in 0.48.0-alpha.4; older commits
#   use ctx.reflect.get(name, false) which misses unloading providers on
#   0.4.1-alpha.2) and the workspaceChanges mountTakeover fix;
# - TO_VERSION must be semver-greater than FROM's package.json version, must
#   equal package.json version at TO_SPEC, and both pins' engines.dsh must
#   accept HARNESS_VERSION in cloud-wsl-gate.yml. Old 0.31.0→0.32.0 pins broke
#   main's Cloud Gate on 0.4.1-alpha.2 for exactly this reason.
FROM_SPEC="${HMR_GATE_FROM_SPEC:-github:Big-Dao/dsh-plugin-wsl-env#217404886b6edf6e3b0e820be8e488ed6f4b2f11}"
TO_VERSION="${HMR_GATE_TO_VERSION:-0.48.0-alpha.4}"
# An empty override selects the registry path for a registry-installed bundle.
TO_SPEC="${HMR_GATE_TO_SPEC-github:Big-Dao/dsh-plugin-wsl-env#79cd7da7a9081469a52aeefe776908cb60fb5752}"

[ -x "$APP/DeepSeek Harness.exe" ] || {
  echo "hmr-gate: no harness at $APP; set DSH_WSL_ENV_APP" >&2
  exit 1
}

SCRATCH="$HERE/.scratch"
mkdir -p "$SCRATCH"
WIN_TEMP="$(win_path "$WIN_LOCAL/Temp")"
STAMP="$(date +%Y%m%d-%H%M%S)"
DSH_HOME_WIN="$WIN_TEMP\\dsh-hmr-gate-$STAMP"
DSH_HOME_DIR="$(wslpath -u "$DSH_HOME_WIN")"
PROFILE_DIR="$DSH_HOME_DIR/profiles/gate"
MANIFEST="$PROFILE_DIR/package.json"
PATCH_FILE="$PROFILE_DIR/cordis.patch.yml"
WORKSPACE_WIN="$DSH_HOME_WIN\\workspace"
REPORT_FILE="$HERE/hmr-gate-report.txt"
RUNNER="$SCRATCH/hmr-gate-runner-$STAMP.sh"

: >"$REPORT_FILE"

# The harness is invoked in Node mode; WSLENV is the only way a Linux
# environment reaches that Windows process, so DSH_HOME must be listed too.
WSLENV_VALUE="${WSLENV:-ELECTRON_RUN_AS_NODE}:DSH_HOME"
cat >"$RUNNER" <<EOF
#!/bin/sh
exec env -u DSH_PROFILE -u DSH_PROFILE_DIR -u DSH_SESSION_ID -u DSH_SHELL \\
  -u DSH_WEB_URL -u DSH_WSL_DISTRO -u DSH_WSL_HOME -u DSH_WSL_SHELL \\
  ELECTRON_RUN_AS_NODE=1 DSH_HOME='$DSH_HOME_WIN' WSLENV='$WSLENV_VALUE' \\
  '$APP/DeepSeek Harness.exe' --expose-internals '$CLI' "\$@"
EOF
chmod +x "$RUNNER"

# Record a failure, print the evidence, and stop the gate.
fail() {
  local reason="$1"
  shift
  {
    printf 'HMR GATE FAIL %s\n' "$reason"
    printf '%s\n' "$@"
  } | tee -a "$REPORT_FILE" >&2
  exit 1
}

# Fail when the saved manifest does not select the bundle, or its dependency is
# not the expected Git spec.
assert_manifest() {
  node -e '
const manifest = require(process.argv[1]);
const [name, spec] = process.argv.slice(2);
const failures = [];
const bundles = manifest.dsh?.profile?.bundles ?? [];
if (!bundles.includes(name)) failures.push(`bundles=${JSON.stringify(bundles)}`);
if (manifest.dependencies?.[name] !== spec) failures.push(`dependency=${manifest.dependencies?.[name]}`);
if (failures.length > 0) {
  console.error(failures.join("; "));
  process.exit(1);
}
' "$MANIFEST" "$NAME" "$TO_SPEC"
}

printf 'HMR GATE %s\n' "$NAME $FROM_SPEC -> $TO_VERSION"
printf 'HMR GATE DSH_HOME=%s\n' "$DSH_HOME_WIN"

if ! timeout 180 "$RUNNER" --profile gate --from-default-profile web --dump-config \
  >"$SCRATCH/hmr-gate-init-$STAMP.log" 2>&1; then
  fail "profile init" "$(tail -5 "$SCRATCH/hmr-gate-init-$STAMP.log")"
fi
if ! timeout 420 "$RUNNER" plugin --profile gate add "$FROM_SPEC" \
  >"$SCRATCH/hmr-gate-install-$STAMP.log" 2>&1; then
  fail "installing $FROM_SPEC" "$(tail -10 "$SCRATCH/hmr-gate-install-$STAMP.log")"
fi
if ! node -e '
const manifest = require(process.argv[1]);
const bundles = manifest.dsh?.profile?.bundles ?? [];
if (!bundles.includes(process.argv[2])) {
  console.error(`bundle ${process.argv[2]} is not selected: ${JSON.stringify(bundles)}`);
  process.exit(1);
}
' "$MANIFEST" "$NAME"; then
  fail "the install did not select $NAME"
fi
if grep -qF "$NAME" "$PATCH_FILE"; then
  fail "the profile patch already names $NAME; the gate expects an empty layer"
fi
cmd.exe /c mkdir "$WORKSPACE_WIN" >/dev/null 2>&1 || true

PROBE_UNC="$(win_path "$HERE/hmr-gate-probe.mjs")"
REPORT_UPDATE="$SCRATCH/hmr-gate-update-$STAMP.txt"
REPORT_VERIFY="$SCRATCH/hmr-gate-verify-$STAMP.txt"
# The overlays live on the Windows side: the host hmr service watches the
# --patch overlay's directory (0.2.3-alpha.1+), and a distro UNC watch dies
# with EISDIR, taking hmr down (hmr=never-mounted). DSH_HOME is already a
# Windows temp directory.
OVERLAY_DIR="$DSH_HOME_DIR/overlays"
mkdir -p "$OVERLAY_DIR"
export WRITE_OVERLAY_DIR="$OVERLAY_DIR"
UPDATE_OVERLAY="$(write_overlay hmr-gate-probe.yml .generated-hmr-gate-update.yml \
  MODE update NAME "$NAME" VERSION "$TO_VERSION" SPEC "$TO_SPEC" REGISTRY "${HMR_GATE_REGISTRY:-}" \
  WORKSPACE "$WORKSPACE_WIN" REPORT "$(wslpath -w "$REPORT_UPDATE")" PROBE "$PROBE_UNC")"
VERIFY_OVERLAY="$(write_overlay hmr-gate-probe.yml .generated-hmr-gate-verify.yml \
  MODE verify NAME "$NAME" VERSION "$TO_VERSION" SPEC "$TO_SPEC" REGISTRY "${HMR_GATE_REGISTRY:-}" \
  WORKSPACE "$WORKSPACE_WIN" REPORT "$(wslpath -w "$REPORT_VERIFY")" PROBE "$PROBE_UNC")"

rm -f "$REPORT_UPDATE"
timeout 420 "$RUNNER" --profile gate --patch "$UPDATE_OVERLAY" --no-open --port 0 \
  >"$SCRATCH/hmr-gate-update-$STAMP.log" 2>&1 || true
[ -f "$REPORT_UPDATE" ] || fail "the update probe wrote no report" \
  "$(tail -10 "$SCRATCH/hmr-gate-update-$STAMP.log")"
grep -q "HMRPROBE UPDATE OK" "$REPORT_UPDATE" \
  || fail "the update did not report applied with no restore" "$(cat "$REPORT_UPDATE")"
if ! assert_manifest; then
  fail "the manifest lost the selection after the update" "$(cat "$REPORT_UPDATE")"
fi
if grep -qF "$NAME" "$PATCH_FILE"; then
  fail "the profile patch names $NAME after the update" "$(cat "$PATCH_FILE")"
fi

rm -f "$REPORT_VERIFY"
timeout 180 "$RUNNER" --profile gate --patch "$VERIFY_OVERLAY" --no-open --port 0 \
  >"$SCRATCH/hmr-gate-verify-$STAMP.log" 2>&1 || true
[ -f "$REPORT_VERIFY" ] || fail "the verify probe wrote no report" \
  "$(tail -10 "$SCRATCH/hmr-gate-verify-$STAMP.log")"
grep -q "HMRPROBE VERIFY OK" "$REPORT_VERIFY" \
  || fail "the restart did not compose all three takeover services" "$(cat "$REPORT_VERIFY")"
for provider in WslSubprocessRuntime WslRoutingFileSystem WslDirectoryPicker; do
  grep -q "$provider" "$REPORT_VERIFY" \
    || fail "the restart did not compose $provider" "$(cat "$REPORT_VERIFY")"
done

TOGGLE_BLOCK="skipped (HMR_GATE_TOGGLE=0)"
if [ "${HMR_GATE_TOGGLE:-1}" != "0" ]; then
  REPORT_TOGGLE="$SCRATCH/hmr-gate-toggle-$STAMP.txt"
  TOGGLE_OVERLAY="$(write_overlay hmr-gate-probe.yml .generated-hmr-gate-toggle.yml \
    MODE toggle NAME "$NAME" VERSION "$TO_VERSION" SPEC "$TO_SPEC" REGISTRY "${HMR_GATE_REGISTRY:-}" \
    WORKSPACE "$WORKSPACE_WIN" REPORT "$(wslpath -w "$REPORT_TOGGLE")" PROBE "$PROBE_UNC")"
  rm -f "$REPORT_TOGGLE"
  timeout 480 "$RUNNER" --profile gate --patch "$TOGGLE_OVERLAY" --no-open --port 0 \
    >"$SCRATCH/hmr-gate-toggle-$STAMP.log" 2>&1 || true
  [ -f "$REPORT_TOGGLE" ] || fail "the toggle probe wrote no report" \
    "$(tail -10 "$SCRATCH/hmr-gate-toggle-$STAMP.log")"
  grep -q "HMRPROBE TOGGLE OK" "$REPORT_TOGGLE" \
    || fail "bundle disable → re-enable did not apply with every provider restored" "$(cat "$REPORT_TOGGLE")"
  if ! assert_manifest; then
    fail "the manifest did not keep the bundle enabled after toggle" "$(cat "$REPORT_TOGGLE")"
  fi
  if grep -qF "$NAME" "$PATCH_FILE"; then
    fail "the profile patch names $NAME after the toggle" "$(cat "$PATCH_FILE")"
  fi
  TOGGLE_BLOCK="$(sed 's/^/toggle: /' "$REPORT_TOGGLE")"
fi

{
  printf 'HMR GATE PASS %s %s -> %s\n' "$NAME" "$FROM_SPEC" "$TO_VERSION"
  printf 'HMR GATE DSH_HOME=%s\n' "$DSH_HOME_WIN"
  sed 's/^/update: /' "$REPORT_UPDATE"
  sed 's/^/verify: /' "$REPORT_VERIFY"
  printf '%s\n' "$TOGGLE_BLOCK"
} | tee "$REPORT_FILE"
