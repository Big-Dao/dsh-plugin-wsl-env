/**
 * SubprocessHandle adapter for workspace-files searches in remote WSL
 * workspaces. The official search service still spawns packaged ripgrep via
 * `ctx.subprocess`; this handle runs `rg` inside the registered execution
 * host and exposes its collected result through the streaming handle surface
 * the search consumer reads.
 *
 * @module dsh-plugin-wsl-env/remote-search
 */
import type { SubprocessHandle, SubprocessSpawnSpec } from "@deepseek-ai/dsh-subprocess";
import type { WslRemoteCommandResult } from "./exec-host-files.js";
/**
 * Build a SubprocessHandle that starts one remote `rg` command. The handle is
 * returned synchronously; its stdout is a real readable stream fed from the
 * execution-host result and `done` settles with rg's exit facts.
 *
 * @param spec - original subprocess spawn request.
 * @param run - executes the rewritten argv in the WSL workspace root.
 * @returns synthetic handle for the official workspace search consumer.
 */
export declare function createRemoteSearchHandle(spec: SubprocessSpawnSpec, run: (argv: readonly string[], cwd: string, signal: AbortSignal) => Promise<WslRemoteCommandResult>, argv: readonly string[], cwd: string): SubprocessHandle;
