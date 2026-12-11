const VIN_LENGTH = 17;
const VIN_SEARCH_PREFIX_MIN_LENGTH = 8;

function normalize(input: string): string {
  return input.trim().toUpperCase();
}

function toIndexTokens(vin: string): string[] {
  return [...normalize(vin)].map((character, position) => `${position}:${character}`);
}

// Exact tokens keep bare VIN searches at 8+ characters when Algolia's native
// prefix expansion is disabled. The full VIN is indexed separately.
function toSearchPrefixes(vin: string): string[] {
  const normalized = normalize(vin);

  return Array.from(
    {
      length: Math.max(0, Math.min(normalized.length, VIN_LENGTH) - VIN_SEARCH_PREFIX_MIN_LENGTH),
    },
    (_, offset) => normalized.slice(0, VIN_SEARCH_PREFIX_MIN_LENGTH + offset),
  );
}

export const VinTokens = { toIndexTokens, toSearchPrefixes } as const;
