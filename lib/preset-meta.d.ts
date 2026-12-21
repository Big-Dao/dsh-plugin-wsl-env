/**
 * Localize the shipped display metadata of the WSL agent presets (#160).
 *
 * The preset registry intentionally never translates user-authored metadata:
 * the `name` and `description` a preset declaration carries are returned
 * verbatim. The WSL presets are declared in `cordis.patch.yml` with Chinese
 * copy, so an English-locale Harness showed that Chinese name in the mode
 * selector and the session header. The registry compares only its own built-in
 * ids against its dictionaries, and `wsl` is not one of them.
 *
 * This row keeps the declaration as the single source of truth and wraps the
 * registry's read methods: a shipped Chinese name/description is presented in
 * English when the app language is not Chinese. Metadata that does not equal
 * the shipped copy belongs to the operator and is returned untouched, and the
 * Chinese UI keeps the declaration's own text. Only a preset row, roster,
 * document or inventory that the registry actually returns is copied; every
 * other value passes through by reference.
 *
 * The row follows the app locale the same way the rest of the plugin does
 * (`installMessagesLocale`): it reads the `locale` settings entry via the
 * optional `settings` injection and re-reads on its
 * `settings/document-updated`. A language switch emits the existing
 * `settings/document-updated` notification for the preset registry namespace,
 * which makes the client re-read the roster and update its labels live.
 *
 * This is a TypeScript source built to `lib/preset-meta.js`; edit THIS file
 * and run `pnpm run build` — the artifact under `lib/` is generated, and
 * `pnpm test` fails when it drifts.
 *
 * @module dsh-plugin-wsl-env/preset-meta
 */
import type { Context } from "@deepseek-ai/cordis";
import { messagesLocale } from "./messages.js";
export declare const name = "wsl-preset-meta";
export declare const inject: string[];
type MessagesLocale = ReturnType<typeof messagesLocale>;
/**
 * Localize one preset roster row (`id`, `name?`, `description?`).
 * @param row - a registry roster/listing row.
 * @param locale - the active plugin locale; defaults to the module's current locale.
 * @returns a localized shallow copy, or the original row when nothing changed.
 */
export declare function localizePresetRow<T>(row: T, locale?: MessagesLocale): T;
/**
 * Localize one preset document (`agentPreset`, `name?`, `description?`).
 * @param document - the value returned by the registry's document read.
 * @param locale - the active plugin locale; defaults to the module's current locale.
 * @returns a localized shallow copy, or the original value when nothing changed.
 */
export declare function localizePresetDocument<T>(document: T, locale?: MessagesLocale): T;
/**
 * Install the preset-metadata wrappers on one registry service.
 * @param service - the registry service instance.
 * @returns a disposer that removes every wrapper this call installed.
 */
export declare function installPresetMeta(service: object): () => void;
/**
 * Mount the preset display-metadata row.
 * @param ctx - the row's context.
 */
export declare function apply(ctx: Context): void;
export {};
