/**
 * Assertion checks for the listening-port snapshot parser. Pure module, so
 * this runs everywhere including CI.
 *
 *   node test/ports.test.mjs
 */

import { createCheckHarness } from "./check-harness.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listeningPorts, parseListeningPorts, procNetScript, scanListeningPorts } from "../lib/ports.js";

const { check, runChecks } = createCheckHarness();

const SAMPLE = [
  "  sl  local_address                        rem_address              st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1",
  "   1: 0100007F:0035 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 23456 1",
  "   2: 00000000:1F90 00000000:0000 01 00000000:00000000 00:00000000 00000000  1000        0 34567 1",
  "   3: 00000000:0000 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 45678 1",
].join("\n");

check("state 0A (LISTEN) is the only state collected", () => {
  assert.deepEqual(parseListeningPorts(SAMPLE), [53, 8080]);
});

check("a failed scan is undefined, while an empty successful scan is []", async () => {
  assert.equal(
    await scanListeningPorts({ exec: () => Promise.reject(new Error("agent down")) }),
    undefined,
    "an agent failure is not 'no ports'",
  );
  assert.equal(
    await scanListeningPorts({ exec: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }) }),
    undefined,
    "a non-zero scan is a failed scan",
  );
  assert.deepEqual(
    await scanListeningPorts({ exec: async () => ({ exitCode: 0, stdout: Buffer.from("  sl  local_address rem_address   st\n"), stderr: Buffer.alloc(0) }) }),
    [],
    "a successful empty scan is an empty list",
  );
});

check("the scan bounds the capture it asks from the agent and opts out of idle touch", async () => {
  /** @type {unknown} */
  let request;
  await scanListeningPorts({
    exec: async (asked) => {
      request = asked;
      return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  });
  assert.equal(/** @type {{ maxOutputBytes?: number }} */ (request).maxOutputBytes, 1_000_000);
  assert.equal(/** @type {{ touchIdle?: boolean }} */ (request).touchIdle, false);
});

check("ports come back ascending and deduplicated", () => {
  const text = [
    "  sl  local_address rem_address st",
    "   0: 00000000:0050 00000000:0000 0A 0",
    "   1: 00000000:0016 00000000:0000 0A 0",
    "   2: 00000000:0050 00000000:0000 0A 0",
  ].join("\n");
  assert.deepEqual(parseListeningPorts(text), [22, 80]);
});

check("a missing file's empty body parses to no ports", () => {
  assert.deepEqual(parseListeningPorts(""), []);
});

check("the script reads both tcp and tcp6 independently, tolerating a missing tcp6", () => {
  if (process.platform === "win32") return;
  const scratch = mkdtempSync(join(tmpdir(), "dsh-ports-"));
  try {
    const tcp = SAMPLE;
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000000000000:1BB 00000000000000000000000000000000:0000 0A 0:0 0:0 00:0 0 0 0 999 1",
    ].join("\n");
    writeFileSync(join(scratch, "tcp"), tcp);
    const run = () => spawnSync("sh", ["-c", procNetScript().replaceAll("/proc/net", scratch), "ports"], { encoding: "utf8" });
    const missing6 = run();
    assert.equal(missing6.status, 0, missing6.stderr);
    assert.deepEqual(parseListeningPorts(missing6.stdout), [53, 8080], "IPv6 absence must not discard IPv4 listeners");
    writeFileSync(join(scratch, "tcp6"), tcp6);
    const both = run();
    assert.equal(both.status, 0, both.stderr);
    assert.deepEqual(parseListeningPorts(both.stdout), [53, 443, 8080]);
    // A per-file read error is tolerated while the other family still parses.
    rmSync(join(scratch, "tcp6"));
    mkdirSync(join(scratch, "tcp6"));
    const bad6 = run();
    assert.equal(bad6.status, 0, bad6.stderr);
    assert.deepEqual(parseListeningPorts(bad6.stdout), [53, 8080]);
    // Neither file readable is a failed scan, not "no ports listening".
    rmSync(join(scratch, "tcp"));
    rmSync(join(scratch, "tcp6"), { recursive: true, force: true });
    assert.notEqual(run().status, 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

check("a failing runner yields an empty snapshot, never a throw", async () => {
  const ports = await listeningPorts({ exec: () => Promise.reject(new Error("agent down")) });
  assert.deepEqual(ports, []);
});

check("a non-zero exit yields an empty snapshot too", async () => {
  const ports = await listeningPorts({
    exec: () => Promise.resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
  });
  assert.deepEqual(ports, []);
});

await runChecks("ports");
