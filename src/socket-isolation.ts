/**
 * The socket surfaces a confined COMMAND must not reach, and the bwrap masks
 * that close them.
 *
 * The sandbox's mount profile confines file effects; it does not confine
 * process authority. A confined command can still talk to the user's systemd
 * manager (`$XDG_RUNTIME_DIR/bus`, `$XDG_RUNTIME_DIR/systemd/private`) and ask
 * it to start a unit outside the mount namespace, or connect to a container
 * daemon's socket and start a container outside it. Both are documented
 * escapes from the write fence ([SECURITY.md](../SECURITY.md)); `session-bus`
 * masks the user manager, `strict` adds the system bus and the container
 * sockets that exist and are writable for the distro user.
 *
 * The module is peer-free and splits into three pure pieces plus one probe:
 *
 *   1. {@link socketIsolationProbeScript} runs inside the distro and reports
 *      the runtime directory, the user-manager sockets, and the strict
 *      sockets that exist and the user can use.
 *   2. {@link parseSocketIsolationFacts} turns that output into facts.
 *   3. {@link socketMaskPaths} maps a mode plus facts to the absolute paths
 *      bwrap binds `/dev/null` over.
 *   4. {@link socketMasksFor} runs the probe once per `(wslPath, distro)` and
 *      keeps the facts for a short TTL; a probe failure is thrown, never read
 *      as "nothing to mask" — a configured isolation that silently disappears
 *      is worse than no isolation.
 *
 * The masks are a narrowing, not a closure. The distro user's other IPC
 * (`/proc`, a same-user process's sockets, the interop transport) remains;
 * `sandbox` enforcement stays `partial`, and [SECURITY.md](../SECURITY.md) says
 * so.
 *
 * This is a TypeScript source built to `lib/socket-isolation.js`; edit THIS
 * file and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/socket-isolation
 */

import { raceProbeAbort } from "./wsl.js";

/** The three socket-isolation stances a confined command profile can take. */
export type SocketIsolation = "off" | "session-bus" | "strict";

/** The values the config schema accepts, in display order. */
export const SOCKET_ISOLATION_VALUES: readonly SocketIsolation[] = ["off", "session-bus", "strict"];

/**
 * The WSL interop transport's directory, the one DIRECTORY a strict profile
 * shadows (with an empty tmpfs; the sockets take the `/dev/null` bind). It is
 * a mask like the sockets — present in the list only when the distro has it,
 * because bwrap must create the mount point on the host and fails the whole
 * start when it is missing (`[interop] enabled=false` distros).
 */
export const INTEROP_DIR = "/run/WSL";

/** What one in-distro probe learned about the socket surfaces. */
export interface SocketIsolationFacts {
  /** The distro user's runtime directory (`$XDG_RUNTIME_DIR` or `/run/user/<uid>`). */
  runtimeDir: string;
  /** The user systemd manager's sockets that exist (`bus`, `systemd/private`). */
  userSockets: string[];
  /** The strict-mode sockets that exist and the distro user can connect to. */
  strictSockets: string[];
  /** Whether the interop transport's directory exists to be shadowed. */
  interopDir: boolean;
}

/** A configured isolation that could not be resolved; the provider turns this into a fail-closed sandbox refusal. */
export class SocketIsolationError extends Error {
  /** The configured stance. */
  readonly mode: SocketIsolation;

  /**
   * @param mode - the configured stance.
   * @param message - the model-facing reason.
   */
  constructor(mode: SocketIsolation, message: string) {
    super(message);
    this.name = "SocketIsolationError";
    this.mode = mode;
  }
}

/**
 * The shell script the probe runs inside the distro. It prints one fact per
 * line: `R <runtimeDir>`, `U <user-manager socket>`, `S <strict socket>`.
 * Both user-manager and strict sockets are emitted as their `readlink -f`
 * physical paths, because binding `/dev/null` over a symlink path fails and
 * the target is the socket a client actually reaches. A socket path that
 * exists but cannot be canonicalized fails the whole probe (non-zero exit),
 * which the caller turns into a fail-closed sandbox refusal — never a raw
 * spelling that could miss the real socket.
 *
 * @returns the `sh -c` body.
 */
export function socketIsolationProbeScript(): string {
  return [
    'rt="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
    'printf \'R %s\\n\' "$rt"',
    '[ -d /run/WSL ] && printf \'I %s\\n\' /run/WSL',
    'resolve_socket() {',
    '  t=$(readlink -f "$1" 2>/dev/null) || return 1',
    '  case "$t" in /*) ;; *) return 1 ;; esac',
    '  printf \'%s\\n\' "$t"',
    '}',
    'for p in "$rt/bus" "$rt/systemd/private"; do',
    '  [ -S "$p" ] || continue',
    '  t=$(resolve_socket "$p") || exit 1',
    '  printf \'U %s\\n\' "$t"',
    'done',
    // Two families, because the daemons listen in one or the other: the
    // system-level sockets a rootful daemon owns under /run, and the ones a
    // ROOTLESS daemon keeps in the user's runtime directory — where a
    // non-root WSL user's podman, docker and buildkit live by default. A
    // list of the first family alone masked nothing on such a distro while
    // `podman --remote` still reached the user's own daemon.
    'for p in /run/dbus/system_bus_socket /run/docker.sock /var/run/docker.sock /run/podman/podman.sock /var/run/podman/podman.sock /run/containerd/containerd.sock /var/run/containerd/containerd.sock /run/crio/crio.sock /run/k3s/containerd/containerd.sock /run/buildkit/buildkitd.sock /run/cri-dockerd.sock "$rt/podman/podman.sock" "$rt/docker.sock" "$rt/buildkit/buildkitd.sock" "$rt/containerd/containerd.sock"; do',
    '  [ -S "$p" ] || continue',
    '  [ -w "$p" ] || continue',
    '  t=$(resolve_socket "$p") || exit 1',
    '  printf \'S %s\\n\' "$t"',
    "done",
  ].join("\n");
}

/**
 * Parse the probe's lines into facts.
 *
 * @param text - the probe's stdout.
 * @returns the facts; empty lists when a section is absent.
 */
export function parseSocketIsolationFacts(text: string): SocketIsolationFacts {
  const facts: SocketIsolationFacts = { runtimeDir: "", userSockets: [], strictSockets: [], interopDir: false };
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const tag = line.slice(0, space);
    const value = line.slice(space + 1).trim();
    if (value.length === 0 || !value.startsWith("/")) continue;
    if (tag === "R") facts.runtimeDir = value;
    else if (tag === "I") facts.interopDir = true;
    else if (tag === "U" && !facts.userSockets.includes(value)) facts.userSockets.push(value);
    else if (tag === "S" && !facts.strictSockets.includes(value)) facts.strictSockets.push(value);
  }
  return facts;
}

/**
 * The absolute paths a profile binds `/dev/null` over for one stance.
 *
 * @param mode - the configured stance.
 * @param facts - the distro's socket facts.
 * @returns the masks, deduplicated; empty for `off`.
 */
export function socketMaskPaths(mode: SocketIsolation, facts: SocketIsolationFacts): string[] {
  if (mode === "off") return [];
  const paths = [...facts.userSockets];
  if (mode === "strict") {
    paths.push(...facts.strictSockets);
    if (facts.interopDir) paths.push(INTEROP_DIR);
  }
  return [...new Set(paths)];
}

/**
 * Whether a mask list shadows the interop transport — the fact the callers
 * keyed their `maskInterop` on, now read from the list itself so a distro
 * without the directory never asks bwrap for a mount point it cannot make.
 *
 * @param masks - the resolved socket masks.
 * @returns true when `/run/WSL` is among them.
 */
export function masksInterop(masks: readonly string[]): boolean {
  return masks.includes(INTEROP_DIR);
}

/**
 * How long resolved facts stay fresh. A daemon started after the first
 * confined command (docker, podman, the user manager) adds a socket that a
 * process-lifetime cache would never mask; the TTL bounds that window while
 * still keeping a burst of commands to one probe.
 */
export const SOCKET_FACTS_TTL_MS = 60_000;

/** The successful facts, keyed by the exact transport + distro pair; a failure is not remembered. */
const factsCache = new Map<string, { at: number, pending: Promise<SocketIsolationFacts> }>();

/** Test hook: forget the remembered facts. */
export function resetSocketIsolationCache(): void {
  factsCache.clear();
}

/**
 * Resolve the socket masks for one distro and stance, running the in-distro
 * probe once per `(wslPath, distro)` and re-running it after
 * {@link SOCKET_FACTS_TTL_MS} so a socket that appears later is masked too.
 *
 * @param options - the stance, transport, distro and host runner.
 * @returns the masks; empty for `off`.
 * @throws {SocketIsolationError} when the stance is on and the probe cannot answer.
 */
export async function socketMasksFor(options: {
  mode: SocketIsolation;
  wslPath: string;
  distro: string;
  run: (argv: string[]) => Promise<string>;
  signal?: AbortSignal | undefined;
}): Promise<string[]> {
  if (options.mode === "off") return [];
  options.signal?.throwIfAborted();
  const key = `${options.wslPath}\u0000${options.distro}`;
  const now = Date.now();
  const cached = factsCache.get(key);
  let entry: { at: number, pending: Promise<SocketIsolationFacts> };
  if (cached === undefined || now - cached.at >= SOCKET_FACTS_TTL_MS) {
    const argv = [
      options.wslPath,
      ...(options.distro.length > 0 ? ["-d", options.distro] : []),
      "--exec",
      "sh",
      "-c",
      socketIsolationProbeScript(),
    ];
    const pending = options.run(argv).then((text) => {
      // The probe always prints `R <runtimeDir>` first, so an answer without
      // one is empty, truncated or foreign output. Parsed as-is it would be
      // remembered as "no sockets" for a whole TTL and every confined command
      // would run with the bus and `/run/WSL` unmasked, with no signal at all
      // — the same fail-closed rule `lib/deny-reads.js` applies to its count.
      const facts = parseSocketIsolationFacts(text);
      if (facts.runtimeDir.length === 0) {
        throw new Error(`the probe reported no runtime directory (${text.length} bytes of output)`);
      }
      return facts;
    });
    entry = { at: now, pending };
    factsCache.set(key, entry);
    pending.catch(() => {
      if (factsCache.get(key) === entry) factsCache.delete(key);
    });
  } else {
    entry = cached;
  }
  let facts: SocketIsolationFacts;
  try {
    facts = await raceProbeAbort(entry.pending, options.signal);
  } catch (error) {
    options.signal?.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    throw new SocketIsolationError(options.mode, `socketIsolation: ${options.mode} could not read the distro's socket facts (${reason}); fix the distro access or set socketIsolation: off to accept the partial boundary`);
  }
  options.signal?.throwIfAborted();
  return socketMaskPaths(options.mode, facts);
}
