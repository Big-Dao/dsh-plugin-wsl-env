/**
 * Cordis provider `environment-wsl`: registers one named WSL distro as an
 * official `ctx.execHosts` execution host using
 * `@deepseek-ai/dsh-exec-host/daemon.js` inside a distro-side `bwrap`
 * profile (and optional systemd user scope).
 *
 * This is a TypeScript source built to `lib/environment-wsl.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/environment-wsl
 */

import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { ExecHostRegistry } from "@deepseek-ai/dsh-exec-host";
import { validateDenyReadsConfig } from "./deny-reads.js";
import { validateAllowDevicesConfig } from "./allowed-devices.js";
import { registerConfiguredWritableRoots, validateWritableRootsByDistroConfig, validateWritableRootsConfig } from "./writable-roots.js";
import { markConfinedWslEnvironment, registerWslHost } from "./environment-watch.js";
import { createWslEnvironmentTransport } from "./environment-wsl-core.js";
import {
  WSL_ENVIRONMENT_SHARED_SCHEMA,
  buildWslEnvironmentTransportOptions,
  type WslEnvironmentSharedConfig,
} from "./environment-wsl-schema.js";

/** Configuration schema for {@link apply}. */
export interface WslEnvironmentConfig extends WslEnvironmentSharedConfig {
  /** Target WSL distro name (required). */
  distro: string;
  /** Optional handle override; defaults to `wsl-${distro}`. */
  handle: string;
  /** Optional user-facing label; defaults to `distro`. */
  displayName: string;
  /** WSL-native working directory inside the distro (Linux or same-distro UNC); empty defaults to distro home. */
  cwd: string;
  /** Explicit WSL-native Linux/same-distro UNC workspace root; defaults to cwd/home. */
  workspaceRoot: string;
}

export const name = "environment-wsl";
export const inject = ["execHosts"];

export const Config = z.object({
  distro: z.string().default(""),
  handle: z.string().default(""),
  displayName: z.string().default(""),
  cwd: z.string().default(""),
  workspaceRoot: z.string().default(""),
  ...WSL_ENVIRONMENT_SHARED_SCHEMA,
});

/**
 * Register a single configured WSL distro on `ctx.execHosts` and clean up
 * on Cordis scope disposal.
 *
 * @param ctx - Cordis plugin context providing `execHosts`.
 * @param config - validated plugin config.
 */
export function apply(ctx: Context, config: WslEnvironmentConfig): void {
  const distro = config.distro.trim();
  if (distro.length === 0) {
    throw new Error("environment-wsl: `distro` must be set to a non-empty WSL distro name (use environment-wsl-config for automatic distro discovery).");
  }
  validateDenyReadsConfig(config.denyReads);
  validateAllowDevicesConfig(config.allowDevices);
  validateWritableRootsConfig(config.writableRoots);
  validateWritableRootsByDistroConfig(config.writableRootsByDistro);
  const execHosts = ctx.get("execHosts") as ExecHostRegistry | undefined;
  if (execHosts === undefined) return;
  ctx.effect(() => registerConfiguredWritableRoots({ writableRoots: config.writableRoots, writableRootsByDistro: config.writableRootsByDistro, wslPath: config.wslPath }));
  const handleName = config.handle.trim() || `wsl-${distro}`;
  const displayName = config.displayName.trim() || distro;
  const transport = createWslEnvironmentTransport({
    distro,
    cwd: config.cwd.trim() || undefined,
    workspaceRoot: config.workspaceRoot.trim() || undefined,
    onDiagnostic: (message: string) => ctx.logger?.warn?.(message),
    ...buildWslEnvironmentTransportOptions(config),
  });
  const confined = config.sandbox && config.sandboxMode !== "danger-full-access";
  ctx.effect(() => {
    const unregister = execHosts.register(
      { handle: execHosts.handle(handleName), displayName },
      transport,
    );
    // Every WSL handle is recorded with its distro, confined or not: the shared
    // queries in wsl-hosts.ts recognise a custom `handle:` through this record,
    // where the `wsl-<distro>` convention cannot.
    const unrecord = registerWslHost(execHosts, handleName, distro);
    if (unrecord === undefined) {
      ctx.logger?.warn?.(`environment-wsl: could not record ${JSON.stringify(handleName)} in the WSL host registry; other rows fall back to the wsl- handle convention for it`);
    }
    const unmark = confined ? markConfinedWslEnvironment(execHosts, handleName) : () => {};
    return () => {
      unmark();
      unrecord?.();
      unregister();
    };
  }, `environment-wsl:${handleName}`);
}
