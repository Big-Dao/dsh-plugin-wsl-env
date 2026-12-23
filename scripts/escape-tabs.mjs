/**
 * Escape raw tab characters that appear inside JavaScript string literals
 * without touching any other lexical context.
 *
 * The built client bundle is generated from `client/` by esbuild. Bundled
 * character-entity tables carry a raw tab inside an ordinary string literal;
 * replacing it with the `\t` escape keeps the same runtime value and keeps the
 * generated file within the repository's no-tab text rule. A blind global
 * `.replace(/\t/g, "\\t")` is unsafe, though: a raw tab in indentation is
 * whitespace and escaping it breaks syntax, while a raw tab inside a template
 * literal's raw text or a tagged template is observable.
 *
 * This scanner walks the bundle with enough of the ECMAScript lexical grammar
 * to tell ordinary single/double-quoted string literals from comments,
 * template literals (including nested `${...}` expressions), regular
 * expression literals and code. Raw tabs inside ordinary string literals are
 * escaped; a raw tab anywhere else throws, so a future generator change fails
 * the build loudly instead of silently corrupting the emitted program.
 *
 * @module dsh-plugin-wsl-env/escape-tabs
 */

const IDENTIFIER_START = /[A-Za-z_$]/u;
const IDENTIFIER_PART = /[\w$]/u;
const NUMBER_PART = /[0-9A-Za-z_.]/u;
const WHITESPACE = new Set([" ", "\n", "\r", "\f", "\v", "\u00a0", "\ufeff"]);

/**
 * Keywords after which a `/` starts a regular expression literal, not a
 * division operator. Property names after `.` never qualify (handled by the
 * scanner's `afterDot` flag).
 */
const REGEX_AFTER_KEYWORD = new Set([
  "await", "case", "delete", "do", "else", "in", "instanceof", "new", "of",
  "return", "throw", "typeof", "void", "yield",
]);

/**
 * Replace every raw tab inside a single- or double-quoted JavaScript string
 * literal with the two-character `\t` escape, leaving every other character
 * untouched.
 *
 * @param {string} source - generated JavaScript text (LF line endings).
 * @returns {string} the same program with string-literal tabs escaped.
 * @throws {Error} when a raw tab occurs in any other lexical context, or the
 *   input ends inside a string, template, comment or regular expression.
 */
export function escapeStringLiteralTabs(source) {
  /** @type {string[]} */
  const chunks = [];
  let index = 0;
  let line = 1;
  let column = 1;
  let regexAllowed = true;
  let afterDot = false;

  /** @param {string} message - what went wrong. @returns {never} */
  const fail = (message) => {
    throw new Error(`escape-tabs: ${message} at line ${line}, column ${column}`);
  };
  /** @returns {string} the character at the scan position, or "". */
  const current = () => source.charAt(index);
  /** @param {number} offset - lookahead distance. @returns {string} that character, or "". */
  const peek = (offset) => source.charAt(index + offset);
  /** @returns {string} the consumed character. */
  const advance = () => {
    const char = source.charAt(index);
    if (char === "") fail("unexpected end of input");
    index += 1;
    if (char === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return char;
  };
  /** @returns {string} the consumed character, also appended to the output. */
  const take = () => {
    const char = advance();
    chunks.push(char);
    return char;
  };

  /** @returns {void} */
  const skipLineComment = () => {
    take();
    take();
    while (current() !== "" && current() !== "\n") {
      if (current() === "\t") fail("raw tab character in a line comment");
      take();
    }
  };

  /** @returns {void} */
  const skipBlockComment = () => {
    take();
    take();
    while (current() !== "") {
      if (current() === "\t") fail("raw tab character in a block comment");
      if (current() === "*" && peek(1) === "/") {
        take();
        take();
        return;
      }
      take();
    }
    fail("unterminated block comment");
  };

  /**
   * Scan one ordinary string literal.
   * @param {string} quote - the opening quote character.
   * @returns {void}
   */
  const scanString = (quote) => {
    take();
    while (current() !== "") {
      const char = current();
      if (char === "\\") {
        take();
        if (current() === "") fail("unterminated string literal");
        take();
        continue;
      }
      if (char === quote) {
        take();
        return;
      }
      if (char === "\n" || char === "\r") fail("unterminated string literal");
      if (char === "\t") {
        advance();
        chunks.push("\\t");
        continue;
      }
      take();
    }
    fail("unterminated string literal");
  };

  /** @returns {void} */
  const scanRegex = () => {
    take();
    let inClass = false;
    while (current() !== "") {
      const char = current();
      if (char === "\n" || char === "\r") fail("unterminated regular expression literal");
      if (char === "\\") {
        take();
        if (current() === "") fail("unterminated regular expression literal");
        take();
        continue;
      }
      if (char === "\t") fail("raw tab character in a regular expression literal");
      if (char === "[") {
        inClass = true;
        take();
        continue;
      }
      if (char === "]") {
        inClass = false;
        take();
        continue;
      }
      if (char === "/" && !inClass) {
        take();
        while (/[A-Za-z]/u.test(current())) take();
        return;
      }
      take();
    }
    fail("unterminated regular expression literal");
  };

  /**
   * Scan a template literal, recursing into each `${...}` expression.
   * @returns {void}
   */
  const scanTemplate = () => {
    take();
    while (current() !== "") {
      const char = current();
      if (char === "\\") {
        take();
        if (current() === "") fail("unterminated template literal");
        take();
        continue;
      }
      if (char === "`") {
        take();
        return;
      }
      if (char === "$" && peek(1) === "{") {
        take();
        take();
        scanCode(true);
        continue;
      }
      if (char === "\t") fail("raw tab character in a template literal");
      take();
    }
    fail("unterminated template literal");
  };

  /**
   * Scan JavaScript code until end of input, or until the brace that closes
   * the enclosing template expression when `stopAtClosingBrace` is set.
   * @param {boolean} stopAtClosingBrace - stop after the first unmatched `}`.
   * @returns {void}
   */
  const scanCode = (stopAtClosingBrace) => {
    let braceDepth = 0;
    while (current() !== "") {
      const char = current();
      if (char === "\t") fail("raw tab character outside a single- or double-quoted string literal");
      if (WHITESPACE.has(char)) {
        take();
        continue;
      }
      if (char === "/") {
        const next = peek(1);
        if (next === "/") {
          skipLineComment();
          continue;
        }
        if (next === "*") {
          skipBlockComment();
          continue;
        }
        if (regexAllowed) {
          scanRegex();
          regexAllowed = false;
          afterDot = false;
          continue;
        }
        take();
        regexAllowed = true;
        afterDot = false;
        continue;
      }
      if (char === "\"" || char === "'") {
        scanString(char);
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if (char === "`") {
        scanTemplate();
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if (/[0-9]/u.test(char)) {
        while (current() !== "" && NUMBER_PART.test(current())) take();
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if (IDENTIFIER_START.test(char) || char.charCodeAt(0) > 127) {
        let word = "";
        while (current() !== "") {
          const part = current();
          if (!(IDENTIFIER_PART.test(part) || part.charCodeAt(0) > 127)) break;
          word += take();
        }
        regexAllowed = !afterDot && REGEX_AFTER_KEYWORD.has(word);
        afterDot = false;
        continue;
      }
      if (char === ".") {
        take();
        regexAllowed = false;
        afterDot = true;
        continue;
      }
      if (char === "{") {
        take();
        braceDepth += 1;
        regexAllowed = true;
        afterDot = false;
        continue;
      }
      if (char === "}") {
        take();
        if (stopAtClosingBrace && braceDepth === 0) {
          regexAllowed = false;
          afterDot = false;
          return;
        }
        if (braceDepth > 0) braceDepth -= 1;
        regexAllowed = true;
        afterDot = false;
        continue;
      }
      if (char === ")" || char === "]") {
        take();
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      if ((char === "+" || char === "-") && peek(1) === char) {
        take();
        take();
        regexAllowed = false;
        afterDot = false;
        continue;
      }
      take();
      regexAllowed = true;
      afterDot = false;
    }
    if (stopAtClosingBrace) fail("unterminated template expression");
  };

  scanCode(false);
  const result = chunks.join("");
  if (result.includes("\t")) fail("raw tab character remains after escaping");
  return result;
}
