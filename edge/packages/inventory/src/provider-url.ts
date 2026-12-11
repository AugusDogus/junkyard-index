/** An unparseable provider URL has no destination. Safari 16 lacks URL.canParse. */
export function parseProviderUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}
