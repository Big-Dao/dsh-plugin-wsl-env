/**
 * The policy that decides when the native agent entry may be used again.
 *
 * Two residents choose an entry per start: the shared reader
 * (`lib/agent-shared.js`) and the session runtime (`lib/session-runtime.js`).
 * They must apply the same rule — a native start failure is a suspicion, not a
 * verdict; only a shell start that succeeds on the same `(transport, distro)`
 * is evidence, and it demotes the entry for a while rather than for good.
 * Keeping the rule here (pure, clock-injected) is what lets both residents and
 * their tests agree.
 *
 * This is a TypeScript source built to `lib/native-verdict.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/native-verdict
 */

/**
 * How long the native entry stays demoted once it failed a start that the
 * shell entry then made on the same `(transport, distro)`. A demotion is a
 * verdict about the moment, not the process — a reinstalled or resynced
 * binary, or a cache directory made executable, works without an app restart —
 * so the entry is tried again after this long; a still-broken one costs its
 * next start one failed round trip and is demoted again.
 */
export const NATIVE_DEMOTION_MS = 300_000;

/** What one `(transport, distro)`'s starts have said so far about its native entry. */
export interface NativeVerdict {
  /** The native entry failed its last start; the shell entry's next start decides. */
  suspect: boolean;
  /** When a demotion ends, epoch ms; 0 while the entry is not demoted. */
  demotedUntil: number;
}

/** @returns a verdict nothing has been said about yet. */
export function freshNativeVerdict(): NativeVerdict {
  return { suspect: false, demotedUntil: 0 };
}

/**
 * Whether a start may use the native entry. A suspicion says no: the next
 * start is the shell entry's, and its outcome is what turns the suspicion into
 * a verdict. A demotion says no until it ends.
 *
 * @param verdict - the resident's verdict.
 * @param now - the current time, epoch ms.
 * @returns true when the native entry may be tried.
 */
export function nativeEntryAllowed(verdict: NativeVerdict, now: number): boolean {
  if (verdict.suspect) return false;
  return verdict.demotedUntil <= now;
}

/**
 * Read one start's outcome into the verdict.
 *
 * A failed native start is a suspicion, not a verdict: a distro that is down
 * fails both entries alike, and must not retire a healthy binary. The shell
 * entry starting right after it is the evidence — same transport and distro,
 * one entry up and one down — and that is what demotes the native entry. A
 * native start that succeeds clears both.
 *
 * @param verdict - the resident's verdict; updated in place.
 * @param outcome - how the start ended, and with which entry.
 * @param now - the current time, epoch ms.
 */
export function recordStart(verdict: NativeVerdict, outcome: { ok: boolean, native: boolean }, now: number): void {
  if (outcome.ok) {
    if (outcome.native) {
      // The native entry itself works again: clear both the suspicion and the
      // demotion window left by any earlier verdict.
      verdict.suspect = false;
      verdict.demotedUntil = 0;
    } else if (verdict.suspect) {
      // Native failed and the shell entry succeeded on the same distro: that
      // is the evidence that demotes native for a while, not forever.
      verdict.demotedUntil = now + NATIVE_DEMOTION_MS;
      verdict.suspect = false;
    }
    return;
  }
  if (outcome.native) {
    // A native start failure is only a suspicion until the shell control is
    // tried on the same distro.
    verdict.suspect = true;
  } else if (verdict.suspect) {
    // Both entries failed: the outage was environmental (the distro was down),
    // so there is no evidence against the binary. Leaving suspect set used to
    // force a shell start after recovery, and that success then wrongly
    // demoted a healthy native entry for the full window.
    verdict.suspect = false;
  }
}
