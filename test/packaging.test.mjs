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
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { peerReachable } from "../scripts/peer-graph.mjs";
import { bin, home, stateDir, disposeDoctorFixture } from "./doctor-fixture.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Windows resolves `npm` to npm.cmd, which execFile cannot spawn without a shell.
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";
/**
 * The one entry of `npm pack --json`. npm 11 prints an array; npm 12 prints
 * an object keyed by package name (seen on 2026-12-16 with npm 12.2.0, where
 * the array read made every packaging check fail locally while CI's npm 11
 * stayed green). Either way this package packs exactly one entry.
 * @param {string} raw - the command's stdout.
 * @returns {unknown} the manifest entry.
 */
function firstPackEntry(raw) {
  const parsed = /** @type {unknown} */ (JSON.parse(raw));
  if (Array.isArray(parsed)) return parsed[0];
  if (parsed !== null && typeof parsed === "object") return Object.values(parsed)[0];
  return undefined;
}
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
  manifest = /** @type {{ files: Array<{ path: string }>, unpackedSize?: number }} */ (firstPackEntry(raw));
} finally {
  rmSync(cache, { recursive: true, force: true });
}

assert.ok(manifest !== undefined, "npm pack printed a manifest");
const files = manifest.files.map((entry) => entry.path);
/** @param {string} path - the tarball-relative path. @returns {boolean} whether it is packaged. */
const has = (path) => files.includes(path);

try {
  check("the Layer B LSP plugins are optional bundle dependencies", () => {
    const manifest = /** @type {{ optionalDependencies?: Record<string, string> }} */ (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
    );
    for (const name of [
      "@deepseek-ai/dsh-lsp",
      "@deepseek-ai/dsh-lsp-stdio",
      "@deepseek-ai/dsh-tool-lsp",
    ]) {
      assert.ok(manifest.optionalDependencies?.[name], `${name} is bound to this bundle's runtime`);
    }
  });

  check("the Windows mirror sync lists every required and optional runtime dependency", () => {
    const manifest = /** @type {{ dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
    const sync = readFileSync(join(ROOT, "test", "probe", "sync-to-windows.sh"), "utf8");
    const match = /^RUNTIME_DEPS=\(([^)]*)\)/mu.exec(sync);
    assert.ok(match !== null, "sync-to-windows.sh declares RUNTIME_DEPS");
    const listed = (match[1] ?? "").trim().split(/\s+/u).filter((name) => name.length > 0).sort();
    const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})].sort();
    assert.deepEqual(listed, declared, "every dependency the bundle needs is copied into its own node_modules");
    assert.match(sync, /diff -rq "\$SRC\/node_modules\/\$dep" "\$DST\/node_modules\/\$dep"/u, "the copied runtime dependencies are content-verified");
    assert.match(sync, /grep -qv -F "Only in \$DST"/u, "destination-only dependency files stay additive instead of failing the sync");
  });

  check("the linked LSP bundle can route all of its DSH runtime dependencies", () => {
    const manifest = /** @type {{ peerDependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
    for (const name of [
      "@deepseek-ai/dsh-brand",
      "@deepseek-ai/dsh-error",
      "@deepseek-ai/dsh-llm",
      "@deepseek-ai/dsh-system-prompt",
      "@deepseek-ai/dsh-timeout",
      "@deepseek-ai/dsh-util-values",
      "@deepseek-ai/dsh-working-directory",
    ]) {
      assert.equal(manifest.peerDependencies?.[name], ">=0.4.0-rc.1", `${name} must resolve from the host installation`);
    }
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
    assert.ok(readFileSync(join(ROOT, "agent", "native", "crate", "Cargo.lock"), "utf8").includes('name = "libc"'), "the crate lockfile is committed");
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
      "scripts/migrate.mjs",
      "scripts/profile-preset.mjs",
    ]) {
      assert.ok(has(path), `${path} is in the tarball`);
    }
  });

  check("both native agent binaries and the shell agent ship", () => {
    assert.ok(has("agent/wsl-agent.sh"), "the shell agent is the fallback");
    assert.ok(has("agent/native/linux-x86_64/dsh-wsl-agent"), "x86_64 binary");
    assert.ok(has("agent/native/linux-aarch64/dsh-wsl-agent"), "aarch64 binary");
    assert.ok(has("agent/native/SHASUMS256.txt"), "SHASUMS256.txt ships beside the binaries the runtime verifies against it (#170 item 4)");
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
    assert.ok((manifest?.unpackedSize ?? 0) < 8_000_000, `unpacked tarball stays compact (${manifest?.unpackedSize} bytes)`);
  });

  check("relative links in packaged Markdown resolve inside the tarball", () => {
    // Named exceptions: link targets that exist in the repository but are
    // deliberately NOT shipped. Each entry is upstream-derived archive code,
    // kept out of the published package; the shipping doc names it as a local
    // archive. A target that stops being an archive must leave this list.
    /** @type {Record<string, string>} */
    const localOnly = {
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
      const manifest = /** @type {{ filename: string }} */ (firstPackEntry(raw));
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
        "scripts/migrate.mjs",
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

  check("the native agent builds from the committed vendor directory, and the shipped bytes carry no registry path", () => {
    // The `native packages` CI job compares the committed musl agents with a
    // rebuild under the pinned recipe. A Cargo registry source directory
    // carries its index hash into the binary (`mirrors.ustc.edu.cn-<hash>` on
    // a mirrored machine, `index.crates.io-<hash>` on the runner), past any
    // --remap-path-prefix, and the job was red on every push from 0.37.1 to
    // 0.38.0 because the agents had been rebuilt from a mirror. The vendor
    // directory fixes that; these assertions keep it fixed where `pnpm test`
    // can see it, before CI.
    const config = readFileSync(join(ROOT, ".cargo", "config.toml"), "utf8");
    assert.match(config, /replace-with\s*=\s*"vendored-sources"/u, "crates.io is replaced by the vendor directory");
    assert.match(config, /directory\s*=\s*"agent\/native\/crate\/vendor"/u, "the vendor directory is the committed one");
    const lock = readFileSync(join(ROOT, "agent", "native", "crate", "Cargo.lock"), "utf8");
    const locked = [...lock.matchAll(/\[\[package\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nversion\s*=\s*"([^"]+)"/gu)]
      .map((match) => /** @type {[string, string]} */ ([match[1], match[2]]))
      .filter(([name]) => name !== "dsh-wsl-agent");
    const vendored = readdirSync(join(ROOT, "agent", "native", "crate", "vendor")).sort();
    const expected = locked.map(([name, version]) => `${name}-${version}`).sort();
    assert.ok(locked.length > 0, "Cargo.lock lists dependencies");
    assert.deepEqual(vendored, expected, "the vendor directory is exactly what Cargo.lock resolves to");
    for (const [name, version] of locked) {
      const checksum = join(ROOT, "agent", "native", "crate", "vendor", `${name}-${version}`, ".cargo-checksum.json");
      assert.ok(existsSync(checksum), `${name}-${version} carries its .cargo-checksum.json`);
    }
    const attributes = readFileSync(join(ROOT, ".gitattributes"), "utf8");
    assert.match(attributes, /^agent\/native\/crate\/vendor\/\*\* -text$/mu, "vendored sources are stored byte for byte (no line-ending conversion)");
    for (const arch of ["x86_64", "aarch64"]) {
      const bytes = readFileSync(join(ROOT, "agent", "native", `linux-${arch}`, "dsh-wsl-agent"));
      const text = bytes.toString("latin1");
      assert.ok(!text.includes("/cargo/registry/src/"), `linux-${arch}: the shipped agent embeds a Cargo registry path — rebuilt from a registry, not from the vendor directory`);
      assert.ok(text.includes("/build/agent/native/crate/vendor/"), `linux-${arch}: the shipped agent embeds the vendored dependency paths`);
    }
  });

  check("packaged CLIs execute and peer-free lib modules import in an isolated zero-peer directory", () => {
    const pkgJson = /** @type {{ dependencies?: Record<string, string> }} */ (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));
    const dir = mkdtempSync(join(tmpdir(), "dsh-pack-isolated-"));
    try {
      const packRaw = execFileSync(NPM, ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, npm_config_cache: cache, npm_config_logs_dir: join(cache, "logs") },
        shell: process.platform === "win32",
      });
      const packInfo = /** @type {{ filename: string }} */ (firstPackEntry(packRaw));
      assert.ok(packInfo !== undefined && packInfo.filename.length > 0, "npm pack emitted a tarball filename");

      mkdirSync(join(dir, "isolated"), { recursive: true });
      // Pass relative tarball and destination paths so GNU tar and Windows bsdtar do not treat `C:` as a remote host.
      execFileSync("tar", ["-xzf", packInfo.filename, "-C", "isolated"], { cwd: dir, encoding: "utf8" });

      const unpackedPkg = join(dir, "isolated", "package");
      const unpackedNodeModules = join(unpackedPkg, "node_modules");
      mkdirSync(unpackedNodeModules, { recursive: true });
      for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
        cpSync(join(ROOT, "node_modules", dep), join(unpackedNodeModules, dep), { recursive: true, dereference: true });
      }

      const isolatedEnv = {
        ...process.env,
        NODE_PATH: "",
        DSH_HOME: home,
        FAKE_STATE_DIR: stateDir,
        DSH_WSL_DOCTOR_SETTLE_MS: "0",
        DSH_WSL_DOCTOR_SEAM: "1",
      };

      const helpRun = spawnSync(process.execPath, ["scripts/doctor.mjs", "--help"], {
        cwd: unpackedPkg,
        encoding: "utf8",
        env: isolatedEnv,
      });
      assert.equal(helpRun.status, 0, `doctor --help failed: ${helpRun.stderr}`);
      assert.match(helpRun.stdout, /--quick/u);
      assert.match(helpRun.stdout, /--json/u);

      const doctorRun = spawnSync(
        process.execPath,
        ["scripts/doctor.mjs", "--json", "--wsl", join(bin, "fake-wsl.mjs"), "--cmd", join(bin, "fake-cmd.mjs")],
        { cwd: unpackedPkg, encoding: "utf8", env: isolatedEnv },
      );
      assert.doesNotMatch(doctorRun.stderr, /ERR_MODULE_NOT_FOUND/u);
      assert.equal(doctorRun.status, 0, `doctor --json failed (${doctorRun.status}): ${doctorRun.stderr}`);
      const report = /** @type {{ schemaVersion?: number, verdict?: string, checks?: Array<{ id: string }> }} */ (JSON.parse(doctorRun.stdout));
      assert.equal(report.schemaVersion, 2);
      assert.equal(report.verdict, "ready");
      assert.ok(Array.isArray(report.checks) && report.checks.some((entry) => entry.id === "tools.node"), "doctor emitted tools.node check without peers");

      const presetRun = spawnSync(process.execPath, ["scripts/profile-preset.mjs", "--distro", "Debian"], {
        cwd: unpackedPkg,
        encoding: "utf8",
        env: isolatedEnv,
      });
      assert.equal(presetRun.status, 0, `profile-preset failed: ${presetRun.stderr}`);
      assert.match(presetRun.stdout, /preset-wsl/u);
      assert.match(presetRun.stdout, /Debian/u);

      const migrateRun = spawnSync(process.execPath, ["scripts/migrate.mjs", "list"], {
        cwd: unpackedPkg,
        encoding: "utf8",
        env: { ...isolatedEnv, DSH_HOME: join(dir, "isolated-migrate-home") },
      });
      assert.equal(migrateRun.status, 0, `migrate list failed: ${migrateRun.stderr}`);
      assert.match(migrateRun.stdout, /no workspace migration state/u);

      const importAllRun = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          [
            'for (const m of ["./scripts/doctor.mjs", "./scripts/doctor/distro-checks.mjs", "./scripts/doctor/fixes.mjs", "./scripts/doctor/locale.mjs", "./scripts/doctor/parsers.mjs", "./scripts/doctor/report.mjs", "./scripts/doctor/transport.mjs", "./scripts/yaml-scan.mjs", "./scripts/profile-preset.mjs"]) {',
            "  await import(m);",
            "}",
          ].join("\n"),
        ],
        { cwd: unpackedPkg, encoding: "utf8", env: isolatedEnv },
      );
      assert.equal(importAllRun.status, 0, `isolated module import failed: ${importAllRun.stderr}`);

      // Every lib module that is NOT peer-bound must import in this same
      // zero-peer directory. The peer-bound set comes from the shared
      // transitive reachability (scripts/peer-graph.mjs), the same rule the
      // style gate applies to src/, so a core module that reaches a provider
      // module through a re-export or a borrowed helper is classified
      // honestly rather than assumed clean — and the real loader then
      // confirms the static analysis missed no dynamic form. The browser
      // bundle is the one exclusion: the host's web runtime loads it, never
      // Node. A failure names the chain, which is the diagnosis.
      const libFiles = readdirSync(join(unpackedPkg, "lib"))
        .filter((name) => name.endsWith(".js"))
        .map((name) => `lib/${name}`);
      /** @param {string} file - a `lib/` path. @returns {string | undefined} its text. */
      const readLib = (file) => {
        try {
          return readFileSync(join(unpackedPkg, file), "utf8");
        } catch {
          return undefined;
        }
      };
      const peerBound = peerReachable(libFiles, readLib, (pkg) => pkg.startsWith("@deepseek-ai/"));
      const peerFree = libFiles.filter((file) => !peerBound.has(file) && file !== "lib/client-host.js");
      assert.ok(peerFree.length > 30, `expected a large peer-free set, got ${peerFree.length}`);
      assert.ok(peerBound.size > 20, `expected the provider facades to be peer-bound, got ${peerBound.size}`);
      const importCoreRun = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", `for (const m of ${JSON.stringify(peerFree.map((file) => `./${file}`))}) { await import(m); }`],
        { cwd: unpackedPkg, encoding: "utf8", env: isolatedEnv },
      );
      assert.equal(importCoreRun.status, 0, `a peer-free lib module reached a peer:\n${importCoreRun.stderr}`);

      // npm does not leave a package's dependencies inside the package when
      // it can hoist them: a plugin installed into a profile's node_modules/
      // resolves `semver` and `yaml` from the profile's own node_modules one
      // level up, while the Windows runtime mirror (sync:windows) copies them
      // into the package instead. Both layouts ship, so both are executed: the
      // dependencies move up one level and the CLIs and the imports run again.
      renameSync(unpackedNodeModules, join(dir, "isolated", "node_modules"));
      /** @param {string[]} args @returns {{ status: number | null, stdout: string, stderr: string }} */
      const hoisted = (args) => {
        const run = spawnSync(process.execPath, args, { cwd: unpackedPkg, encoding: "utf8", env: isolatedEnv, maxBuffer: 32 * 1024 * 1024 });
        return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
      };
      const hoistedDoctor = hoisted(["scripts/doctor.mjs", "--json", "--wsl", join(bin, "fake-wsl.mjs"), "--cmd", join(bin, "fake-cmd.mjs")]);
      assert.equal(hoistedDoctor.status, 0, `hoisted layout: doctor --json failed: ${hoistedDoctor.stderr}`);
      assert.equal((/** @type {{ verdict?: string }} */ (JSON.parse(hoistedDoctor.stdout))).verdict, "ready", "hoisted layout: the doctor reaches its dependencies one level up");
      const hoistedPreset = hoisted(["scripts/profile-preset.mjs", "--distro", "Debian"]);
      assert.equal(hoistedPreset.status, 0, `hoisted layout: profile-preset failed: ${hoistedPreset.stderr}`);
      assert.match(hoistedPreset.stdout, /preset-wsl/u);
      const hoistedMigrate = hoisted(["scripts/migrate.mjs", "list"]);
      assert.equal(hoistedMigrate.status, 0, `hoisted layout: migrate list failed: ${hoistedMigrate.stderr}`);
      assert.match(hoistedMigrate.stdout, /no workspace migration state/u);
      const hoistedImports = hoisted(["--input-type=module", "-e", [
        'for (const m of ["./scripts/doctor.mjs", "./scripts/profile-preset.mjs", "./lib/yaml-scan.js", "./lib/peer-versions.js"]) {',
        "  await import(m);",
        "}",
      ].join("\n")]);
      assert.equal(hoistedImports.status, 0, `hoisted layout: module import failed: ${hoistedImports.stderr}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
} finally {
  rmSync(cache, { recursive: true, force: true });
  disposeDoctorFixture();
}

console.log(`${passed}/15 packaging checks pass`);
