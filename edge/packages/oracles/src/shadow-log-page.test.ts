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

const flat = {
  indexName: "vehicles",
  query: "Audi Q5",
  hitsPerPage: 24,
  page: 1,
  filters: 'NOT source:"pyp"',
};

function logWith(request: Schema.Json) {
  return {
    ...raw,
    requestBody: JSON.stringify(
      { requests: [{ indexName: "vehicles", hitsPerPage: 0 }, request] },
      null,
      2,
    ),
  };
}

test("retains the same sanitized Audi page for disabled location and ranking options", () => {
  const canonical = sanitizedLog(raw);

  for (const log of [
    logWith({ ...flat, aroundLatLngViaIP: false }),
    logWith({ ...flat, getRankingInfo: false }),
    logWith({ ...flat, aroundLatLngViaIP: false, getRankingInfo: false }),
    {
      ...raw,
      requestBody: raw.requestBody.replace(
        "page=1",
        "page=1&aroundLatLngViaIP=false&getRankingInfo=false",
      ),
    },
    logWith({ ...flat, aroundLatLngViaIP: false, params: "getRankingInfo=false" }),
  ]) {
    expect(archivedPanelOrdinals(log)).toEqual([1]);
    expect(compareShadowBatch(batch, log)).toBe("complete");
    const stored = sanitizedLog(log);
    expect(stored).toEqual(canonical);
    expect(compareShadowBatch(batch, stored)).toBe("complete");
  }
});

test("keeps unsupported values, coordinates, unreviewed fields and duplicate options outside the panel", () => {
  for (const key of ["aroundLatLngViaIP", "getRankingInfo"]) {
    for (const request of [
      ...[true, "false", "False", "", 0, null, ["false"], { value: false }].map((value) => ({
        ...flat,
        [key]: value,
      })),
      ...["true", "False", "", "0", "false%00", "%", "%5Bfalse%5D", "false&" + key + "=false"].map(
        (value) => ({ ...flat, params: key + "=" + value }),
      ),
      { ...flat, [key]: false, params: key + "=false" },
      { ...flat, [key]: false, aroundLatLng: "12.3,45.6" },
      { ...flat, [key]: false, aroundRadius: 1000 },
      { ...flat, [key]: false, userToken: "private-marker" },
      { ...flat, [key]: false, unexpected: false },
    ]) {
      const log = logWith(request);
      expect(archivedPanelOrdinals(log) ?? []).toEqual([]);
      expect(compareShadowBatch(batch, log)).not.toBe("complete");
      const stored = sanitizedLog(log);
      expect(stored.requestBody).not.toContain("Audi");
      expect(stored.requestBody).not.toContain("private-marker");
      expect(stored.responseBody).not.toContain(id);
    }

    const withoutDuplicate = logWith({ ...flat, [key]: false });

    const ambiguous = {
      ...withoutDuplicate,
      requestBody: withoutDuplicate.requestBody.replace(
        JSON.stringify(key) + ": false",
        JSON.stringify(key) + ": true," + JSON.stringify(key) + ": false",
      ),
    };

    expect(archivedPanelOrdinals(ambiguous)).toBeNull();
    expect(compareShadowBatch(batch, ambiguous)).not.toBe("complete");
    expect(sanitizedLog(ambiguous).requestBody).toBe("");
  }
});

test("corroborates an exact first-window offset response at its physical ordinal", () => {
  const answer = {
    offset: 0,
    length: 24,
    nbHits: 1,
    exhaustiveNbHits: true,
    hits: [{ objectID: id, extra: "private" }],
  };

  const log = (v: Schema.Json) => ({
    ...raw,
    responseBody: JSON.stringify({ results: [{}, v] }),
  });

  expect(compareShadowBatch(batch, log(answer))).toBe("complete");

  const projected = sanitizedLog(log(answer));

  expect(projected.responseBody).not.toContain("private");
  expect(compareShadowBatch(batch, projected)).toBe("complete");
  expect(projected.responseBody).toBe(sanitizedLog(raw).responseBody);

  for (const changed of [
    { ...answer, offset: 24 },
    { ...answer, length: 100 },
    { ...answer, page: 0, hitsPerPage: 24 },
  ]) {
    expect(compareShadowBatch(batch, log(changed))).toBe("partial");
    expect(sanitizedLog(log(changed)).responseBody).toBe('{"results":[{},{}]}');
  }

  const clipped = log(answer);

  expect(
    compareShadowBatch(batch, { ...clipped, responseBody: clipped.responseBody.slice(0, -5) }),
  ).toBe("partial");
});
