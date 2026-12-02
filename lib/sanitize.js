/**
 * Build a function that applies the `sanitizeStrings` rules to terminal output.
 * Patterns are compiled once, and a bad pattern fails at startup.
 *
 * This is cosmetic, not a security boundary: the person has a shell in the
 * container, and a match split across two output chunks is not replaced.
 */
export function createSanitizer(rules = []) {
  const compiled = rules.map((rule, index) => {
    if (!rule || typeof rule.pattern !== 'string') {
      throw new Error(`sanitizeStrings[${index}] needs a "pattern" string.`);
    }
    try {
      return { regex: new RegExp(rule.pattern, 'gi'), replacement: rule.replacement || '<*****>' };
    }
    catch (error) {
      throw new Error(`sanitizeStrings[${index}] has an invalid pattern: ${error.message}`);
    }
  });

  return (text) => compiled.reduce((out, { regex, replacement }) => out.replace(regex, replacement), text);
}
