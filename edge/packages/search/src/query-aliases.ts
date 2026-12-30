import { VehicleName } from "@junkyard-index/inventory/vehicle-name";
import { wordQuery } from "./word-query.ts";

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
 * Reverse lookup for spaced short hyphenated model codes ("cr v" -> "crv", "hr v" -> "hrv").
 * Derived from MODEL_QUERY_ALIASES so joined and spaced forms compile identically.
 */
const SHORT_MODEL_ALIAS_PAIRS: ReadonlyMap<string, string> = new Map(
  [...MODEL_QUERY_ALIASES.entries()].flatMap(([joined, tokens]) =>
    tokens.length === 2 &&
    tokens[0] !== undefined &&
    tokens[1] !== undefined &&
    tokens[0].length <= 2 &&
    tokens[1].length === 1
      ? [[`${tokens[0]}\0${tokens[1]}`, joined] as const]
      : [],
  ),
);

const SHORT_MODEL_ALIAS_JOINED: ReadonlySet<string> = new Set(SHORT_MODEL_ALIAS_PAIRS.values());

function isModelYearToken(digits: string): boolean {
  return /^(?:19|20)\d{2}$/u.test(digits);
}

function isCodeLetters(term: string): boolean {
  return (
    /^[a-z]{1,2}$/u.test(term) && !isSingleWordMakeTerm(term) && translateQueryAlias(term) === null
  );
}

function isLetterDigitNumber(term: string): boolean {
  return /^\d{1,4}$/u.test(term) && !isModelYearToken(term);
}

function isSpacedDigitLetterNumber(term: string): boolean {
  return /^\d{2,3}$/u.test(term);
}

function isPartialModelYear(digits: string): boolean {
  return /^(?:1|19\d?|2|20\d?)$/u.test(digits);
}

/**
 * Splits glued letter+digit ("f150" -> ["f", "150"], "es350" -> ["es", "350"],
 * "clk500" -> ["clk", "500"]) and digit+letter ("328i" -> ["328", "i"],
 * "328xi" -> ["328", "xi"], "350z" -> ["350", "z"], "240sx" -> ["240", "sx"])
 * model codes so they match hyphenated and space-separated inventory labels.
 */
export function splitAlphanumericCode(term: string): readonly [string, string] | null {
  const letterDigit = /^([a-z]{1,3})(\d{1,4})$/u.exec(term);

  if (letterDigit?.[1] && letterDigit[2]) return [letterDigit[1], letterDigit[2]];

  const digitLetter = /^(\d{2,4})([a-z]{1,2})$/u.exec(term);

  if (digitLetter?.[1] && digitLetter[2] && !isModelYearToken(digitLetter[1])) {
    return [digitLetter[1], digitLetter[2]];
  }

  return null;
}

export function isSingleWordMakeTerm(term: string): boolean {
  return SINGLE_WORD_MAKES.has(term);
}

type QueryUnit =
  | { readonly kind: "single"; readonly term: string }
  | {
      readonly kind: "short_alias";
      readonly joined: string;
      readonly tokens: readonly [string, string];
    }
  | {
      readonly kind: "ld";
      readonly joined: string;
      readonly prefix: string;
      readonly digits: string;
      readonly spaced: boolean;
    }
  | {
      readonly kind: "dl";
      readonly joined: string;
      readonly digits: string;
      readonly suffix: string;
      readonly spaced: boolean;
    }
  | {
      readonly kind: "ldl";
      readonly joined: string;
      readonly prefix: string;
      readonly digits: string;
      readonly suffix: string;
      readonly suffixSpaced: boolean;
      readonly typedTokens: readonly string[];
    };

/**
 * Normalizes adjacent spaced model-code tokens and joined alphanumeric codes into
 * the same canonical units so joined and spaced queries ("is300" vs "is 300",
 * "328i" vs "328 i", "es300h" vs "es 300 h", "crv" vs "cr v") compile consistently.
 * Model years (19xx/20xx), make names/nicknames, 3+ letter words, and terms separated
 * by an OR/exclusion/field break are never glued.
 */
function groupQueryTerms(
  terms: readonly string[],
  breaks?: ReadonlySet<number>,
): readonly QueryUnit[] {
  const units: QueryUnit[] = [];

  for (let i = 0; i < terms.length;) {
    const a = terms[i];

    if (a === undefined) break;

    const canJoinB = !breaks?.has(i + 1);
    const canJoinC = canJoinB && !breaks?.has(i + 2);
    const b = canJoinB ? terms[i + 1] : undefined;
    const c = canJoinC ? terms[i + 2] : undefined;

    if (b !== undefined) {
      const shortAlias = SHORT_MODEL_ALIAS_PAIRS.get(`${a}\0${b}`);

      if (shortAlias !== undefined) {
        units.push({ kind: "short_alias", joined: shortAlias, tokens: [a, b] });
        i += 2;
        continue;
      }
    }

    if (
      b !== undefined &&
      c !== undefined &&
      isCodeLetters(a) &&
      isLetterDigitNumber(b) &&
      /^[a-z]$/u.test(c)
    ) {
      units.push({
        kind: "ldl",
        joined: a + b + c,
        prefix: a,
        digits: b,
        suffix: c,
        suffixSpaced: true,
        typedTokens: [a, b, c],
      });
      i += 3;
      continue;
    }

    if (b !== undefined && /^[a-z]$/u.test(b)) {
      const ldMatch = /^([a-z]{1,2})(\d{1,4})$/u.exec(a);

      if (
        ldMatch?.[1] &&
        ldMatch[2] &&
        isCodeLetters(ldMatch[1]) &&
        !isModelYearToken(ldMatch[2])
      ) {
        units.push({
          kind: "ldl",
          joined: a + b,
          prefix: ldMatch[1],
          digits: ldMatch[2],
          suffix: b,
          suffixSpaced: true,
          typedTokens: [a, b],
        });
        i += 2;
        continue;
      }
    }

    if (b !== undefined && isCodeLetters(a)) {
      const dlMatch = /^(\d{1,4})([a-z])$/u.exec(b);

      if (dlMatch?.[1] && dlMatch[2] && !isModelYearToken(dlMatch[1])) {
        units.push({
          kind: "ldl",
          joined: a + b,
          prefix: a,
          digits: dlMatch[1],
          suffix: dlMatch[2],
          suffixSpaced: false,
          typedTokens: [a, b],
        });
        i += 2;
        continue;
      }
    }

    if (b !== undefined && isCodeLetters(a) && isLetterDigitNumber(b)) {
      units.push({ kind: "ld", joined: a + b, prefix: a, digits: b, spaced: true });
      i += 2;
      continue;
    }

    if (b !== undefined && isSpacedDigitLetterNumber(a) && isCodeLetters(b)) {
      units.push({ kind: "dl", joined: a + b, digits: a, suffix: b, spaced: true });
      i += 2;
      continue;
    }

    if (!isSingleWordMakeTerm(a) && translateQueryAlias(a) === null) {
      const ldlMatch = /^([a-z]{1,2})(\d{1,4})([a-z])$/u.exec(a);

      if (ldlMatch?.[1] && ldlMatch[2] && ldlMatch[3] && !isModelYearToken(ldlMatch[2])) {
        units.push({
          kind: "ldl",
          joined: a,
          prefix: ldlMatch[1],
          digits: ldlMatch[2],
          suffix: ldlMatch[3],
          suffixSpaced: false,
          typedTokens: [a],
        });
        i += 1;
        continue;
      }

      const ldMatch = /^([a-z]{1,3})(\d{1,4})$/u.exec(a);

      if (ldMatch?.[1] && ldMatch[2]) {
        units.push({
          kind: "ld",
          joined: a,
          prefix: ldMatch[1],
          digits: ldMatch[2],
          spaced: false,
        });
        i += 1;
        continue;
      }

      const dlMatch = /^(\d{2,4})([a-z]{1,2})$/u.exec(a);

      if (dlMatch?.[1] && dlMatch[2] && !isModelYearToken(dlMatch[1])) {
        units.push({
          kind: "dl",
          joined: a,
          digits: dlMatch[1],
          suffix: dlMatch[2],
          spaced: false,
        });
        i += 1;
        continue;
      }
    }

    units.push({ kind: "single", term: a });
    i += 1;
  }

  return units;
}

function unitTokenOptions(
  unit: QueryUnit,
  adjacentSplits: boolean,
): readonly (readonly string[])[] {
  switch (unit.kind) {
    case "single": {
      const alias = translateQueryAlias(unit.term);

      if (alias) {
        return alias.kind === "model" ? [alias.tokens, [unit.term]] : [alias.tokens];
      }

      return [[unit.term]];
    }

    case "short_alias":
      return [unit.tokens, [unit.joined]];

    case "ld":
      return [[unit.joined], [unit.prefix, unit.digits]];

    case "dl":
      return adjacentSplits ? [[unit.joined]] : [[unit.joined], [unit.digits, unit.suffix]];

    case "ldl":
      return [
        [unit.joined],
        [unit.prefix + unit.digits, unit.suffix],
        [unit.prefix, unit.digits, unit.suffix],
        [unit.prefix, unit.digits + unit.suffix],
      ];
  }
}

function unitTypedTokens(unit: QueryUnit, adjacentSplits: boolean): readonly string[] {
  switch (unit.kind) {
    case "single": {
      const alias = translateQueryAlias(unit.term);

      return alias ? alias.tokens : [unit.term];
    }

    case "short_alias":
      return unit.tokens;

    case "ld":
      return unit.spaced ? [unit.prefix, unit.digits] : [unit.joined];

    case "dl":
      return adjacentSplits || !unit.spaced ? [unit.joined] : [unit.digits, unit.suffix];

    case "ldl":
      return unit.typedTokens;
  }
}

function unitSplitTokens(unit: QueryUnit, adjacentSplits: boolean): readonly string[] {
  switch (unit.kind) {
    case "single": {
      const alias = translateQueryAlias(unit.term);

      return alias ? alias.tokens : [unit.term];
    }

    case "short_alias":
      return unit.tokens;

    case "ld":
      return [unit.prefix, unit.digits];

    case "dl":
      return adjacentSplits ? [unit.joined] : [unit.digits, unit.suffix];

    case "ldl":
      return [unit.prefix, unit.digits, unit.suffix];
  }
}

const MAX_SEARCH_TOKEN_GROUPS = 8;

export interface BuildSearchTokenGroupsOptions {
  /**
   * When `true` (default for search, alerts, and yard feeds), digit+letter codes (`300c`, `328i`)
   * omit unordered `[digits, suffix]` arrays from `search_tokens` so `300c` cannot match reversed
   * models like Mercedes `C-Class` (`C 300` / `C-CLASS` + trim `300`). Pass `false` for bounties,
   * which also filter by `make`.
   */
  readonly adjacentSplits?: boolean;
  /** Term indices where a non-word boundary (OR group, exclusion, quote, field, VIN) precedes the term. */
  readonly breaks?: ReadonlySet<number>;
}

interface GuardedTokenGroup {
  readonly tokens: readonly string[];
  readonly orderedPairs: ReadonlyArray<{ readonly digits: string; readonly suffix: string }>;
}

/**
 * Expands typed query terms into bounded `search_tokens` containment groups (at most 8),
 * translating make nicknames and normalizing joined/spaced alphanumeric model codes so
 * exact trim and model queries hit the `exact_terms` GIN index in one lookup.
 * When multi-code queries exceed the cap, as-typed, all-joined, all-split, and single-unit
 * variants are prioritized so valid unjoined combinations are never dropped.
 */
export function buildSearchTokenGroups(
  terms: readonly string[],
  options?: BuildSearchTokenGroupsOptions,
): readonly (readonly string[])[] {
  if (terms.length === 0) return [];

  const adjacentSplits = options?.adjacentSplits ?? true;
  const units = groupQueryTerms(terms, options?.breaks);
  const unitOptions = units.map((unit) => unitTokenOptions(unit, adjacentSplits));

  let totalCombinations = 1;

  for (const opts of unitOptions) {
    totalCombinations *= opts.length;

    if (totalCombinations > MAX_SEARCH_TOKEN_GROUPS) break;
  }

  const seen = new Set<string>();
  const unique: (readonly string[])[] = [];

  const pushUnique = (group: readonly string[]) => {
    if (unique.length >= MAX_SEARCH_TOKEN_GROUPS) return;
    const deduped = [...new Set(group)];
    const signature = [...deduped].sort().join("\0");

    if (seen.has(signature)) return;
    seen.add(signature);
    unique.push(deduped);
  };

  if (totalCombinations <= MAX_SEARCH_TOKEN_GROUPS) {
    let groups: (readonly string[])[] = [[]];

    for (const opts of unitOptions) {
      groups = groups.flatMap((prefix) => opts.map((opt) => [...prefix, ...opt]));
    }

    for (const group of groups) pushUnique(group);

    return unique;
  }

  const typedParts = units.map((unit) => unitTypedTokens(unit, adjacentSplits));
  const joinedParts = unitOptions.map((opts) => opts[0] ?? []);
  const splitParts = units.map((unit) => unitSplitTokens(unit, adjacentSplits));

  pushUnique(typedParts.flat());
  pushUnique(joinedParts.flat());
  pushUnique(splitParts.flat());

  for (const [idx, opts] of unitOptions.entries()) {
    for (const opt of opts) {
      if (unique.length >= MAX_SEARCH_TOKEN_GROUPS) return unique;
      pushUnique(typedParts.flatMap((part, i) => (i === idx ? opt : part)));
    }
  }

  return unique;
}

/**
 * Builds bounded `search_tokens` containment groups that split digit+letter codes (`300c` ->
 * `["300", "c"]`) paired with their ordered `digits <-> suffix` checks so `search.vehicle` can
 * match `model: "300"` + `trim: "C"` without matching reversed `C-Class` (`C 300` / trim `300`).
 */
function buildGuardedDlTokenGroups(units: readonly QueryUnit[]): readonly GuardedTokenGroup[] {
  if (!units.some((unit) => unit.kind === "dl")) return [];

  type Option = {
    readonly tokens: readonly string[];
    readonly pair: { readonly digits: string; readonly suffix: string } | null;
  };

  const unitOptions: readonly (readonly Option[])[] = units.map((unit) => {
    if (unit.kind === "dl") {
      return [
        { tokens: [unit.joined], pair: null },
        { tokens: [unit.digits, unit.suffix], pair: { digits: unit.digits, suffix: unit.suffix } },
      ];
    }

    return unitTokenOptions(unit, true).map((tokens) => ({ tokens, pair: null }));
  });

  const seen = new Set<string>();
  const guarded: GuardedTokenGroup[] = [];

  const pushGuarded = (
    tokens: readonly string[],
    orderedPairs: ReadonlyArray<{ readonly digits: string; readonly suffix: string }>,
  ) => {
    if (orderedPairs.length === 0 || guarded.length >= MAX_SEARCH_TOKEN_GROUPS) return;
    const deduped = [...new Set(tokens)];

    const pairSig = orderedPairs
      .map((pair) => `${pair.digits}\u0001${pair.suffix}`)
      .sort()
      .join("\u0002");

    const signature = [...deduped].sort().join("\0") + "\u0003" + pairSig;

    if (seen.has(signature)) return;
    seen.add(signature);
    guarded.push({ tokens: deduped, orderedPairs });
  };

  let totalCombinations = 1;

  for (const opts of unitOptions) {
    totalCombinations *= opts.length;

    if (totalCombinations > MAX_SEARCH_TOKEN_GROUPS) break;
  }

  if (totalCombinations <= MAX_SEARCH_TOKEN_GROUPS) {
    let groups: Array<{
      readonly tokens: readonly string[];
      readonly orderedPairs: ReadonlyArray<{ readonly digits: string; readonly suffix: string }>;
    }> = [{ tokens: [], orderedPairs: [] }];

    for (const opts of unitOptions) {
      groups = groups.flatMap((prefix) =>
        opts.map((opt) => ({
          tokens: [...prefix.tokens, ...opt.tokens],
          orderedPairs: opt.pair ? [...prefix.orderedPairs, opt.pair] : prefix.orderedPairs,
        })),
      );
    }

    for (const group of groups) pushGuarded(group.tokens, group.orderedPairs);

    return guarded;
  }

  const baseParts = unitOptions.map((opts) => opts[0] ?? { tokens: [], pair: null });

  const allSplitParts = unitOptions.map((opts, idx) =>
    units[idx]?.kind === "dl"
      ? (opts[1] ?? opts[0] ?? { tokens: [], pair: null })
      : (opts[0] ?? { tokens: [], pair: null }),
  );

  pushGuarded(
    allSplitParts.flatMap((part) => part.tokens),
    allSplitParts.flatMap((part) => (part.pair ? [part.pair] : [])),
  );

  for (const [idx, opts] of unitOptions.entries()) {
    if (units[idx]?.kind !== "dl") continue;
    const splitOpt = opts[1];

    if (!splitOpt?.pair) continue;

    pushGuarded(
      baseParts.flatMap((part, i) => (i === idx ? splitOpt.tokens : part.tokens)),
      [splitOpt.pair],
    );
  }

  return guarded;
}

export interface CompileQueryWordsOptions {
  /**
   * Use `<->` adjacency for split alphanumeric codes in `exactWords`/`strictWords`
   * (default `true`). Pass `false` for field-concatenation queries like bounties where
   * `sourceModel` sits between `model` and `trim`.
   */
  readonly adjacentSplits?: boolean;
  /** Term indices where a non-word boundary (OR group, exclusion, quote, field, VIN) precedes the term. */
  readonly breaks?: ReadonlySet<number>;
}

interface DlQueryUnit {
  readonly index: number;
  readonly joined: string;
  readonly joinedExact: string;
  readonly digits: string;
  readonly suffix: string;
  readonly spaced: boolean;
  readonly isLast: boolean;
}

export interface CompiledQueryWords {
  readonly words: readonly string[];
  readonly partialWords: readonly string[];
  readonly exactWords: readonly string[];
  readonly strictWords: readonly string[];
  readonly phraseWords: readonly string[];
  readonly tokenGroups: readonly (readonly string[])[];
  readonly guardedTokenGroups: readonly GuardedTokenGroup[];
  readonly dlUnits: readonly DlQueryUnit[];
  readonly hasCodeUnit: boolean;
  readonly interiors: ReadonlyArray<{ readonly exact: string; readonly interior: string }>;
}

/**
 * Like `wordQuery`, but for alphanumeric model codes ("300m", "500l", "300c", "g35", "k1500")
 * drops single-character deletions that collapse to bare digits ("300:*", "500:*", "35:*")
 * or bare letters so a missing code never falls back to unrelated numeric models in typo pass.
 * When `allowFourDigitBase` is set (joined 4-digit truck-rating + 1-letter codes such as
 * "2500h", "1500l", "1500s", "1500q"), trailing deletion to the 4-digit non-year base is
 * preserved in zero-exact-hit fallback.
 */
function alphanumericWordQuery(term: string, prefix: boolean, allowFourDigitBase = false) {
  const suffix = prefix ? ":*" : "";
  const exact = term + suffix;

  if (term.length < 3) return { exact, interior: null, all: exact };

  const keepAlnum = (candidate: string) => /[a-z]/u.test(candidate) && /\d/u.test(candidate);

  const keepInner = (candidate: string) =>
    keepAlnum(candidate) ||
    (allowFourDigitBase && /^\d{4}$/u.test(candidate) && !isModelYearToken(candidate));

  const inner = new Set<string>();

  for (let i = 1; i < term.length; i++) {
    const candidate = term.slice(0, i) + term.slice(i + 1);

    if (keepInner(candidate)) inner.add(candidate + suffix);
  }

  const leadingCandidate = term.slice(1);
  const alternatives = new Set([exact, ...inner]);

  if (keepAlnum(leadingCandidate)) alternatives.add(leadingCandidate + suffix);

  return {
    exact,
    interior: inner.size > 0 ? "(" + [...inner].join(" | ") + ")" : null,
    all: alternatives.size > 1 ? "(" + [...alternatives].join(" | ") + ")" : exact,
  };
}

/**
 * Compiles non-VIN lowercase search terms into tsquery fragments (with make nickname
 * translation, symmetric joined/spaced alphanumeric code expansion, and single-char
 * typo expansion) plus bounded `search_tokens` containment groups for trim matching.
 */
export function compileQueryWords(
  terms: readonly string[],
  options?: CompileQueryWordsOptions,
): CompiledQueryWords {
  const adjacentSplits = options?.adjacentSplits ?? true;
  const splitOp = adjacentSplits ? " <-> " : " & ";
  const units = groupQueryTerms(terms, options?.breaks);
  const words: string[] = [];
  const partialWords: string[] = [];
  const exactWords: string[] = [];
  const strictWords: string[] = [];
  const phraseWords: string[] = [];
  const dlUnits: DlQueryUnit[] = [];
  const interiors: Array<{ readonly exact: string; readonly interior: string }> = [];
  let hasCodeUnit = false;

  for (const [i, unit] of units.entries()) {
    const isLast = i === units.length - 1;
    const suffix = isLast ? ":*" : "";

    if (unit.kind === "single") {
      if (SHORT_MODEL_ALIAS_JOINED.has(unit.term)) hasCodeUnit = true;
      const term = unit.term;
      const word = wordQuery(term, isLast);
      const isNumeric = /^[0-9]+$/u.test(term);
      // PostgreSQL's simple parser turns hyphenated letter-digit model codes
      // ("F-150", "CX-5", "S-10") into signed integer lexemes ("-150", "-5",
      // "-10"). Match both unsigned and hyphen-prefixed digit tokens so
      // hyphenated queries and space-separated queries both match indexed models.
      const baseExact = isNumeric ? `(${word.exact} | -${word.exact})` : word.exact;
      const baseStrict = isNumeric ? `(${term} | -${term})` : term;
      const baseAll = isNumeric ? `(${word.exact} | -${word.exact})` : word.all;

      const alias = isNumeric ? null : translateQueryAlias(term);

      let termAll = baseAll;
      let termExact = baseExact;
      let termStrict = baseStrict;
      let termPhrase = baseExact;

      if (alias) {
        const aliasExact =
          alias.tokens.length === 1
            ? `${alias.tokens[0]}${suffix}`
            : `(${alias.tokens.join(" & ")})`;

        const aliasStrict =
          alias.tokens.length === 1 ? alias.tokens[0] : `(${alias.tokens.join(" & ")})`;

        const aliasPhrase =
          alias.tokens.length === 1
            ? `${alias.tokens[0]}${suffix}`
            : `(${alias.tokens
                .map((token, idx) =>
                  idx === alias.tokens.length - 1 && isLast ? `${token}:*` : token,
                )
                .join(" <-> ")})`;

        termAll = `(${baseAll} | ${aliasExact})`;
        termExact = `(${baseExact} | ${aliasExact})`;
        termStrict = `(${baseStrict} | ${aliasStrict})`;
        termPhrase = `(${baseExact} | ${aliasPhrase})`;
      }

      words.push(termAll);
      partialWords.push(termExact);
      exactWords.push(termExact);
      strictWords.push(termStrict);
      phraseWords.push(termPhrase);

      if (word.interior !== null) interiors.push({ exact: termExact, interior: word.interior });
      continue;
    }

    if (unit.kind === "short_alias") {
      hasCodeUnit = true;
      const word = wordQuery(unit.joined, isLast);
      const [first, second] = unit.tokens;
      const aliasExact = `(${first} & ${second})`;
      const aliasStrict = `(${first} & ${second})`;
      const aliasPhrase = isLast ? `(${first} <-> ${second}:*)` : `(${first} <-> ${second})`;

      const termExact = `(${word.exact} | ${aliasExact})`;
      const termAll = isLast ? `(${word.exact} | (${first} & ${second}:*))` : termExact;
      const termStrict = `(${unit.joined} | ${aliasStrict})`;
      const termPhrase = `(${word.exact} | ${aliasPhrase})`;

      words.push(termAll);
      partialWords.push(termAll);
      exactWords.push(termExact);
      strictWords.push(termStrict);
      phraseWords.push(termPhrase);
      continue;
    }

    hasCodeUnit = true;

    const allowFourDigitBase =
      unit.kind === "dl" && !unit.spaced && unit.digits.length === 4 && unit.suffix.length === 1;

    const word = alphanumericWordQuery(unit.joined, isLast, allowFourDigitBase);

    if (unit.kind === "ld") {
      // Split forms stay exact (never `digits:*`) so "g35" / "g 35" cannot match "G-3500".
      // In zero-exact-hit fallback (`words` and `partialWords` only):
      // - Partial model years after a short trim/submodel ("mustang gt 2/20/200", "civic si 20",
      //   "golf r 20") match as separate unsigned prefix tokens so an intervening sourceModel
      //   never blocks search-as-you-type.
      // - 2-digit partial codes ("F-15" -> "F-150", "IS 30" -> "IS 300") allow 1-digit adjacent
      //   completions without widening 2-digit or 3-digit codes to 4-digit truck/van series like
      //   "G-3500", "C-3500", or "C-2500".
      const splitClause = `(${unit.prefix}${splitOp}(${unit.digits} | -${unit.digits}))`;
      const fallbackBranches = [splitClause];

      if (unit.spaced && isLast) {
        if (isPartialModelYear(unit.digits)) {
          fallbackBranches.push(`(${unit.prefix} & ${unit.digits}:*)`);
        }

        if (unit.digits.length === 1) {
          fallbackBranches.push(`(${unit.prefix}${splitOp}(${unit.digits}:* | -${unit.digits}:*))`);
        } else if (unit.digits.length === 2 && !isPartialModelYear(unit.digits)) {
          const oneDigitCompletions = Array.from(
            { length: 10 },
            (_, d) => `${unit.digits}${d} | -${unit.digits}${d}`,
          ).join(" | ");

          fallbackBranches.push(`(${unit.prefix}${splitOp}(${oneDigitCompletions}))`);
        }
      }

      const termAll = `(${word.all} | ${fallbackBranches.join(" | ")})`;
      const termPartial = `(${word.exact} | ${fallbackBranches.join(" | ")})`;
      const termExact = `(${word.exact} | ${splitClause})`;
      const termStrict = `(${unit.joined} | ${splitClause})`;

      words.push(termAll);
      partialWords.push(termPartial);
      exactWords.push(termExact);
      strictWords.push(termStrict);
      phraseWords.push(termExact);

      if (word.interior !== null) interiors.push({ exact: termExact, interior: word.interior });
      continue;
    }

    if (unit.kind === "dl") {
      dlUnits.push({
        index: i,
        joined: unit.joined,
        joinedExact: word.exact,
        digits: unit.digits,
        suffix: unit.suffix,
        spaced: unit.spaced,
        isLast,
      });

      // When `adjacentSplits` is true (search, alerts, MCP, public yard feed), drop the split
      // clause from `exactWords`, `strictWords`, `partialWords`, and `words` because concatenated
      // fields such as `words` (`model || ' ' || sourceModel`) turn "C 300 | C 300" into
      // "c 300 c 300", which satisfies `300 <-> c` across the field boundary. Per-field `dl` checks
      // (`guardedTokenGroups` in search.ts and per-field SQL in MCP / yard feed) handle split
      // matches safely without cross-field false positives.
      const splitClause = `((${unit.digits} | -${unit.digits})${splitOp}${unit.suffix})`;
      const termExact = adjacentSplits ? word.exact : `(${word.exact} | ${splitClause})`;
      const termStrict = adjacentSplits ? unit.joined : `(${unit.joined} | ${splitClause})`;
      const termPhrase = `(${word.exact} | ${splitClause})`;

      if (unit.spaced) {
        const separateFallback = isLast
          ? `((${unit.digits} | -${unit.digits}) & ${unit.suffix}:*)`
          : `((${unit.digits} | -${unit.digits}) & ${unit.suffix})`;

        const termAll = adjacentSplits
          ? `(${word.exact} | ${separateFallback})`
          : `(${word.exact} | ${splitClause} | ${separateFallback})`;

        words.push(termAll);
        partialWords.push(termAll);
        exactWords.push(termExact);
        strictWords.push(termStrict);
        phraseWords.push(termPhrase);
      } else {
        const termAll = adjacentSplits ? word.all : `(${word.all} | ${splitClause})`;

        words.push(termAll);
        partialWords.push(termExact);
        exactWords.push(termExact);
        strictWords.push(termStrict);
        phraseWords.push(termPhrase);

        if (word.interior !== null) interiors.push({ exact: termExact, interior: word.interior });
      }

      continue;
    }

    const ld = unit.prefix + unit.digits;
    const dl = unit.digits + unit.suffix;

    const splitClause = `((${ld}${splitOp}${unit.suffix}) | (${unit.prefix}${splitOp}(${unit.digits} | -${unit.digits})${splitOp}${unit.suffix}) | (${unit.prefix}${splitOp}${dl}))`;
    const termExact = `(${word.exact} | ${splitClause})`;
    const termStrict = `(${unit.joined} | ${splitClause})`;
    const termPhrase = `(${word.exact} | ${splitClause})`;

    if (unit.suffixSpaced && isLast) {
      // Preserve search-as-you-type after an alphanumeric code (e.g. "f150 r", "f150 b", "is300 r")
      // only in zero-exact-hit `words` / `partialWords` fallback so `exactWords` stays symmetric with joined forms.
      const ldExpr = `(${ld} | (${unit.prefix}${splitOp}(${unit.digits} | -${unit.digits})))`;
      const termAll = `(${word.exact} | ${splitClause} | (${ldExpr} & ${unit.suffix}:*))`;

      words.push(termAll);
      partialWords.push(termAll);
      exactWords.push(termExact);
      strictWords.push(termStrict);
      phraseWords.push(termPhrase);
    } else if (unit.suffixSpaced) {
      words.push(termExact);
      partialWords.push(termExact);
      exactWords.push(termExact);
      strictWords.push(termStrict);
      phraseWords.push(termPhrase);
    } else {
      const termAll = `(${word.all} | ${splitClause})`;

      words.push(termAll);
      partialWords.push(termExact);
      exactWords.push(termExact);
      strictWords.push(termStrict);
      phraseWords.push(termPhrase);

      if (word.interior !== null) interiors.push({ exact: termExact, interior: word.interior });
    }
  }

  // Single-word make queries ("ford", "chevy") always live in `words` and stay on
  // `search.vehicle_match`. Other queries also check `search_tokens` so trim words
  // ("camry le", "honda civic lx", "f-150 lariat") match at query time.
  const allowTrimTokens =
    terms.length > 0 && !(terms.length === 1 && isSingleWordMakeTerm(terms[0] ?? ""));

  const tokenGroups = allowTrimTokens ? buildSearchTokenGroups(terms, options) : [];

  const guardedTokenGroups =
    allowTrimTokens && adjacentSplits ? buildGuardedDlTokenGroups(units) : [];

  return {
    words,
    partialWords,
    exactWords,
    strictWords,
    phraseWords,
    tokenGroups,
    guardedTokenGroups,
    dlUnits,
    hasCodeUnit,
    interiors,
  };
}
