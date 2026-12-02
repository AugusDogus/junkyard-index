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

function effectiveSpec(page: Page, hidden: Hidden) {
  return Effect.gen(function* () {
    // With no text, the newest virtual replica uses the same two arrival
    // ranks as the primary. Only the observed first-24 shape is enrolled.
    const firstNewest =
      page.request.indexName === "vehicles_newest" &&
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

    return Result.isSuccess(parsed) ? parsed.success : "unsupported-effective-parameters";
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
    }

    return { requests: [...requests.values()], unavailable, matchedPages, unmatchedOrPartialPages };
  });
}
