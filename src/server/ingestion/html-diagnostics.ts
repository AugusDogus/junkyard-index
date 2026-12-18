/**
 * Compact, safe diagnostic summary of an unexpected HTML document (byte length,
 * `<title>`, and short visible text snippet) so production errors identify
 * challenge/interstitial/error pages without dumping raw HTML.
 */
export function htmlDiagnosticSummary(raw: string): string {
  const bytes = Buffer.byteLength(raw);
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(raw);
  const title = titleMatch
    ? titleMatch[1]!
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80)
    : "";
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)(?:<\/body\s*>|$)/i.exec(raw);
  const textSource = bodyMatch ? bodyMatch[1]! : raw;
  const snippet = textSource
    .replace(/<!--[\s\S]*?-->|<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return `bytes=${bytes}, title=${JSON.stringify(title || "none")}, snippet=${JSON.stringify(snippet || "empty")}`;
}
