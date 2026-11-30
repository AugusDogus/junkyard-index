import { IngestionSource } from "@junkyard-index/inventory/source";
import { classifyShadowCheckpoint } from "./hourly-shadow-checkpoint.ts";
import { HOUR_MS, logInterval, WINDOW_START } from "./hourly-shadow-inputs.ts";

export const vin = "1FTPW14596K123456";
const request = { indexName: "vehicles", hitsPerPage: 24, query: "audi", page: 0 };
export const iso = (t: number) => new Date(t).toISOString();

export function buyerHourFixture(index: number) {
  const { from, to } = logInterval(index);
  const start = WINDOW_START + index * HOUR_MS;
  const sentAt = start + HOUR_MS / 2;
  const capturedAt = start + HOUR_MS + 720_000;

  const bracket = {
    method: "OTHER",
    pathname: "/other",
    status: "other",
    signature: "a".repeat(64),
    requestBody: "",
    responseBody: "",
  };

  const log = {
    timestamp: iso(sentAt),
    method: "POST",
    pathname: "/1/indexes/*/queries",
    status: "200",
    signature: "b".repeat(64),
    requestBody: JSON.stringify({ requests: [request] }),
    responseBody: JSON.stringify({
      results: [
        { page: 0, hitsPerPage: 24, nbHits: 1, hits: [{ objectID: vin }], exhaustiveNbHits: true },
      ],
    }),
  };

  const page = {
    ordinal: 0,
    request,
    effectivePage: 0,
    effectiveHitsPerPage: 24,
    total: 1,
    countPrecision: "exact",
    orderedVins: [vin],
    mounted: { visibleLimit: 24, positions: [0] },
  };

  const submission = {
    version: 1,
    kind: "paired",
    sentAt,
    grant: { credential: "secured", tier: "free", hiddenSources: [], visibleLimit: "unknown" },
    batchSize: 1,
    auxiliary: 0,
    outsidePanel: 0,
    unknownGrant: 0,
    oversized: 0,
    invalidPages: 0,
    pages: [page],
  };

  const lowerBracket = iso(from - 1);
  const upperBracket = iso(to);

  const bucket = {
    coverage: { sourcePresence: "recorded" },
    limits: { batch: 1, clock: 0, capacity: 0, invalid: 0, oversized: 0 },
    records: [{ receivedAt: sentAt, provenance: "browser-reported", submission }],
  };

  return {
    version: 1,
    windowStart: WINDOW_START,
    index,
    redis: { capturedAt: iso(capturedAt), bucket },
    logs: {
      from: iso(from),
      to: iso(to),
      capturedAt: iso(capturedAt),
      lowerBracket,
      upperBracket,
      physicalPages: 1,
      archivedRows: 3,
      pageLimitReached: false,
      logs: [log, { ...bracket, timestamp: lowerBracket }, { ...bracket, timestamp: upperBracket }],
    },
    source: classifyShadowCheckpoint({
      capturedAt,
      sourceSamples: IngestionSource.literals.map((source) => ({
        source,
        examined: 1,
        publishedAt: sentAt,
        ownerHidden: 0,
      })),
      latestPublication: null,
      latestSearchReleaseAt: null,
      indexVersion: null,
      liveGeneration: null,
      inFlightGeneration: null,
      projector: null,
      retainedOutboxTip: null,
    }),
  };
}
