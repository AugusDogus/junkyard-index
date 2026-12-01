import { isDeepStrictEqual } from "node:util";
import { type BuyerAccess, vehicleSelection } from "@junkyard-index/search";
import { Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { candidateSearch } from "./candidate-search.ts";
import type { CandidateRequest, Unavailable } from "./hourly-candidate-plan.ts";
import { scanMembershipSnapshot } from "./scan-search.ts";

const checkpoint = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const [row] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([
      Schema.Struct({
        revision: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
        acceptedDays: Schema.Natural,
        latestCommitMs: Schema.NullOr(Schema.Int),
      }),
    ]),
  )(
    yield* sql`SELECT coalesce((SELECT sha256 FROM inventory.reconciliation ORDER BY revision DESC LIMIT 1),s.sha256) AS revision,
  (SELECT count(*)::int FROM inventory.crawl_publication) AS "acceptedDays",
  (SELECT max(committed_at)::double precision FROM inventory.crawl_publication) AS "latestCommitMs" FROM inventory.seed s`,
  );

  return row;
});

function snapshot(requests: readonly CandidateRequest[]) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`;
        yield* sql`SET LOCAL statement_timeout = '20s'`;
        const inventory = yield* checkpoint;
        const scans = new Map<string, Effect.Success<ReturnType<typeof scanMembershipSnapshot>>>();
        const pages = [];

        for (const request of requests) {
          const { spec, hidden, scanKey } = request;
          const independent = scans.get(scanKey) ?? (yield* scanMembershipSnapshot(spec, hidden));
          scans.set(scanKey, independent);
          const { where, order } = yield* vehicleSelection(spec, hidden);

          const indexed = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ vin: Schema.String })),
          )(
            yield* sql`SELECT vin FROM search.vehicle ${where} ORDER BY ${order} LIMIT ${spec.hitsPerPage} OFFSET ${spec.hitsPerPage * spec.page}`,
          );

          pages.push({ request, independent, indexed: indexed.map((r) => r.vin) });
        }

        return { inventory, pages };
      }),
    );
  });
}

export function measureCandidateRequests(
  requests: readonly CandidateRequest[],
  worker: typeof candidateSearch,
) {
  return Effect.gen(function* () {
    const original = yield* snapshot(requests);
    const fetch = yield* worker;

    const comparisons = [],
      unavailable: Unavailable[] = [];

    for (const { request, independent, indexed } of original.pages) {
      const { spec, hidden } = request;

      // This is an effective backend replay. The synthetic paid grant preserves
      // the recorded page offset and the independently corroborated source filter.
      const access: BuyerAccess | undefined = hidden.length
        ? { tier: "full", hiddenSources: hidden }
        : undefined;

      const response = yield* Effect.result(fetch(spec, access).pipe(Effect.timeout("4 seconds")));

      if (Result.isFailure(response)) {
        for (const r of request.references)
          unavailable.push({
            record: r.record,
            ordinal: r.ordinal,
            logRow: r.logRow,
            reason: "worker-unavailable",
          });
        continue;
      }

      const ids = response.success.hits.map((hit) => hit.objectID);
      const sameSqlPage = isDeepStrictEqual(indexed, ids);
      const excluded = response.success.hits.filter((hit) => hidden.includes(hit.source)).length;

      for (const ref of request.references) {
        const observed = ref.page.orderedVins;

        const currentIds = new Set(ids),
          oldIds = new Set(observed);

        comparisons.push({
          record: ref.record,
          ordinal: ref.ordinal,
          logRow: ref.logRow,
          elapsedMs: response.success.elapsedMs,
          observedCount: ref.page.total,
          observedPrecision: ref.page.countPrecision,
          candidateCount: response.success.nbHits,
          candidatePageVins: ids,
          orderedPageMatches: isDeepStrictEqual(ids, observed),
          missingFromPage: observed.filter((id) => !currentIds.has(id)).length,
          extraOnPage: ids.filter((id) => !oldIds.has(id)).length,
          independent,
          workerMatchesSqlPage: sameSqlPage,
          workerReturnedExcluded: excluded,
          currentEligibilityAgrees:
            !independent.missing &&
            !independent.unexpected &&
            response.success.nbHits === independent.n &&
            sameSqlPage &&
            !excluded,
        });
      }
    }

    // A new statement outside the repeatable-read transaction detects publication
    // or reconciliation during scans or Worker requests.
    return { before: original.inventory, after: yield* checkpoint, comparisons, unavailable };
  });
}
