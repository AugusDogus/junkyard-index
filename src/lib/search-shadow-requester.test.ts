import { expect, mock, test } from "bun:test";
import { liteClient } from "algoliasearch/dist/lite/builds/browser";
import type { EndRequest } from "@algolia/client-common";
import { BrowserSearchKey } from "./browser-search-key";
import { SearchApiKey } from "~/server/search-api-key";
import { HiddenSources } from "./hidden-source";
import { SearchRequestMemo } from "./search-request-memo";
import { observeSearchRequester } from "./search-shadow-requester";
import {
  projectPhysicalBatch,
  type ShadowSubmission,
} from "./search-shadow-batch";
import { SEARCH_CARD_ATTRIBUTES } from "./search-vehicles";

const start = "2026-11-30T10:00:00Z",
  sentAt = Date.parse(start) + 1000;
const query = {
  indexName: "vehicles_newest",
  query: "Audi SQ5",
  page: 0,
  hitsPerPage: 24,
  attributesToRetrieve: [...SEARCH_CARD_ATTRIBUTES],
  attributesToHighlight: [],
  attributesToSnippet: [],
  advancedSyntax: true,
  advancedSyntaxFeatures: ["exactPhrase", "excludeWords"],
  facetFilters: [["yardTypes:self_service"]],
};
const vins = ["1FTPW14596K123456", "1FTPW14596K123457"];
const hit = {
  page: 0,
  hitsPerPage: 24,
  nbHits: 2,
  exhaustiveNbHits: true,
  hits: vins.map((objectID) => ({
    objectID,
    private: "never collect",
    _geoloc: { lat: 1, lng: 2 },
  })),
};
const answer = {
  status: 200,
  isTimedOut: false,
  content: JSON.stringify({ results: [hit] }),
};
function mint(tier: "free" | "full", hidden: string[], nowMs: number) {
  return SearchApiKey.mint({
    parentApiKey: "test",
    tier,
    visitor: "local fixture",
    nowMs,
    hidden: HiddenSources.of(hidden),
  });
}
test("the browser memo and grant rotation retain the credential used for each completed physical fetch", async () => {
  const free = mint("free", ["pyp"], sentAt),
    full = mint("full", ["row52"], sentAt + 1000);
  const keys = BrowserSearchKey.create(
    async () => Response.json(full),
    () => sentAt,
  );
  keys.prime(free);
  const sent = Promise.withResolvers<void>(),
    first = Promise.withResolvers<typeof answer>();
  const send = mock(async (_request: EndRequest) => {
    if (send.mock.calls.length === 1) {
      sent.resolve();
      return first.promise;
    }
    return answer;
  });
  const records: ShadowSubmission[] = [];
  const collect = Promise.withResolvers<void>();
  const observed = observeSearchRequester(
    { send },
    {
      start,
      now: () => sentAt,
      grantFor: keys.evidenceFor,
      schedule: (w) => w(),
      submit: async (row) => {
        records.push(row);
        if (records.length === 2) collect.resolve();
      },
    },
  );
  const client = liteClient("APP", free.apiKey, {
    requester: SearchRequestMemo.create(observed, { now: () => sentAt }),
  });
  const req1 = {
    requests: [
      {
        ...query,
        filters: 'NOT source:"pyp"',
        aroundLatLngViaIP: false,
        getRankingInfo: false,
      },
    ],
  };
  const running = client.search(req1);
  await sent.promise;
  keys.renewFor("full");
  const newKey = await keys.current();
  client.setClientApiKey({ apiKey: newKey });
  const req2 = { requests: [{ ...query, filters: 'NOT source:"row52"' }] };
  const second = await client.search(req2);
  expect(await client.search(req2)).toEqual(second);
  first.resolve(answer);
  expect((await running).results).toEqual(second.results);
  await collect.promise;
  expect(send.mock.calls.length).toBe(2);
  expect(records).toMatchObject([
    {
      kind: "paired",
      grant: {
        tier: "full",
        hiddenSources: ["row52"],
        credential: "secured",
        visibleLimit: "unknown",
      },
      pages: [{ ordinal: 0, orderedVins: vins, total: 2 }],
    },
    {
      kind: "paired",
      grant: {
        tier: "free",
        hiddenSources: ["pyp"],
        credential: "secured",
        visibleLimit: "unknown",
      },
      pages: [{ ordinal: 0, orderedVins: vins, total: 2 }],
    },
  ]);
  const json = JSON.stringify(records);
  for (const value of [
    free.apiKey,
    full.apiKey,
    '"_geoloc":',
    "never collect",
    "local fixture",
  ])
    expect(json).not.toContain(value);
});
test("only exact disabled geo flags project to the ordinary reviewed page", () => {
  const flags = { aroundLatLngViaIP: false, getRankingInfo: false };
  const observe = (extra: Record<string, unknown>, known = true) =>
    projectPhysicalBatch(
      sentAt,
      known
        ? {
            credential: "secured",
            tier: "free",
            hiddenSources: [],
            visibleLimit: "unknown",
          }
        : null,
      JSON.stringify({ requests: [{ ...query, ...extra }] }),
      answer.content,
    );
  const ordinary = observe({});
  expect(ordinary).toMatchObject({
    outsidePanel: 0,
    pages: [{ request: query }],
  });
  for (const key of Object.keys(flags)) {
    expect(observe({ [key]: false })).toEqual(ordinary);
    expect(observe({ params: key + "=false" })).toEqual(ordinary);
    for (const extra of [
      { ...flags, [key]: true },
      { [key]: "false" },
      { [key]: [false] },
      { [key]: { value: false } },
      { params: key + "=true" },
      { params: key + "=[false]" },
      { params: key + "=0" },
      { params: key + "=false&" + key + "=false" },
      { [key]: false, params: key + "=true" },
    ]) {
      expect(observe(extra)).toMatchObject({ outsidePanel: 1, pages: [] });
    }
  }
  expect(observe(flags)).toEqual(ordinary);
  expect(
    observe({ params: "aroundLatLngViaIP=false&getRankingInfo=false" }),
  ).toEqual(ordinary);
  expect(observe(flags, false)).toMatchObject({ unknownGrant: 1, pages: [] });
  for (const extra of [
    { aroundLatLng: "1,2" },
    { filters: 'locationName:"private"' },
    { query: "private" },
    { unreviewed: false },
  ]) {
    expect(observe({ ...flags, ...extra })).toMatchObject({
      outsidePanel: 1,
      pages: [],
    });
  }
});
test("coverage counts unsupported, missing grants, oversized and auxiliary observations separately", () => {
  const known = {
    credential: "secured",
    tier: "free",
    hiddenSources: [],
    visibleLimit: "unknown",
  } as const;
  const observe = (
    requests: unknown[],
    results: unknown[],
    unknownGrant = false,
  ) =>
    projectPhysicalBatch(
      sentAt,
      unknownGrant ? null : { ...known, hiddenSources: [] },
      JSON.stringify({ requests }),
      JSON.stringify({ results }),
    );
  expect(
    observe(
      [{ ...query, aroundLatLng: "1,2" }, query, { ...query, hitsPerPage: 0 }],
      [hit, hit, {}],
    ),
  ).toMatchObject({
    outsidePanel: 1,
    auxiliary: 1,
    unknownGrant: 0,
    pages: [{ ordinal: 1, orderedVins: vins }],
  });
  expect(observe([query], [hit], true)).toMatchObject({
    unknownGrant: 1,
    pages: [],
    grant: null,
  });
  const huge = {
    ...hit,
    hitsPerPage: 1000,
    hits: Array.from({ length: 700 }, (_, i) => ({
      objectID: "1FTPW14596K" + String(i).padStart(6, "0"),
    })),
  };
  expect(observe([{ ...query, hitsPerPage: 1000 }], [huge])).toMatchObject({
    oversized: 1,
    pages: [],
  });
  expect(
    observe([query], [{ ...hit, hits: [{ objectID: "email@example.com" }] }]),
  ).toMatchObject({ invalidPages: 1, pages: [] });
});
test("observer preparation, scheduler and transport errors preserve response and original promise", async () => {
  const request = {
    url: "https://example.algolia.net/1/indexes/*/queries",
    method: "POST",
    data: "{}",
    headers: {},
    connectTimeout: 1,
    responseTimeout: 1,
  } as const;
  const result = Promise.resolve(answer),
    failed = Promise.reject(new Error("provider timeout"));
  void failed.catch(() => undefined);
  for (const response of [result, failed]) {
    const observed = observeSearchRequester(
      { send: () => response },
      {
        start,
        now: () => sentAt,
        grantFor: () => {
          throw new Error("grant missing");
        },
        schedule: () => {
          throw new Error("scheduler unavailable");
        },
        submit: async () => {
          throw new Error("collector down");
        },
      },
    );
    expect(observed.send(request)).toBe(response);
  }
});

test("a failed collector runs after the original successful answer and never triggers a provider retry", async () => {
  const signal = Promise.withResolvers<void>(),
    result = Promise.resolve(answer),
    calls = mock(() => result);
  const observed = observeSearchRequester(
    { send: calls },
    {
      start,
      now: () => sentAt,
      grantFor: () => null,
      schedule: (work) => setTimeout(work, 0),
      submit: async () => {
        signal.resolve();
        throw new Error("offline");
      },
    },
  );
  const consumed = observed.send({
    url: "https://example.algolia.net/1/indexes/*/queries",
    method: "POST",
    headers: { "x-algolia-api-key": "synthetic" },
    data: '{"requests":[]}',
    connectTimeout: 1,
    responseTimeout: 1,
  });
  expect(consumed).toBe(result);
  expect(await consumed).toEqual(answer);
  await signal.promise;
  expect(calls).toHaveBeenCalledTimes(1);
});

test("only a new physical SDK answer has an in-tab marker and grant renewals invalidate it", async () => {
  const { createMountObserver } = await import("./search-shadow-mount");
  const keys = BrowserSearchKey.create(async () =>
    Response.json(mint("free", [], sentAt)),
  );
  const issued = mint("free", [], sentAt);
  keys.prime(issued);
  const mount = createMountObserver(keys.generation);
  const finish = Promise.withResolvers<ShadowSubmission>();
  const grace = Promise.withResolvers<void>();
  const client = liteClient("APP", issued.apiKey, {
    requester: SearchRequestMemo.create(
      observeSearchRequester(
        { send: async () => answer },
        {
          start,
          now: () => sentAt,
          grantFor: keys.evidenceFor,
          captureMounts: (key) =>
            mount.dispatched(key ? keys.generation(key) : null),
          schedule: (work) => work(),
          grace: () => grace.promise,
          submit: async (report) => finish.resolve(report),
        },
      ),
    ),
  });
  const read = () =>
    mount.search(keys.generation(), () => client.search({ requests: [query] }));
  const first = (await read()).results[0];
  if (!first || !("hits" in first)) throw new Error("Missing fixture page.");
  expect(mount.capturePage(first.hits, first.hits, 24)).toBeFunction();
  expect(JSON.stringify(first)).toBe(JSON.stringify(hit));
  const memo = (await read()).results[0];
  if (!memo || !("hits" in memo)) throw new Error("Missing cached page.");
  expect(mount.capturePage(memo.hits, memo.hits, 24)).toBeUndefined();
  expect(mount.capturePage(first.hits, first.hits, 24)).toBeUndefined();
  const old = keys.generation();
  keys.prime({
    ...issued,
    apiKey: "replacement",
    expiresInSeconds: issued.expiresInSeconds + 1000,
  });
  expect(keys.generation()).not.toBe(old);
  expect(keys.generation(issued.apiKey)).toBeNull();
  grace.resolve();
  expect(await finish.promise).toMatchObject({
    kind: "paired",
    pages: [{ orderedVins: vins }],
  });
});

test("oversized or failed mount evidence retains the original physical packet", async () => {
  const expected = projectPhysicalBatch(
    sentAt,
    null,
    JSON.stringify({ requests: [query] }),
    answer.content,
  );
  for (const captureMounts of [
    () => () => {
      throw new Error("fixture mount failed");
    },
    () => {
      throw new Error("fixture lookup failed");
    },
    () => (report: ShadowSubmission) => ({
      ...report,
      extra: "x".repeat(8192),
    }),
  ]) {
    const done = Promise.withResolvers<ShadowSubmission>();
    const client = liteClient("APP", "fixture", {
      requester: observeSearchRequester(
        { send: async () => answer },
        {
          start,
          now: () => sentAt,
          grantFor: () => null,
          captureMounts,
          schedule: (work) => work(),
          submit: async (report) => done.resolve(report),
        },
      ),
    });
    await client.search({ requests: [query] });
    expect(await done.promise).toEqual(expected);
  }
});

test("retains the secured free page when Algolia answers with offset zero and length 24", () => {
  const grant = {
    credential: "secured",
    tier: "free",
    visibleLimit: "unknown",
    hiddenSources: [],
  } as const;
  const request = JSON.stringify({ requests: [{ ...query, page: 1 }] });
  const offset = {
    offset: 0,
    length: 24,
    hits: hit.hits,
    nbHits: hit.nbHits,
    exhaustiveNbHits: hit.exhaustiveNbHits,
  };
  const project = (results: object[]) =>
    projectPhysicalBatch(
      sentAt,
      { ...grant, hiddenSources: [] },
      request,
      JSON.stringify({ results }),
    );

  expect(project([offset])).toMatchObject({
    kind: "paired",
    invalidPages: 0,
    pages: [
      {
        request: { page: 1 },
        effectivePage: 0,
        effectiveHitsPerPage: 24,
        orderedVins: vins,
        countPrecision: "exact",
      },
    ],
  });
  for (const other of [
    { ...offset, offset: 1 },
    { ...offset, length: 23 },
    { ...offset, page: 0 },
    { ...offset, hitsPerPage: 24 },
  ])
    expect(project([other])).toMatchObject({ invalidPages: 1, pages: [] });
});
