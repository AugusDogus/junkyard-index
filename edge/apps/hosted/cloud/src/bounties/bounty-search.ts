import { buildSearchTokenGroups, compileQueryWords } from "@junkyard-index/search/saved-search";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { readSearchVisibility, type SearchVisibility } from "../search-visibility.ts";

export interface BountyVehicleTarget {
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
}

function tokenizeField(value: string): readonly string[] {
  return value.toLocaleLowerCase("en-US").match(/[a-z0-9]+/gu) ?? [];
}

export function hasSearchableTerms(value: string): boolean {
  return tokenizeField(value).length > 0;
}

function splitTargetTerms(target: Pick<BountyVehicleTarget, "make" | "model">) {
  const makeTerms = tokenizeField(target.make);
  const modelTerms = tokenizeField(target.model);

  return {
    makeTerms,
    modelTerms,
    combined: [...makeTerms, ...modelTerms].slice(0, 20),
  };
}

const MODEL_SERIES_FAMILIES: readonly (readonly string[])[] = [
  ["1500", "2500", "3500", "4500", "5500"],
  ["150", "250", "350", "450", "550"],
  ["100", "200", "300"],
];

function conflictingSeriesNumbers(modelTerms: readonly string[]): readonly {
  readonly wanted: string;
  readonly others: readonly string[];
}[] {
  const present = new Set(modelTerms);
  const checks: Array<{ readonly wanted: string; readonly others: readonly string[] }> = [];

  for (const family of MODEL_SERIES_FAMILIES) {
    const wanted = family.filter((num) => present.has(num));

    if (wanted.length !== 1 || !wanted[0]) continue;

    checks.push({
      wanted: wanted[0],
      others: family.filter((num) => num !== wanted[0]),
    });
  }

  return checks;
}

/**
 * Reuses `@junkyard-index/search`'s `compileQueryWords` with strict (non-typo, non-prefix)
 * matching so part requests match makes, nicknames, trims, and split model codes without
 * pulling in unrelated models (such as Rondo for Rio, Chrysler 300 for 200, or Mazda 6 for 2).
 * Cars at yards that search hides are never selected. A caller that matches many targets at once
 * passes what it already read.
 */
export function bountyVehicleSelection(target: BountyVehicleTarget, known?: SearchVisibility) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { makeTerms, modelTerms, combined } = splitTargetTerms(target);

    if (makeTerms.length === 0 || modelTerms.length === 0) {
      return { where: sql`WHERE FALSE`, filtered: true };
    }

    const compiled = compileQueryWords(combined, { adjacentSplits: false });
    const clauses = [sql`year >= ${target.yearMin}`, sql`year <= ${target.yearMax}`];
    const visibility = known ?? (yield* readSearchVisibility(yield* Clock.currentTimeMillis));

    if (visibility.hiddenSources.length)
      clauses.push(sql`source NOT IN ${sql.in(visibility.hiddenSources)}`);

    for (const yard of visibility.hiddenYards)
      clauses.push(sql`NOT (source = ${yard.source} AND location_code = ${yard.code})`);

    const tokenClause =
      compiled.tokenGroups.length > 0
        ? sql.or(
            compiled.tokenGroups.map(
              (group) =>
                sql`search_tokens @> ARRAY[${sql.join(",", false)(group.map((t) => sql`${t}`))}]::text[]`,
            ),
          )
        : null;

    if (compiled.strictWords.length > 0 && tokenClause) {
      clauses.push(
        sql`(words @@ to_tsquery('simple', ${compiled.strictWords.join(" & ")}) OR (${tokenClause}))`,
      );
    } else if (compiled.strictWords.length > 0) {
      clauses.push(sql`words @@ to_tsquery('simple', ${compiled.strictWords.join(" & ")})`);
    }

    const modelCompiled = compileQueryWords(modelTerms, { adjacentSplits: false });

    // Bare numeric model terms ("2", "200", "2002") must match the model/sourceModel/trim
    // fields themselves so they never match a vehicle's model year in `words` or `search_tokens`.
    // Disable split adjacency here because `sourceModel` sits between `model` and `trim`
    // (e.g. "Silverado 2500" / "SILVERADO 2500 PICKUP" / "HD").
    if (modelTerms.some((term) => /^\d+$/u.test(term)) && modelCompiled.strictWords.length > 0) {
      clauses.push(
        sql`to_tsvector('simple', concat_ws(' ', card->>'model', card->>'sourceModel', card->>'trim')) @@ to_tsquery('simple', ${modelCompiled.strictWords.join(" & ")})`,
      );
    }

    // For digit+letter model codes (e.g. Mercedes-Benz "300E"), reject reversed models such as
    // "E 300" (`e <-> 300` on model/sourceModel) or "E-Class" with trim "300" (model carries the
    // letter prefix while neither model nor sourceModel carries the digits/joined code and trim
    // does not carry the joined code or ordered `digits <-> suffix`).
    for (const unit of modelCompiled.dlUnits) {
      const digitsOnly = `(${unit.digits} | -${unit.digits})`;
      const forward = `(${digitsOnly} <-> ${unit.suffix})`;
      const reverse = `(${unit.suffix} <-> ${digitsOnly})`;
      const joinedOrDigits = `(${unit.joined} | ${digitsOnly})`;

      clauses.push(
        sql`NOT (
          to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${reverse})
          OR to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${reverse})
          OR (
            NOT (
              to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${joinedOrDigits})
              OR to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${joinedOrDigits})
              OR to_tsvector('simple', coalesce(card->>'trim', '')) @@ to_tsquery('simple', ${unit.joined})
              OR (
                to_tsvector('simple', coalesce(card->>'trim', '')) @@ to_tsquery('simple', ${forward})
                AND NOT (to_tsvector('simple', coalesce(card->>'trim', '')) @@ to_tsquery('simple', ${reverse}))
              )
            )
            AND (
              to_tsvector('simple', coalesce(card->>'model', '')) @@ to_tsquery('simple', ${unit.suffix})
              OR to_tsvector('simple', coalesce(card->>'sourceModel', '')) @@ to_tsquery('simple', ${unit.suffix})
            )
          )
        )`,
      );
    }

    // Reject cars whose yard-provided sourceModel explicitly names a conflicting series
    // number (e.g. canonical model "Sierra 1500" with sourceModel "SIERRA 2500 PICKUP"),
    // while keeping cars whose sourceModel omits the number (e.g. "SIERRA").
    for (const { wanted, others } of conflictingSeriesNumbers(modelTerms)) {
      const wantedQuery = `${wanted} | -${wanted}`;
      const othersQuery = others.map((num) => `${num} | -${num}`).join(" | ");

      clauses.push(
        sql`NOT (
          nullif(trim(card->>'sourceModel'), '') IS NOT NULL
          AND NOT (to_tsvector('simple', card->>'sourceModel') @@ to_tsquery('simple', ${wantedQuery}))
          AND to_tsvector('simple', card->>'sourceModel') @@ to_tsquery('simple', ${othersQuery})
        )`,
      );
    }

    return {
      where: sql`WHERE ${sql.and(clauses)}`,
      filtered: true,
    };
  });
}

function vehicleTokens(vehicle: {
  readonly make: string;
  readonly model: string;
  readonly trim?: string | null | undefined;
  readonly source_model?: string | null | undefined;
}): ReadonlySet<string> {
  const tokens = new Set<string>();

  for (const field of [vehicle.make, vehicle.model, vehicle.source_model, vehicle.trim]) {
    if (!field) continue;
    const normalized = field.trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US");

    if (!normalized) continue;
    tokens.add(normalized);

    for (const word of normalized.split(/[^\p{L}\p{N}]+/u)) {
      if (word) tokens.add(word);
    }
  }

  return tokens;
}

function hasAdjacentWordPair(words: readonly string[], first: string, second: string): boolean {
  for (let i = 0; i + 1 < words.length; i++) {
    if (words[i] === first && words[i + 1] === second) return true;
  }

  return false;
}

/**
 * In-memory equivalent of `search_tokens` matching for yard pages that already hold
 * the lot's vehicle rows. Shares `buildSearchTokenGroups` with `@junkyard-index/search`.
 */
export function bountyMatchesVehicle(
  target: BountyVehicleTarget,
  vehicle: {
    readonly year: number;
    readonly make: string;
    readonly model: string;
    readonly trim?: string | null | undefined;
    readonly source_model?: string | null | undefined;
  },
): boolean {
  if (vehicle.year < target.yearMin || vehicle.year > target.yearMax) return false;

  const { makeTerms, modelTerms, combined } = splitTargetTerms(target);

  if (makeTerms.length === 0 || modelTerms.length === 0) return false;

  const groups = buildSearchTokenGroups(combined, { adjacentSplits: false });

  if (groups.length === 0) return false;

  const tokens = vehicleTokens(vehicle);

  if (!groups.some((group) => group.every((token) => tokens.has(token)))) return false;

  const modelCompiled = compileQueryWords(modelTerms, { adjacentSplits: false });

  if (modelCompiled.dlUnits.length > 0) {
    const modelWords = tokenizeField(vehicle.model);
    const sourceModelWords = vehicle.source_model ? tokenizeField(vehicle.source_model) : [];
    const trimWords = vehicle.trim ? tokenizeField(vehicle.trim) : [];
    const modelWordSet = new Set(modelWords);
    const sourceModelWordSet = new Set(sourceModelWords);
    const trimWordSet = new Set(trimWords);

    for (const unit of modelCompiled.dlUnits) {
      if (
        hasAdjacentWordPair(modelWords, unit.suffix, unit.digits) ||
        hasAdjacentWordPair(sourceModelWords, unit.suffix, unit.digits)
      ) {
        return false;
      }

      const trimHasOrderedCode =
        trimWordSet.has(unit.joined) ||
        (hasAdjacentWordPair(trimWords, unit.digits, unit.suffix) &&
          !hasAdjacentWordPair(trimWords, unit.suffix, unit.digits));

      const hasJoinedOrDigits =
        modelWordSet.has(unit.joined) ||
        modelWordSet.has(unit.digits) ||
        sourceModelWordSet.has(unit.joined) ||
        sourceModelWordSet.has(unit.digits) ||
        trimHasOrderedCode;

      const hasSuffix = modelWordSet.has(unit.suffix) || sourceModelWordSet.has(unit.suffix);

      if (!hasJoinedOrDigits && hasSuffix) return false;
    }
  }

  return true;
}
