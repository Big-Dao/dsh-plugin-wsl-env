/**
 * Peer-free local state persistence helpers: resolving `$DSH_HOME` consistently
 * and writing JSON files atomically through a same-directory temporary file.
 *
 * This is a TypeScript source built to `lib/state-io.js`; edit THIS file and
 * run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/state-io
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** Resolve the DSH home directory from `DSH_HOME`, falling back to `<home>/.dsh`. */
export function resolveDshHome(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const configured = env.DSH_HOME?.trim() ?? "";
  return configured.length > 0 ? configured : join(home, ".dsh");
}

/** Write JSON atomically via a same-directory temp file and `renameSync`. */
export function atomicWriteJson(
  filePath: string,
  value: unknown,
  options: { mode?: number; pretty?: boolean } = {},
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const text = options.pretty === false
    ? JSON.stringify(value)
    : `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(temp, text, { encoding: "utf8", mode: options.mode ?? 0o600 });
  renameSync(temp, filePath);
}
