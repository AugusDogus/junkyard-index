import type { BuyerAccess, SearchSpec } from "@junkyard-index/search";
import { Effect, Result, Schema } from "effect";
import { parseRecordedRequest } from "./replay-request.ts";
import type { ArchivedLog } from "./shadow-log-page.ts";
import { corroborate, type ShadowExport } from "./shadow-log-window.ts";
import type { ObservedPage } from "./shadow-observation-page.ts";

export const maxScans = 2,
  maxRequests = 16;

type Page = typeof ObservedPage.Type;

type Hidden = BuyerAccess["hiddenSources"];

type NewestReplay = "legacy-primary" | "newest" | "unsupported";

export function newestReplay(
  version: string,
  verifiedVersion = process.env.CANDIDATE_RELAY_NEWEST_API_VERSION,
): NewestReplay {
  if (
    version === "d4ca41e0-0adf-48ff-978b-e01bee7105b6" ||
    version === "8ffd47db-5177-4349-8ffa-547381e6416f"
  )
    return "legacy-primary";

  if (version === "7bad01e2-7251-42cd-b133-385ee9fb6daf") return "unsupported";

  return version === verifiedVersion &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(version)
    ? "newest"
    : "unsupported";
}

function effectiveSpec(page: Page, hidden: Hidden, mode: NewestReplay) {
  return Effect.gen(function* () {
    // Only the observed empty first page of the newest replica is enrolled.
    const firstNewest =
      page.request.indexName === "vehicles_newest" &&
      mode !== "unsupported" &&
      !page.request.query?.trim() &&
      page.effectivePage === 0 &&
      page.effectiveHitsPerPage === 24;

    if (page.request.indexName !== "vehicles" && !firstNewest) return "replica-sort";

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

    if (Result.isFailure(parsed)) return "unsupported-effective-parameters";

    if (!firstNewest || mode !== "newest") return parsed.success;

    // The v1 relay hashes the declaration-order JSON bytes of both identities.
    const { terms, ...rest } = parsed.success;

    return { terms, sort: "newest" as const, ...rest };
  });
}

type Position = { record: number; ordinal: number; logRow: number };

type Reference = Position & { page: Page };

export type CandidateRequest = {
  scanKey: string;
  spec: SearchSpec;
  hidden: Hidden;
  references: Reference[];
};

export type Unavailable = Position & { reason: string };

const position = (r: Position) => ({ record: r.record, ordinal: r.ordinal, logRow: r.logRow });

export function planCandidateRequests(
  window: typeof ShadowExport.Type,
  logs: readonly (typeof ArchivedLog.Type)[],
  hour: number,
  mode: NewestReplay = "unsupported",
) {
  return Effect.gen(function* () {
    const requests = new Map<string, CandidateRequest>(),
      scanKeys = new Set<string>(),
      unavailable: Unavailable[] = [];

    let matchedPages = 0,
      unmatchedOrPartialPages = 0;

    for (const m of corroborate(window, logs).matches) {
      if (m.hour !== hour) continue;
      const packet = window.hours[m.hour]?.records[m.record]?.submission;

      if (!packet || packet.kind !== "paired" || !packet.grant) continue;
      const logRow = m.possibleLogRows[0];

      if (m.status !== "complete" || m.possibleLogRows.length !== 1 || logRow === undefined) {
        unmatchedOrPartialPages += packet.pages.length;
        continue;
      }

      matchedPages += packet.pages.length;
      const hidden = [...packet.grant.hiddenSources].sort();

      for (const p of packet.pages) {
        const ref = { record: m.record, ordinal: p.ordinal, logRow, page: p };
        const spec = yield* effectiveSpec(p, hidden, mode);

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
    }

    return { requests: [...requests.values()], unavailable, matchedPages, unmatchedOrPartialPages };
  });
}
