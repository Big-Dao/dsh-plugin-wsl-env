/**
 * The filesystem provider's POLICY DECISIONS, extracted from
 * `lib/index.js` so they are unit-testable in a bare checkout: which paths are
 * refused for naming another distro, which reads and changes an operator's
 * `denyReads` list hides, which mode refuses a mutation outright,
 * which write guards refuse which intents, and how a substrate failure maps
 * onto the refusal the tool layer surfaces. Pure in, descriptor out — no I/O,
 * no peers (the provider wraps these descriptors in `FsError` at one choke
 * point, keeping the peer import out of this module and the decisions honest).
 *
 * Every message here is model-facing and must stay byte-identical to what the
 * provider produced before the extraction — the tool layer and the model match
 * on these strings.
 *
 * This is a TypeScript source built to `lib/fs-decisions.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/fs-decisions
 */
/** A refusal descriptor the provider wraps in `FsError` at one choke point. */
export interface Refusal {
    /** The model-facing refusal text. */
    message: string;
    /** The `FS_*` token. */
    code: string;
}
/**
 * The worldPath decision: a path that resolves into another WSL distro is
 * refused while `restrictToDistro` holds — deliberately NOT a sandbox denial,
 * because no wider permission can lift a configuration choice.
 *
 * @param input - the decision's inputs.
 * @returns the refusal, or null to proceed.
 */
export declare function outsideDistroRefusal({ path, world, distro, restrictToDistro }: {
    path: string;
    world: string;
    distro: string;
    restrictToDistro: boolean;
}): Refusal | null;
/**
 * The read guard's decision.
 *
 * @param displayPath - the caller-facing path for the message.
 * @returns the refusal descriptor.
 */
export declare function readDeniedRefusal(displayPath: string): Refusal;
/**
 * The change guard's decision: a write, an edit, a patch, a removal or either
 * end of a move whose physical path is hidden is refused before anything is
 * read or written. The kernel mask already fails the change itself; refusing
 * it here is what keeps the read that precedes it from ever answering.
 *
 * @param displayPath - the caller-facing path for the message.
 * @returns the refusal descriptor.
 */
export declare function modifyDeniedRefusal(displayPath: string): Refusal;
/**
 * The mutationAgent decision: does THIS mutation route to the confined
 * resident? An absent policy (caller pre-checked), a disabled sandbox, and an
 * approved escalation all address the plain resident — which is what those
 * mean.
 *
 * @param input - the decision's inputs.
 * @returns true when the mutation belongs to the confined resident.
 */
export declare function isConfinedMutation({ policy, sandboxEnabled }: {
    policy: {
        mode: string;
        workspaceRoot: string;
    } | undefined;
    sandboxEnabled: boolean;
}): boolean;
/**
 * The mutationAgent decision for a policy whose workspace names another
 * distro: refused with the shell's `throwIfPolicyWorkspaceInAnotherDistro`
 * verdict, so both planes carry one fence. Only the confined path binds the
 * root, but the mirror is total — the command plane refuses the same policy
 * regardless of mode, and a policy naming a foreign workspace is the same
 * configuration error however the mutation is graded. Deliberately
 * `FS_OUTSIDE_DISTRO`, the same species as {@link outsideDistroRefusal}: a
 * configuration choice no wider permission lifts.
 *
 * @param input - the decision's inputs.
 * @returns the refusal, or null to proceed.
 */
export declare function policyWorkspaceDistroRefusal({ workspace, distro }: {
    workspace: string;
    distro: string;
}): Refusal | null;
/**
 * The moveFile decision for two endpoints in two distros: refused. A move is
 * one rename inside ONE distro — the source's — and the destination's Linux
 * path applied there lands the file at that path in the WRONG distro, over
 * whatever already sat at it. No wider permission makes one rename cross
 * distros, so, like the other distro fences, this is not `FS_SANDBOX_DENIED`.
 *
 * A target outside every distro share carries no distro; such a pair is not
 * this decision's to refuse.
 *
 * @param input - the decision's inputs.
 * @returns the refusal, or null to proceed.
 */
export declare function crossDistroMoveRefusal({ source, destination, sourceDistro, destinationDistro }: {
    /** The source's display path, for the message. */
    source: string;
    /** The destination's display path, for the message. */
    destination: string;
    /** The distro the source resolves into, when it is a distro share path. */
    sourceDistro: string | undefined;
    /** The distro the destination resolves into, when it is a distro share path. */
    destinationDistro: string | undefined;
}): Refusal | null;
/**
 * A move endpoint the distro substrate cannot name: the Windows-side spelling
 * of a path that is neither a distro share nor a drive letter (another UNC
 * share, a relative word). A drive letter IS translatable (`C:\\x` →
 * `/mnt/c/x`) and is not refused here; the provider translates it.
 *
 * @param endpoint - `source` or `destination`, for the message.
 * @param path - the endpoint's display path.
 * @returns the refusal.
 */
export declare function unnamedMoveEndpointRefusal({ endpoint, path }: {
    endpoint: "source" | "destination";
    path: string;
}): Refusal;
/**
 * The mode-level mutation decision: `read-only` refuses every write outright;
 * `danger-full-access` is the approved escalation and refuses nothing.
 * `workspace-write` refuses nothing HERE — its containment check needs the
 * fresh target and runs in the provider.
 *
 * @param mode - the resolved policy mode.
 * @param displayPath - the caller-facing path for the message.
 * @returns the refusal, or null to proceed.
 */
export declare function mutationModeRefusal(mode: string, displayPath: string): Refusal | null;
/**
 * The containment denial for a `workspace-write` mutation whose fresh target
 * sat under no writable root.
 *
 * @param displayPath - the caller-facing path for the message.
 * @returns the refusal descriptor.
 */
export declare function workspaceWriteDenial(displayPath: string): Refusal;
/**
 * The substrate configuration decision: the Windows-side share no longer
 * serves the file tools. Every distro read and write runs on the resident
 * agent, so no model-facing I/O crosses the 9p share at all — the share
 * backend it replaces was the one path that still could. The provider throws
 * this at construction time, before any session forms, so a profile carrying
 * the old value fails loudly with the migration instead of silently serving
 * I/O the configuration did not mean to allow.
 *
 * @param substrate - the configured substrate value; absent on a
 *   direct construction, which is not the retired share.
 * @returns the refusal, or null to proceed.
 */
export declare function shareSubstrateRefusal(substrate?: string): {
    message: string;
} | null;
/**
 * The substrate failure mapping: what the tool layer should surface for an
 * error that crossed the `ctx.fs` seam. A coded refusal keeps its code and
 * message byte-for-byte; anything else is the substrate being UNAVAILABLE —
 * the resident agent that serves every distro read and write is out — and the
 * message names the recovery path, because there is no fallback I/O for it to
 * point at.
 *
 * @param error - what the substrate raised.
 * @returns the refusal the provider wraps in `FsError`.
 */
export declare function substrateFailure(error: unknown): {
    message: string;
    code: string;
    cause: unknown;
};
