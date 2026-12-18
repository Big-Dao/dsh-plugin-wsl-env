/**
 * The fake residents' shared teardown.
 *
 * Three script-style suites (fsio-agent, fs-substrate, agent-fs-script) each
 * embed a fake resident over the real agent script and carried a
 * byte-identical `close()`. A resident that ignores SHUTDOWN must not wedge
 * teardown: the exit is awaited under a deadline, then the child is killed,
 * and only then is the scratch dir removed — without the bound a cleanup
 * failure is a file-level hang no assertion can report. The lifecycle
 * itself lives in `child-lifecycle.mjs`, shared with the other agent suites.
 *
 * @module dsh-plugin-wsl-env/test/resident-close
 */
import { rmSync } from "node:fs";
import { shutdownChild } from "./child-lifecycle.mjs";

/**
 * Close one fake resident and remove its scratch dir.
 *
 * @param {Parameters<typeof shutdownChild>[0]} child - the resident process (a spawned child or a fake over one).
 * @param {string} dir - the scratch directory it owned.
 */
export async function closeResident(child, dir) {
  await shutdownChild(child);
  rmSync(dir, { recursive: true, force: true });
}
