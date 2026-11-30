function normalizeWords(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function normalizeSearchToken(value: string): string {
  return normalizeWords(value).toLocaleLowerCase("en-US");
}

export function buildAdvancedSearchTokens(
  values: readonly (string | number | null | undefined)[],
): string[] {
  const tokens = new Set<string>();

  for (const value of values) {
    if (value === null || value === undefined) continue;
    const normalized = normalizeSearchToken(String(value));

    if (!normalized) continue;

    tokens.add(normalized);

    for (const word of normalized.split(/[^\p{L}\p{N}]+/u)) {
      if (word) tokens.add(word);
    }
  }

  return [...tokens];
}
