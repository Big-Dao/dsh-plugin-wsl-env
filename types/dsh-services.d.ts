/**
 * Loads the `@deepseek-ai/*` packages' `declare module '@deepseek-ai/cordis'`
 * augmentations so `ctx.fs`, `ctx.subprocess`, `ctx.sandbox`,
 * `ctx.sandboxPolicy`, and `ctx.directoryPicker` are typed on the context for
 * both `tsc --noEmit` (`tsconfig.json`) and the build program (`tsconfig.build.json`).
 *
 * `@deepseek-ai/dsh-sandbox-policy` is not imported directly in `src/` or
 * `test/`, so this file keeps its augmentation visible; the remaining entries
 * ensure the `checkJs` program sees them even in files that do not import the
 * peer directly. It ships nowhere (`package.json` `files` does not list it).
 *
 * The `-local` implementation packages intentionally augment nothing: the
 * augmentations live on the abstract service packages their base classes
 * come from.
 *
 * @module check-only
 */

/// <reference types="@deepseek-ai/dsh-fs" />
/// <reference types="@deepseek-ai/dsh-subprocess" />
/// <reference types="@deepseek-ai/dsh-sandbox" />
/// <reference types="@deepseek-ai/dsh-sandbox-policy" />
/// <reference types="@deepseek-ai/dsh-host-directory-picker" />
