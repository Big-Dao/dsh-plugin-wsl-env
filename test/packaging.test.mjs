/**
 * Packaging check for the published tarball: `npm pack --dry-run --json` lists
 * exactly what the registry would receive, so this catches a `files` entry that
 * silently stopped matching (a renamed doc, a missing native binary) and
 * development files leaking into the package.
 *
 *   node test/packaging.test.mjs
 *
 * No network: a local dry run uses the npm cache directory under the OS temp
 * dir. The npm script runs with `--ignore-scripts` so a lifecycle hook cannot
 * change the file list under test.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Windows resolves `npm` to npm.cmd, which execFile cannot spawn without a shell.
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
const cache = mkdtempSync(join(tmpdir(), "dsh-pack-cache-"));

let passed = 0;
/**
 * Run one named check.
 * @param {string} name - the check name.
 * @param {() => void} fn - the assertions.
 */
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name}\n      ${/** @type {Error} */ (error).message}`);
    process.exitCode = 1;
  }
};

/** @type {{ files: Array<{ path: string }>, unpackedSize?: number } | undefined} */
let manifest;
try {
  const raw = execFileSync(NPM, ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: cache, npm_config_logs_dir: join(cache, "logs") },
    // `.cmd` shims cannot be spawned directly on Windows; the shell resolves it.
    shell: process.platform === "win32",
  });
  const parsed = /** @type {Array<{ files: Array<{ path: string }>, unpackedSize?: number }>} */ (JSON.parse(raw));
  manifest = parsed[0];
} finally {
  rmSync(cache, { recursive: true, force: true });
}

assert.ok(manifest !== undefined, "npm pack printed a manifest");
const files = manifest.files.map((entry) => entry.path);
/** @param {string} path - the tarball-relative path. @returns {boolean} whether it is packaged. */
const has = (path) => files.includes(path);

try {
  check("the Windows mirror sync lists every runtime dependency from package.json", () => {
    const manifest = /** @type {{ dependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
    const sync = readFileSync(join(ROOT, "test", "probe", "sync-to-windows.sh"), "utf8");
    const match = /^RUNTIME_DEPS=\(([^)]*)\)/mu.exec(sync);
    assert.ok(match !== null, "sync-to-windows.sh declares RUNTIME_DEPS");
    const listed = (match[1] ?? "").trim().split(/\s+/u).filter((name) => name.length > 0).sort();
    assert.deepEqual(listed, Object.keys(manifest.dependencies ?? {}).sort(), "every runtime dependency is copied into the mirror's own node_modules");
    assert.match(sync, /diff -rq "\$SRC\/node_modules\/\$dep" "\$DST\/node_modules\/\$dep"/u, "the copied runtime dependencies are content-verified");
  });

  check("native agent rebuilds stay locked and normalize the Cargo home path", () => {
    const rebuild = readFileSync(join(ROOT, "scripts", "native-rebuild.sh"), "utf8");
    const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    /** @type {Array<[string, string]>} */
    const scripts = [["native-rebuild.sh", rebuild], ["ci.yml", ci]];
    for (const [name, text] of scripts) {
      assert.match(text, /cargo zigbuild --locked --release --target/u, `${name} builds both targets with --locked`);
      assert.match(text, /--remap-path-prefix=.*CARGO_HOME.*=\/cargo/u, `${name} normalizes Cargo registry paths for reproducible binaries`);
    }
    assert.ok(readFileSync(join(ROOT, "agent", "native", "crate", "Cargo.lock"), "utf8").includes('name = "rustix"'), "the crate lockfile is committed");
  });

  check("the tarball carries the runtime entrypoints and the CLI scripts", () => {
    for (const path of [
      "lib/index.js",
      "lib/index.d.ts",
      "lib/fs-routing.js",
      "lib/file-reference-wsl.js",
      "lib/preflight.js",
      "lib/agent.js",
      "lib/agent-protocol.js",
      "cordis.patch.yml",
      "scripts/bootstrap.sh",
      "scripts/diagnose.sh",
      "scripts/doctor.mjs",
      "scripts/doctor/distro-checks.mjs",
      "scripts/doctor/fixes.mjs",
      "scripts/doctor/locale.mjs",
      "scripts/doctor/parsers.mjs",
      "scripts/doctor/report.mjs",
      "scripts/doctor/transport.mjs",
      "scripts/profile-preset.mjs",
    ]) {
      assert.ok(has(path), `${path} is in the tarball`);
    }
  });

  check("both native agent binaries and the shell agent ship", () => {
    assert.ok(has("agent/wsl-agent.sh"), "the shell agent is the fallback");
    assert.ok(has("agent/native/linux-x86_64/dsh-wsl-agent"), "x86_64 binary");
    assert.ok(has("agent/native/linux-aarch64/dsh-wsl-agent"), "aarch64 binary");
  });

  check("the docs the runtime points at ship", () => {
    for (const path of [
      "docs/CONFIGURATION.md",
      "docs/QUICKSTART.md",
      "docs/PERFORMANCE.md",
      "docs/LIMITATIONS.md",
      "docs/PEER-PARITY.md",
      "docs/UPSTREAM-SESSION-NOTICE.md",
      "docs/UPSTREAM-LSP-SEAM.md",
      "docs/UPSTREAM-FILE-REFERENCE-SEAM.md",
      "docs/UPSTREAM-PROMPT-ADAPTERS.md",
      "docs/MIGRATION.md",
      "README.md",
      "CHANGELOG.md",
      "SECURITY.md",
      "SUPPORT.md",
    ]) {
      assert.ok(has(path), `${path} is in the tarball`);
    }
  });

  check("presentation screenshots stay out of the tarball", () => {
    const bundled = files.filter((path) => path.startsWith("docs/screenshots/"));
    assert.deepEqual(bundled, [], "demo screenshots and recordings stay on GitHub, not in the npm package");
    assert.ok((manifest?.unpackedSize ?? 0) < 6_500_000, `unpacked tarball stays compact (${manifest?.unpackedSize} bytes)`);
  });

  check("relative links in packaged Markdown resolve inside the tarball", () => {
    // Named exceptions: link targets that exist in the repository but are
    // deliberately NOT shipped. Each entry is upstream-derived archive code,
    // kept out of the published package; the shipping doc names it as a local
    // archive. A target that stops being an archive must leave this list.
    /** @type {Record<string, string>} */
    const localOnly = {
      "docs/upstream/app.asar.0.2.1-rc.5.open-in-app.index.js": "patched upstream app.asar module, archived for the open-in-app investigation only",
      "docs/upstream/app.asar.0.2.2-rc.1.open-in-app.index.js": "patched upstream app.asar module, archived for the open-in-app investigation only",
    };
    const broken = [];
    for (const file of files.filter((entry) => entry.endsWith(".md"))) {
      const text = readFileSync(join(ROOT, file), "utf8");
      for (const match of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const target = match[1];
        if (target === undefined || /^(?:[a-z][a-z\d+.-]*:|#)/i.test(target)) continue;
        const path = posix.normalize(posix.join(posix.dirname(file), decodeURIComponent(target.split("#")[0] ?? "")));
        if (localOnly[path] !== undefined) continue;
        if (!has(path) && !files.some((entry) => entry.startsWith(`${path}/`))) broken.push(`${file}: ${target}`);
      }
    }
    assert.deepEqual(broken, []);
  });

  check("locale catalogs ship", () => {
    assert.ok(files.some((path) => path.startsWith("locale/") && path.endsWith(".json")), "at least one locale JSON is packaged");
  });

  check("development trees never leak into the tarball", () => {
    const leaked = files.filter((path) => path.startsWith("src/") || path.startsWith("client/") || path.startsWith("test/") || path.startsWith("node_modules/") || path.includes(".scratch"));
    assert.deepEqual(leaked, [], "src/, test/, node_modules/ and scratch files stay out");
  });

  check("shipped executables keep their executable bits in the tarball", () => {
    // A Windows filesystem has no exec bit, and npm does not fix up non-`bin`
    // entries, so a Windows-packed tarball turned the shipped shell scripts
    // into 0644 and the Linux-side install hit EACCES (#69). The release
    // workflow packs on Linux since then, and this check pins the contract on
    // a platform that can represent the bits at all.
    if (process.platform === "win32") {
      console.log("      skipped: a local Windows pack is not the release artifact (the workflow packs on Linux)");
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "dsh-pack-mode-"));
    try {
      const raw = execFileSync(NPM, ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, npm_config_cache: cache, npm_config_logs_dir: join(cache, "logs") },
      });
      const parsed = /** @type {Array<{ filename: string }>} */ (JSON.parse(raw));
      const manifest = parsed[0];
      assert.ok(manifest !== undefined, "npm pack printed one manifest");
      const tarball = join(dir, manifest.filename);
      const listing = execFileSync("tar", ["-tvf", tarball], { encoding: "utf8" });
      /** @param {string} path - the tarball-relative path. @returns {string} the 10-char permission string. */
      const modeOf = (path) => {
        const line = listing.split("\n").find((entry) => entry.endsWith(` package/${path}`));
        assert.ok(line !== undefined, `${path} is in the tarball`);
        return line.slice(0, 10);
      };
      for (const path of [
        "scripts/bootstrap.sh",
        "scripts/bootstrap-import.sh",
        "scripts/diagnose.sh",
        "scripts/doctor.mjs",
        "scripts/profile-preset.mjs",
        "agent/wsl-agent.sh",
        "agent/native/linux-x86_64/dsh-wsl-agent",
        "agent/native/linux-aarch64/dsh-wsl-agent",
      ]) {
        assert.match(modeOf(path), /^.[r-][w-]x[r-][w-][x-][r-][w-][x-]$/, `${path} is owner-executable: ${modeOf(path)}`);
      }
      const writable = listing.split("\n").filter((entry) => {
        const mode = entry.slice(0, 10);
        return mode.length === 10 && (mode[5] === "w" || mode[8] === "w");
      });
      assert.deepEqual(writable, [], "no tarball entry is group- or world-writable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  check("the package is not suspiciously empty or huge", () => {
    assert.ok(files.length > 100, `expected >100 files, got ${files.length}`);
    assert.ok(files.length < 400, `expected <400 files, got ${files.length}`);
  });
} finally {
  rmSync(cache, { recursive: true, force: true });
}

console.log(`${passed}/11 packaging checks pass`);
