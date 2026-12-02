/** Only literal, unconditional source declarations establish ownership.
 * Strings, comments and templates cannot supply declarations. Other binding
 * syntax, including regex/division in a binding script, fails closed.
 */
export function sourceClaims(script: string): { suppliers: string[]; homes: string[] } | null {
  const tokens: string[] = [];

  const lexical =
    /\/\*[\s\S]*?(?:\*\/|$)|(?:\/\/|<!--)[^\r\n\u2028\u2029]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`|[a-z_$][\w$]*|[^\s]/gi;

  for (const [token] of script.matchAll(lexical)) {
    if (token.startsWith("/*")) {
      if (!token.endsWith("*/")) return null;
    } else if (!token.startsWith("//") && !token.startsWith("<!--")) {
      if (
        ["'", '"', "`", "/", "\\"].includes(token) ||
        (token.startsWith("`") && token.includes("${"))
      )
        return null;
      tokens.push(token);
    }
  }

  const suppliers: string[] = [],
    homes: string[] = [];

  const nesting: string[] = [];

  const opening = new Map([
    ["}", "{"],
    [")", "("],
    ["]", "["],
  ]);

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];

    if (token === "urgid" || token === "iisHomeUrl") {
      const literal = tokens[index + 2] ?? "";

      if (
        nesting.length !== 0 ||
        !["var", "let", "const"].includes(tokens[index - 1] ?? "") ||
        (index !== 1 && tokens[index - 2] !== ";") ||
        tokens[index + 1] !== "=" ||
        !/^(['"])[^'"\\\r\n]*\1$/.test(literal) ||
        tokens[index + 3] !== ";"
      )
        return null;
      (token === "urgid" ? suppliers : homes).push(literal.slice(1, -1));
    }

    if (token && ["{", "(", "["].includes(token)) nesting.push(token);

    const expected = opening.get(token ?? "");

    if (expected && nesting.pop() !== expected) return null;
  }

  return nesting.length === 0 ? { suppliers, homes } : null;
}
