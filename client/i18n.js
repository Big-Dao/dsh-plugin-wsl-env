/**
 * Template translator, check-title/description formatters, and reactive locale hook.
 */

import { en, zh } from "./catalogs.js";
import { service } from "./shared.js";

/**
 * Render one catalog template in a dictionary, substituting `{name}` params.
 * A key the dictionary lacks falls back to English, then to the key itself,
 * so a missing translation never blanks the UI.
 * @param {Record<string, string>} dict - the active dictionary.
 * @param {string} key - the catalog key.
 * @param {Record<string, unknown>} [params] - the template params.
 * @returns {string} the rendered text.
 */
export const renderTemplate = (dict, key, params) => {
  const template = dict[key] ?? en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (match, /** @type {string} */ name) => {
    const value = params === undefined ? undefined : params[name];
    return value === undefined ? match : String(value);
  });
};

/**
 * Map the harness active language onto a shipped catalog: `zh*` renders
 * Chinese, everything else English (the plugin ships only en/zh).
 * @param {string} active - the locale service's active language id.
 * @returns {Record<string, string>} the dictionary to render in.
 */
export const dictFor = (active) => (/^zh/iu.test(active) ? zh : en);

/**
 * A translate function for the current language, without a subscription.
 * Used where a hook is not available (the session-header menu resolve).
 * @param {ClientServiceHost} ctx - client root context.
 * @returns {ClientTranslate} the translate function.
 */
export const makeT = (ctx) => {
  const locale = service(ctx, "locale");
  const dict = dictFor(locale === undefined ? "zh" : locale.getLocale().active);
  return (key, params) => renderTemplate(dict, key, params);
};

/**
 * Bind `useTranslate` to the host-provided React hooks for this factory load.
 * @param {ReactApi} react - the harness React API from `require("react")`.
 * @returns {(ctx: ClientServiceHost) => ClientTranslate} the `useTranslate` hook.
 */
export function createUseTranslate(react) {
  const { useState, useEffect } = react;
  /**
   * A translate function that follows the harness locale: it re-renders the
   * calling component on every language change. Without the locale service it
   * keeps the historical Chinese so the loader/browser stand-ins do not drift.
   * @param {ClientServiceHost} ctx - client root context.
   * @returns {ClientTranslate} the translate function.
   */
  return (ctx) => {
    const locale = service(ctx, "locale");
    const [, setRevision] = useState(0);
    useEffect(() => {
      if (locale === undefined) return undefined;
      return locale.subscribe(() => { setRevision((previous) => previous + 1); });
    }, [locale]);
    const dict = dictFor(locale === undefined ? "zh" : locale.getLocale().active);
    return (key, params) => renderTemplate(dict, key, params);
  };
}

/**
 * The localized title for a check id. A catalog miss renders the key itself,
 * so that case falls back to the report's own title (or the id) instead of
 * leaking a raw `check.…title` key into the panel.
 * @param {ClientTranslate} t - the active translate function.
 * @param {string} id - the check id.
 * @param {string} [fallback] - the report's title, when it carries one.
 * @returns {string} the localized title, or the fallback/id.
 */
export const checkTitle = (t, id, fallback) => {
  const key = `check.${id}.title`;
  const text = t(key);
  return text === key ? (fallback ?? id) : text;
};

/**
 * The localized one-line description for a check id, or "" when the catalog
 * has no entry (an unknown id stays understandable through its title alone).
 * @param {ClientTranslate} t - the active translate function.
 * @param {string} id - the check id.
 * @returns {string} the description, or empty.
 */
export const checkDesc = (t, id) => {
  const key = `check.${id}.desc`;
  const text = t(key);
  return text === key ? "" : text;
};

/**
 * The localized section name, falling back to the raw id for an unknown one.
 * @param {ClientTranslate} t - the active translate function.
 * @param {string} section - the doctor section id.
 * @returns {string} the localized name.
 */
export const sectionName = (t, section) => {
  const key = `section.${section}`;
  const text = t(key);
  return text === key ? section : text;
};
