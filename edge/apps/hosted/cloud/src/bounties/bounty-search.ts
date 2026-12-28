import { buildSearchTokenGroups, compileQueryWords } from "@junkyard-index/search/saved-search";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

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
 */
export function bountyVehicleSelection(target: BountyVehicleTarget) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { makeTerms, modelTerms, combined } = splitTargetTerms(target);

    if (makeTerms.length === 0 || modelTerms.length === 0) {
      return { where: sql`WHERE FALSE`, filtered: true };
    }

    const compiled = compileQueryWords(combined);
    const clauses = [sql`year >= ${target.yearMin}`, sql`year <= ${target.yearMax}`];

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

    // Bare numeric model terms ("2", "200", "2002") must match the model/sourceModel/trim
    // fields themselves so they never match a vehicle's model year in `words` or `search_tokens`.
    if (modelTerms.some((term) => /^\d+$/u.test(term))) {
      const modelCompiled = compileQueryWords(modelTerms);

      if (modelCompiled.strictWords.length > 0) {
        clauses.push(
          sql`to_tsvector('simple', concat_ws(' ', card->>'model', card->>'sourceModel', card->>'trim')) @@ to_tsquery('simple', ${modelCompiled.strictWords.join(" & ")})`,
        );
      }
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

  const groups = buildSearchTokenGroups(combined);

  if (groups.length === 0) return false;

  const tokens = vehicleTokens(vehicle);

  return groups.some((group) => group.every((token) => tokens.has(token)));
}
