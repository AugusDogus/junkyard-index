import { VehicleName } from "@junkyard-index/inventory/vehicle-name";

/**
 * Extra buyer-typed make nicknames and high-frequency misspellings handled at query time
 * alongside `@junkyard-index/inventory`'s `VehicleName` table (keeps PR site-only).
 */
const MAKE_QUERY_NICKNAMES: ReadonlyMap<string, readonly string[]> = new Map([
  ["mb", ["mercedes", "benz"]],
  ["chev", ["chevrolet"]],
  ["volkswagon", ["volkswagen"]],
  ["volswagon", ["volkswagen"]],
  ["cheverolet", ["chevrolet"]],
  ["chevolet", ["chevrolet"]],
]);

/**
 * Hyphen-omitted model codes and model-as-make aliases. Unlike pure make nicknames,
 * inventory may store either the glued form ("CRV") or the split form ("CR-V"), so
 * `search_tokens` keeps both forms.
 */
const MODEL_QUERY_ALIASES: ReadonlyMap<string, readonly string[]> = new Map([
  ["rangerover", ["range", "rover"]],
  ["minicooper", ["mini", "cooper"]],
  ["crv", ["cr", "v"]],
  ["hrv", ["hr", "v"]],
  ["crz", ["cr", "z"]],
  ["crx", ["cr", "x"]],
  ["frs", ["fr", "s"]],
  ["gtr", ["gt", "r"]],
  ["ctv", ["ct", "v"]],
]);

/**
 * Canonical single-word makes (and their single-word nicknames). A 1-word query for one of
 * these always lives in `words` and never needs `search_tokens`, so broad queries like "ford"
 * or "chevy" stay on the narrow `search.vehicle_match` table.
 */
const SINGLE_WORD_MAKES: ReadonlySet<string> = new Set([
  "acura",
  "amc",
  "audi",
  "bmw",
  "buick",
  "cadillac",
  "chevrolet",
  "chev",
  "chevy",
  "cheverolet",
  "chevolet",
  "chevrolette",
  "chrysler",
  "daewoo",
  "daihatsu",
  "datsun",
  "dodge",
  "eagle",
  "ferrari",
  "ferrary",
  "fiat",
  "ford",
  "genesis",
  "geo",
  "gmc",
  "honda",
  "hummer",
  "hyundai",
  "infiniti",
  "infinity",
  "international",
  "isuzu",
  "jaguar",
  "jeep",
  "kia",
  "landrover",
  "lexus",
  "lincoln",
  "mazda",
  "mb",
  "mbenz",
  "mercedes",
  "mercury",
  "mg",
  "mini",
  "mitsubishi",
  "mitsibishi",
  "nissan",
  "nissian",
  "oldsmobile",
  "oldmobile",
  "opel",
  "peterbilt",
  "peterbuilt",
  "peugeot",
  "plymouth",
  "pontiac",
  "porsche",
  "ram",
  "saab",
  "saturn",
  "scion",
  "subaru",
  "suzuki",
  "toyota",
  "triumph",
  "volkswagen",
  "volkswagon",
  "volswagon",
  "volvo",
  "vw",
]);

export interface QueryAlias {
  readonly tokens: readonly string[];
  readonly kind: "make" | "model";
}

/**
 * Translates a typed make nickname or hyphen-omitted code into its canonical lowercase ASCII
 * word tokens (e.g. "chevy" -> ["chevrolet"], "vw" -> ["volkswagen"], "mb" -> ["mercedes", "benz"]).
 */
export function translateQueryAlias(term: string): QueryAlias | null {
  const modelAlias = MODEL_QUERY_ALIASES.get(term);

  if (modelAlias) return { tokens: modelAlias, kind: "model" };

  const makeExtra = MAKE_QUERY_NICKNAMES.get(term);

  if (makeExtra) return { tokens: makeExtra, kind: "make" };

  const key = VehicleName.makeKey(term);

  if (!key) return null;

  const canonical = VehicleName.makeName(term)
    .toLocaleLowerCase("en-US")
    .match(/[a-z0-9]+/gu);

  if (!canonical || canonical.length === 0) return null;

  if (canonical.length === 1 && canonical[0] === term) return null;

  return { tokens: canonical, kind: "make" };
}

/**
 * Splits glued letter+digit model codes ("f150" -> ["f", "150"], "cx5" -> ["cx", "5"],
 * "es350" -> ["es", "350"], "k1500" -> ["k", "1500"]) so they match hyphenated and
 * space-separated inventory labels ("F-150", "CX-5", "ES 350", "C/K 1500").
 */
export function splitAlphanumericCode(term: string): readonly [string, string] | null {
  const match = /^([a-z]{1,3})(\d{1,4})$/u.exec(term);

  if (!match?.[1] || !match[2]) return null;

  return [match[1], match[2]];
}

export function isSingleWordMakeTerm(term: string): boolean {
  return SINGLE_WORD_MAKES.has(term);
}

/**
 * Expands typed query terms into bounded `search_tokens` containment groups (at most 4),
 * translating make nicknames and splitting glued letter+digit codes so exact trim queries
 * like "chevy malibu lt" or "ford f150 xlt" hit the `exact_terms` GIN index in one lookup.
 */
export function buildSearchTokenGroups(terms: readonly string[]): readonly (readonly string[])[] {
  if (terms.length === 0) return [];

  let groups: (readonly string[])[] = [[]];

  for (const term of terms) {
    const options: (readonly string[])[] = [];
    const alias = translateQueryAlias(term);

    if (alias) {
      options.push(alias.tokens);

      if (alias.kind === "model") options.push([term]);
    } else {
      const split = splitAlphanumericCode(term);

      if (split) {
        options.push([term], split);
      } else {
        options.push([term]);
      }
    }

    groups = groups.flatMap((prefix) => options.map((opt) => [...prefix, ...opt]));

    if (groups.length > 4) {
      groups = groups.slice(0, 4);
    }
  }

  // Deduplicate identical token sets while keeping deterministic order.
  const seen = new Set<string>();
  const unique: (readonly string[])[] = [];

  for (const group of groups) {
    const deduped = [...new Set(group)];
    const signature = [...deduped].sort().join("\0");

    if (seen.has(signature)) continue;
    seen.add(signature);
    unique.push(deduped);
  }

  return unique;
}
