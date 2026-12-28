import { buildSearchTokenGroups, compileQueryWords } from "@junkyard-index/search/saved-search";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";

export interface BountyVehicleTarget {
  readonly yearMin: number;
  readonly yearMax: number;
  readonly make: string;
  readonly model: string;
}

function queryTerms(target: Pick<BountyVehicleTarget, "make" | "model">): readonly string[] {
  const tokens = `${target.make} ${target.model}`.toLocaleLowerCase("en-US").match(/[a-z0-9]+/gu);

  return (tokens ?? []).slice(0, 20);
}

/**
 * Reuses `@junkyard-index/search`'s `compileQueryWords` so part requests match
 * makes, nicknames, trims, and split model codes the exact same way `/search` does.
 */
export function bountyVehicleSelection(target: BountyVehicleTarget) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const compiled = compileQueryWords(queryTerms(target));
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

    if (compiled.words.length > 0 && tokenClause) {
      clauses.push(
        sql`(words @@ to_tsquery('simple', ${compiled.words.join(" & ")}) OR (${tokenClause}))`,
      );
    } else if (compiled.words.length > 0) {
      clauses.push(sql`words @@ to_tsquery('simple', ${compiled.words.join(" & ")})`);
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
}): ReadonlySet<string> {
  const tokens = new Set<string>();

  for (const field of [vehicle.make, vehicle.model, vehicle.trim]) {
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
  },
): boolean {
  if (vehicle.year < target.yearMin || vehicle.year > target.yearMax) return false;

  const groups = buildSearchTokenGroups(queryTerms(target));

  if (groups.length === 0) return false;

  const tokens = vehicleTokens(vehicle);

  return groups.some((group) => group.every((token) => tokens.has(token)));
}
