import type { Schema } from "effect";
import { digest } from "./candidate-slot.ts";
import { workerVersion } from "./candidate-witness-fixture.ts";
import type { CorpusFile } from "./search-release-corpus-data.ts";

const pinned = (value: Schema.Json) => {
  const bytes = JSON.stringify(value);

  return { bytes, sha256: digest(bytes) };
};

const vins = ["1FTPW14596K123456", "1FTPW14596K123457"];

export const sourceHits = vins.map((objectID) => ({
  objectID,
  arrivalDateKnown: 1,
  availableDateTs: 123,
}));

export const hits = vins.toReversed().map((objectID) => ({ objectID, source: "row52" }));

export const page = {
  page: 0,
  hitsPerPage: 24,
  nbHits: 2,
  hits: sourceHits,
  exhaustiveNbHits: true,
};

export const context = {
  capturedAt: "2026-11-30T12:00:00.000Z",
  status: 200,
  route: "/search",
  access: { visitor: "guest", path: "browser-backend", tier: "free", hiddenSources: [] },
};

export const source = {
  ...context,
  pathname: "/1/indexes/vehicles/query",
  requestBody: '{"hitsPerPage":24}',
  responseBody: JSON.stringify(page),
};

export const candidate = {
  ...context,
  ordinal: 0,
  spec: {
    page: 0,
    hitsPerPage: 24,
    terms: [],
    makes: [],
    models: [],
    yardNames: [],
    service: null,
    earliestArrival: null,
    minimumYear: null,
    maximumYear: null,
  },
  responseBody: JSON.stringify({ nbHits: 2, hits }),
};

const name = "junkyard-index-rewrite-api-parallel-test";
const url = "https://" + name + ".augusdogus.workers.dev/internal/buyer-search";
const ray = "0123456789abcdef";

type HttpCapture = { ray?: string; tier?: string; version?: string };

function worker(row: typeof candidate, capture: HttpCapture) {
  const at = Date.parse(row.capturedAt);

  const requestBody = JSON.stringify({
    spec: row.spec,
    access: { tier: capture.tier ?? row.access.tier, hiddenSources: row.access.hiddenSources },
  });

  return {
    kind: "http",
    transcript: pinned({
      url,
      method: "POST",
      requestBody,
      responseBody: row.responseBody,
      status: row.status,
      cfRay: ray + "-ORD",
      startedAt: at,
      finishedAt: at + 1,
    }),
    invocation: pinned({
      timestamp: at,
      $workers: {
        requestId: capture.ray ?? ray,
        scriptName: name,
        scriptVersion: { id: capture.version ?? workerVersion },
        outcome: "ok",
        eventType: "fetch",
        event: { request: { url, method: "POST" }, response: { status: 200 } },
      },
    }),
  };
}

type RosterFile = { roster?: CorpusFile };

export function fixedGoldenFixture(
  old: typeof source & RosterFile = source,
  replays: readonly (typeof candidate & RosterFile)[] = [candidate],
  capture: HttpCapture = {},
) {
  const legacy = pinned({
    origin: "https://junkyardindex.com",
    deployment: "dpl_fixture",
    kind: "legacy-app-search-api",
    cases: [old],
  });

  const fresh = pinned({
    kind: "parallel-search-api",
    legacySha256: legacy.sha256,
    cases: replays.map((r) => {
      const row = {
        ordinal: r.ordinal,
        route: r.route,
        access: r.access,
        worker: worker(r, capture),
      };

      return r.roster ? { ...row, roster: r.roster } : row;
    }),
  });

  return { legacy, candidate: fresh };
}
