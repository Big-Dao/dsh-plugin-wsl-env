/**
 * Cold-start checks for the managed Electron runtime in a minimal Debian
 * container (no unzip, bsdtar, python3 or Perl IO::Uncompress::Unzip, and no
 * Electron/GTK/glib/NSS system libraries).
 *
 *   node test/electron-runtime-container.mjs [image]
 *
 * Requires docker and network access from the container for apt-get. This is
 * the regression gate for the three installation failures that unit mocks
 * missed: no ZIP extractor, stray unzip requirement, and missing shared
 * libraries after extraction.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  installElectronArchiveExtractor,
  installElectronRuntimeDependencies,
  managedElectronBuildForArch,
  managedElectronUploadScript,
} from "../lib/environment-wsl-core.js";

const image = process.argv[2] ?? "debian:stable-slim";
const container = `dsh-electron-runtime-${process.pid}-${Date.now()}`;

/** Tiny zip fixture with the archive layout the installer expects. */
const FIXTURE_BASE64 = "UEsDBBQAAAAAAAAAIQDqW9H2HQAAAB0AAAAIAAAAZWxlY3Ryb24jIS9iaW4vc2gKZWNobyBmYWtlLWVsZWN0cm9uClBLAwQUAAAAAAAAACEAnztOvQ4AAAAOAAAADQAAAHJlc291cmNlcy5wYWtmYWtlLXJlc291cmNlc1BLAwQUAAAAAAAAACEAGAzW9QsAAAALAAAAEQAAAGxvY2FsZXMvZW4tVVMucGFrZmFrZS1sb2NhbGVQSwECFAMUAAAAAAAAACEA6lvR9h0AAAAdAAAACAAAAAAAAAAAAAAA7YEAAAAAZWxlY3Ryb25QSwECFAMUAAAAAAAAACEAnztOvQ4AAAAOAAAADQAAAAAAAAAAAAAApIFDAAAAcmVzb3VyY2VzLnBha1BLAQIUAxQAAAAAAAAAIQAYDNb1CwAAAAsAAAARAAAAAAAAAAAAAACkgXwAAABsb2NhbGVzL2VuLVVTLnBha1BLBQYAAAAAAwADALAAAAC2AAAAAAA=";
const fixture = Buffer.from(FIXTURE_BASE64, "base64");
const sha256 = createHash("sha256").update(fixture).digest("hex");
const build = { ...managedElectronBuildForArch("x86_64", "44.11.5"), sha256 };

/** @param {string[]} args @param {{ input?: string | Buffer, timeout?: number }} [options] */
function docker(args, options = {}) {
  const result = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, ...options });
  if (result.error) throw result.error;
  return result;
}

/** @param {{ status: number | null, stdout?: unknown, stderr?: unknown }} result @param {string} label */
function expectOk(result, label) {
  if (result.status !== 0) {
    throw new Error(`${label}: docker exited ${String(result.status)}\nstdout:\n${String(result.stdout)}\nstderr:\n${String(result.stderr)}`);
  }
  return result;
}

/** Run one shell command in the persistent test container. @param {string} script @param {{ timeout?: number }} [options] */
function exec(script, options = {}) {
  return docker(["exec", container, "sh", "-c", script], options);
}

/** Write one file into the container through docker exec stdin. @param {string} path @param {string | Buffer} data */
function put(path, data) {
  expectOk(docker(["exec", "-i", container, "sh", "-c", `cat > ${path}`], { input: data }), `write ${path}`);
}

try {
  expectOk(docker(["run", "-d", "--name", container, image, "sleep", "900"]), "start container");

  expectOk(exec([
    "command -v apt-get >/dev/null 2>&1 || command -v dnf >/dev/null 2>&1 || command -v zypper >/dev/null 2>&1 || command -v pacman >/dev/null 2>&1 || { echo 'expected a supported package manager in the image' >&2; exit 1; }",
  ].join("\n")), "verify package-manager precondition");

  // The installer intentionally never runs pacman -Syu or -Sy (#172: no
  // partial/full system upgrade behind the user's back). A freshly pulled
  // archlinux image ships no sync database at all, so prime the package index
  // here, as a prepared Arch host (for example after bootstrap.sh's pacman
  // step) would already have it.
  if (exec("command -v pacman >/dev/null 2>&1").status === 0) {
    expectOk(exec("pacman -Syu --noconfirm", { timeout: 480_000 }), "prime the Arch package index");
  }

  put("/tmp/electron-upload.sh", managedElectronUploadScript(build));
  put("/tmp/electron-fixture.zip", fixture);

  const first = exec("rm -rf /tmp/home && mkdir -p /tmp/home && HOME=/tmp/home sh /tmp/electron-upload.sh < /tmp/electron-fixture.zip");
  let uploaded = first;
  if (first.status === 73) {
    assert.match(`${String(first.stdout)}\n${String(first.stderr)}`, /no ZIP extractor is available/u);
    /** @type {string[] | undefined} */
    let extractorArgv;
    await installElectronArchiveExtractor({
      distro: "Debian",
      autoInstallSystemLibs: true,
      run: async (argv) => {
        extractorArgv = argv;
        const script = argv.at(-1) ?? "";
        const result = exec(script, { timeout: 300_000 });
        if (result.status !== 0) throw new Error(`extractor root install failed (${String(result.status)}): ${String(result.stderr)}\n${String(result.stdout)}`);
        return String(result.stdout ?? "");
      },
    });
    assert.deepEqual(extractorArgv?.slice(0, 6), ["wsl.exe", "-d", "Debian", "-u", "root", "--exec"]);
    uploaded = exec("HOME=/tmp/home sh /tmp/electron-upload.sh < /tmp/electron-fixture.zip");
  }
  expectOk(uploaded, "upload script after extractor preparation");
  const second = uploaded;
  const target = String(second.stdout).trim().split(/\r?\n/u).at(-1) ?? "";
  assert.equal(target, "/tmp/home/.cache/dsh-wsl/environment/electron/44.11.5/linux-x64/electron");
  expectOk(exec([
    `test -x ${target}`,
    `test "$(cat /tmp/home/.cache/dsh-wsl/environment/electron/44.11.5/linux-x64/resources.pak)" = "fake-resources"`,
    `test "$(cat /tmp/home/.cache/dsh-wsl/environment/electron/44.11.5/linux-x64/locales/en-US.pak)" = "fake-locale"`,
  ].join(" && ")), "verify extracted Electron fixture");

  /** @type {string[] | undefined} */
  let dependencyArgv;
  await installElectronRuntimeDependencies({
    distro: "Debian",
    autoInstallSystemLibs: true,
    run: async (argv) => {
      dependencyArgv = argv;
      const script = argv.at(-1) ?? "";
      const result = exec(script, { timeout: 480_000 });
      if (result.status !== 0) throw new Error(`runtime dependency install failed (${String(result.status)}): ${String(result.stderr)}\n${String(result.stdout)}`);
      return String(result.stdout ?? "");
    },
  });
  assert.deepEqual(dependencyArgv?.slice(0, 6), ["wsl.exe", "-d", "Debian", "-u", "root", "--exec"]);
  const libraries = expectOk(exec([
    "for lib in libglib-2.0.so.0 libgtk-3.so.0 libnss3.so libasound.so.2 libgbm.so.1 libatspi.so.0 libsecret-1.so.0; do",
    '  ldconfig -p | grep -q "$lib" || { echo "missing:$lib" >&2; exit 1; }',
    "done",
    "echo LIBS_OK",
  ].join("\n")), "verify installed Electron runtime libraries");
  assert.match(String(libraries.stdout), /LIBS_OK/u);

  const extractorPath = first.status === 73 ? "missing-extractor sentinel + root unzip install" : "preinstalled extractor";
  console.log(`PASS electron runtime cold start in ${image}: ${extractorPath}, extraction, runtime libraries`);
} finally {
  docker(["rm", "-f", container]);
}
