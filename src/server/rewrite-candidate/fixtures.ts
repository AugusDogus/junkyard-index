import type { SearchWindowStart } from "~/lib/search-observation-period";
import { HiddenSources } from "~/lib/hidden-source";
import {
  INGESTION_SOURCES,
  type IngestionSource,
} from "~/lib/ingestion-source";
import { HOUR, WINDOW_START } from "../rewrite-receipts/receipt";
import { sha256 } from "../rewrite-receipts/storage";
import type { CandidateCommand } from "./request";

export const vin = "1HGCM82633A004352";
export const ready = WINDOW_START + HOUR + 720000;
const iso = (ms: number) => new Date(ms).toISOString();

export function sampleHour(
  start: SearchWindowStart = WINDOW_START,
  indexName: "vehicles" | "vehicles_newest" = "vehicles",
  query = "audi",
  hiddenSources: IngestionSource[] = [],
) {
  const ready = start + HOUR + 720000;
  const sentAt = start + 100000;
  const request = {
    indexName,
    hitsPerPage: 24,
    query,
    page: 0,
  } as const;
  const page = {
    ordinal: 0,
    request,
    effectivePage: 0,
    effectiveHitsPerPage: 24,
    total: 1,
    orderedVins: [vin],
    countPrecision: "exact" as const,
    mounted: { visibleLimit: 24, positions: [0] },
  };
  const submission = {
    version: 1,
    kind: "paired",
    sentAt,
    grant: {
      credential: "secured",
      tier: "free",
      hiddenSources,
      visibleLimit: "unknown",
    },
    batchSize: 1,
    auxiliary: 0,
    outsidePanel: 0,
    oversized: 0,
    invalidPages: 0,
    unknownGrant: 0,
    pages: [page],
  };
  const log = {
    timestamp: iso(sentAt),
    signature: "b".repeat(64),
    method: "POST",
    status: "200",
    pathname: "/1/indexes/*/queries",
    requestBody: JSON.stringify({
      requests: [
        {
          ...request,
          filters: HiddenSources.algoliaFilter(HiddenSources.of(hiddenSources)),
        },
      ],
    }),
    responseBody: JSON.stringify({
      results: [
        {
          page: 0,
          hitsPerPage: 24,
          nbHits: 1,
          hits: [{ objectID: vin }],
          exhaustiveNbHits: true,
        },
      ],
    }),
  };
  return {
    version: 1,
    windowStart: start,
    index: 0,
    redis: {
      capturedAt: iso(ready),
      bucket: {
        limits: { batch: 1, clock: 0, capacity: 0, invalid: 0, oversized: 0 },
        records: [
          { provenance: "browser-reported", receivedAt: sentAt, submission },
        ],
        coverage: { sourcePresence: "recorded" },
      },
    },
    logs: {
      from: iso(start - 601000),
      to: iso(start + HOUR + 601000),
      capturedAt: iso(ready),
      physicalPages: 1,
      archivedRows: 1,
      lowerBracket: null,
      upperBracket: null,
      pageLimitReached: false,
      logs: [log],
    },
    source: {
      capturedAt: ready,
      sourceSamples: INGESTION_SOURCES.map((source) => ({
        source,
        examined: 0,
        publishedAt: null,
        ownerHidden: 0,
      })),
      latestPublication: null,
      latestSearchReleaseAt: null,
      indexVersion: null,
      liveGeneration: null,
      inFlightGeneration: null,
      projector: null,
      retainedOutboxTip: null,
      visibility: { status: "observed", hiddenSources: [] },
      projection: "missing-checkpoint",
      historicalRequestGeneration: "unknown",
    },
  };
}

export const spec = {
  terms: ["audi"],
  makes: [],
  models: [],
  yardNames: [],
  service: null,
  earliestArrival: null,
  minimumYear: null,
  maximumYear: null,
  page: 0,
  hitsPerPage: 24,
};

export function sampleCommand(receipt = sampleHour()): CandidateCommand {
  return {
    version: 1,
    windowStart: receipt.windowStart,
    index: 0,
    buyerSha256: sha256(JSON.stringify(receipt)),
    slot: 0,
    record: 0,
    ordinal: 0,
    logRow: 0,
    requestSha256: sha256(JSON.stringify([spec, []])),
    challenge: "a".repeat(64),
  };
}
