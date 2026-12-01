import { expect, test } from "bun:test";
import { Schema } from "effect";
import { ArchivedLog, archivedPanelOrdinals, compareShadowBatch } from "./shadow-log-page.ts";
import { sanitizedLog } from "./hourly-shadow-log.ts";

import { PairedSubmission } from "./shadow-observation-page.ts";

const id = "1FTPW14596K123456";

const batch = Schema.decodeUnknownSync(PairedSubmission)({
  version: 1,
  kind: "paired",
  sentAt: 100,
  grant: { credential: "secured", tier: "free", visibleLimit: "unknown", hiddenSources: ["pyp"] },
  batchSize: 2,
  auxiliary: 1,
  outsidePanel: 0,
  unknownGrant: 0,
  invalidPages: 0,
  oversized: 0,
  pages: [
    {
      ordinal: 1,
      request: { indexName: "vehicles", query: "Audi Q5", hitsPerPage: 24, page: 1 },
      effectivePage: 0,
      effectiveHitsPerPage: 24,
      total: 1,
      countPrecision: "exact",
      orderedVins: [id],
    },
  ],
});

const raw = Schema.decodeUnknownSync(ArchivedLog)({
  timestamp: "2026-11-30T00:00:00Z",
  signature: "test",
  method: "POST",
  pathname: "/1/indexes/*/queries",
  status: "200",
  observedSubqueryCount: 2,
  requestHitCount: "99",
  requestBody: JSON.stringify({
    requests: [
      { indexName: "vehicles", hitsPerPage: 0 },
      {
        indexName: "vehicles",
        params: "query=Audi+Q5&hitsPerPage=24&page=1&filters=NOT+source%3A%22pyp%22",
      },
    ],
  }),
  responseBody: JSON.stringify({
    results: [
      { nbHits: 99 },
      { nbHits: 1, page: 0, hitsPerPage: 24, exhaustiveNbHits: true, hits: [{ objectID: id }] },
    ],
  }),
});

test("uses the same physical ordinal, hidden-source clause, effective page and complete returned order", () => {
  expect(compareShadowBatch(batch, raw)).toBe("complete");

  for (const changed of [
    raw.requestBody.replace("pyp", "bristol"),
    raw.requestBody.replace("Q5", "SQ5"),
    raw.requestBody.replace("page=1", "page=2"),
    raw.requestBody.replace("page=1", "page=1&page=1"),
  ])
    expect(compareShadowBatch(batch, { ...raw, requestBody: changed })).toBe("different");

  for (const changed of [
    raw.responseBody.replace(id, "1FTPW14596K123457"),
    raw.responseBody.replace('"page":0', '"page":1'),
    raw.responseBody.replace('"nbHits":1', '"nbHits":2'),
    raw.responseBody.replace("true", "false"),
  ])
    expect(compareShadowBatch(batch, { ...raw, responseBody: changed })).toBe("different");
  expect(compareShadowBatch(batch, { ...raw, requestBody: '{"requests":[{' })).toBe("partial");
  expect(compareShadowBatch(batch, { ...raw, responseBody: '{"results":[{' })).toBe("partial");
});

test("rejects duplicate JSON properties before selecting a physical request", () => {
  for (const duplicate of [
    '"indexName":"wrong","indexName":"vehicles"',
    '"indexName":"vehicles","indexName":"vehicles"',
    String.raw`"\u0069ndexName":"wrong","indexName":"vehicles"`,
  ]) {
    const log = {
      ...raw,
      requestBody: raw.requestBody
        .replace('"params":', '"getRankingInfo":false,"params":')
        .replaceAll('"indexName":"vehicles"', duplicate),
    };

    expect(archivedPanelOrdinals(log)).toBeNull();
    expect(compareShadowBatch(batch, log)).not.toBe("complete");
    expect(sanitizedLog(log).requestBody).toBe("");
  }
});
