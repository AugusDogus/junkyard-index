import { isDeepStrictEqual } from "node:util";
import { PgClient } from "@effect/sql-pg";
import { type BuyerAccess, type SearchSpec, vehicleSelection } from "@junkyard-index/search";
import { Config, Effect, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { candidateSearch } from "./candidate-search.ts";
import { CaptureFailed } from "./private-capture.ts";
import { parseRecordedRequest } from "./replay-request.ts";
import { scanMembershipSnapshot } from "./scan-search.ts";
import type { ArchivedLog } from "./shadow-log-page.ts";
import { corroborate, type ShadowExport } from "./shadow-log-window.ts";
import type { ObservedPage } from "./shadow-observation-page.ts";

const maxScans = 2,
  maxRequests = 16;

type Page = typeof ObservedPage.Type;

type Hidden = BuyerAccess["hiddenSources"];

function effectiveSpec(page: Page, hidden: Hidden) {
  return Effect.gen(function* () {
    if (page.request.indexName !== "vehicles") return "replica-sort";

    if (hidden.length && page.effectiveHitsPerPage > 100) return "hidden-page-above-worker-limit";

    // Both service tags can coexist on one listing. A conjunction of self and full,
    // or a disjunction excluding unknown-service yards, cannot use a single service predicate.
    const groups = (page.request.facetFilters ?? []).map((v) =>
      Schema.is(Schema.String)(v) ? [v] : v,
    );

    const filter = page.request.filters;

    if (filter === "yardTypes:self_service" || filter === "yardTypes:full_service")
      groups.push([filter]);

    const allows = (yard: "self_service" | "full_service" | "both" | "unknown") =>
      groups.every((g) => g.some((v) => yard === "both" || v === "yardTypes:" + yard));

    const all = allows("unknown"),
      self = allows("self_service"),
      full = allows("full_service");

    if (!all && (self === full || !allows("both"))) return "unrepresentable-service-filter";

    const filters = [
      filter?.startsWith("make:") ? filter : null,
      all ? null : self ? "yardTypes:self_service" : "yardTypes:full_service",
    ]
      .filter((v) => v !== null)
      .join(" AND ");

    const parsed = yield* Effect.result(
      parseRecordedRequest(
        "/1/indexes/vehicles/query",
        JSON.stringify({
          query: page.request.query,
          filters,
          numericFilters: page.request.numericFilters,
          page: page.effectivePage,
          hitsPerPage: page.effectiveHitsPerPage,
        }),
      ),
    );

    return Result.isSuccess(parsed) ? parsed.success : "unsupported-effective-parameters";
  });
}

type Position = { record: number; ordinal: number; logRow: number };

type Reference = Position & { page: Page };

type Request = { scanKey: string; spec: SearchSpec; hidden: Hidden; references: Reference[] };

type Unavailable = Position & { reason: string };

const position = (r: Position) => ({ record: r.record, ordinal: r.ordinal, logRow: r.logRow });

type ConfirmedPage = Reference & { hidden: Hidden };

function browserPages(
  window: typeof ShadowExport.Type,
  logs: readonly (typeof ArchivedLog.Type)[],
  hour: number,
) {
  const pages: ConfirmedPage[] = [];
  let unmatchedOrPartialPages = 0;

  for (const m of corroborate(window, logs).matches) {
    if (m.hour !== hour) continue;
    const packet = window.hours[m.hour]?.records[m.record]?.submission;

    if (!packet || packet.kind !== "paired" || !packet.grant) continue;
    const logRow = m.possibleLogRows[0];

    if (m.status !== "complete" || m.possibleLogRows.length !== 1 || logRow === undefined) {
      unmatchedOrPartialPages += packet.pages.length;
      continue;
    }

    const hidden = [...packet.grant.hiddenSources].sort();

    for (const p of packet.pages)
      pages.push({ record: m.record, ordinal: p.ordinal, logRow, page: p, hidden });
  }

  return { pages, unmatchedOrPartialPages };
}

function plan(pages: readonly ConfirmedPage[]) {
  return Effect.gen(function* () {
    const requests = new Map<string, Request>(),
      scanKeys = new Set<string>(),
      unavailable: Unavailable[] = [];

    for (const ref of pages) {
      const { page: p, hidden } = ref;
      const spec = yield* effectiveSpec(p, hidden);

      if (Schema.is(Schema.String)(spec)) {
        unavailable.push({ ...position(ref), reason: spec });
        continue;
      }

      const { page: _offset, hitsPerPage: _size, ...eligibility } = spec;

      const scanKey = JSON.stringify([eligibility, hidden]),
        key = JSON.stringify([scanKey, spec.page, spec.hitsPerPage]);

      const previous = requests.get(key);

      if (previous) {
        previous.references.push(ref);
        continue;
      }

      if (scanKeys.size >= maxScans && !scanKeys.has(scanKey)) {
        unavailable.push({ ...position(ref), reason: "independent-scan-budget" });
        continue;
      }

      if (requests.size >= maxRequests) {
        unavailable.push({ ...position(ref), reason: "worker-request-budget" });
        continue;
      }

      scanKeys.add(scanKey);
      requests.set(key, { scanKey, spec, hidden, references: [ref] });
    }

    return { requests: [...requests.values()], unavailable };
  });
}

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

function snapshot(requests: readonly Request[]) {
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

function measure(requests: readonly Request[], worker: typeof candidateSearch) {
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
          unavailable.push({ ...position(r), reason: "worker-unavailable" });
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
          ...position(ref),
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

export function compareHourlyCandidates(
  window: typeof ShadowExport.Type,
  logs: readonly (typeof ArchivedLog.Type)[],
  hourIndex: number,
  worker = candidateSearch,
) {
  const { pages, unmatchedOrPartialPages } = browserPages(window, logs, hourIndex);

  return compareConfirmedPages(pages, hourIndex, worker).pipe(
    Effect.map((result) => ({
      ...result,
      unmatchedOrPartialPages,
      grantIdentity: "unverified",
      observedInventoryGeneration: "unverified",
      gatedDays: 0,
    })),
  );
}

export function compareConfirmedPages(
  pages: readonly ConfirmedPage[],
  hourIndex: number,
  worker = candidateSearch,
) {
  return Effect.gen(function* () {
    if (!Number.isSafeInteger(hourIndex) || hourIndex < 0 || hourIndex >= 48)
      return yield* new CaptureFailed({
        message: "Candidate comparison needs a completed hour index in [0,47].",
      });
    const work = yield* plan(pages);

    const common = {
      hourIndex,
      matchedPages: pages.length,
      scanLimit: maxScans,
      workerRequestLimit: maxRequests,
    };

    if (!work.requests.length)
      return {
        ...common,
        status: "no-supported-replay",
        before: null,
        after: null,
        comparisons: [],
        unavailable: work.unavailable,
      };

    const attempt = yield* Effect.result(
      Effect.gen(function* () {
        const url = yield* Config.Redacted("PG_MIGRATION_URL");

        return yield* measure(work.requests, worker).pipe(
          Effect.provide(PgClient.layer({ url, maxConnections: 1, prepare: false })),
        );
      }).pipe(Effect.timeout("120 seconds")),
    );

    if (Result.isFailure(attempt)) {
      const unavailable = work.requests.flatMap((req) =>
        req.references.map((r) => ({ ...position(r), reason: "snapshot-or-budget-unavailable" })),
      );

      return {
        ...common,
        status: "candidate-unavailable",
        before: null,
        after: null,
        comparisons: [],
        unavailable: [...work.unavailable, ...unavailable],
      };
    }

    const value = attempt.success;

    return {
      ...common,
      status: isDeepStrictEqual(value.before, value.after)
        ? "candidate-checkpoint-stable"
        : "candidate-checkpoint-changed",
      before: value.before,
      after: value.after,
      comparisons: value.comparisons,
      unavailable: [...work.unavailable, ...value.unavailable],
    };
  });
}
