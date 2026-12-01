import { expect, test } from "bun:test";
import type { Requester, EndRequest } from "@algolia/client-common";
import { liteClient } from "algoliasearch/lite";
import { NEXT_SEARCH_WINDOW } from "~/lib/search-observation-period";
import {
  shadowSchedule,
  type ShadowSchedule,
} from "~/lib/search-shadow-window";
import { HiddenSources } from "~/lib/hidden-source";
import { SearchApiKey } from "./search-api-key";
import {
  attestIssuedSearchGrant,
  signedByGrantIssuer,
} from "./search-grant-issuer";
import { createSsrWitness } from "./search-ssr-witness";

const start = "2026-12-01T00:00:00Z",
  now = Date.parse(start) + 1000;
const parent = "test-parent",
  serverKey = "test-server-key",
  appId = "FIXTURE";
const vin = "1FAFP40431F100001";
function issue(tier: "lite" | "full", sources: string[] = [], issuedAt = now) {
  return attestIssuedSearchGrant(
    parent,
    SearchApiKey.mint({
      tier,
      visitor: "never-store-this",
      nowMs: issuedAt,
      parentApiKey: parent,
      hidden: HiddenSources.of(sources),
    }),
  );
}
function installation(schedule: ShadowSchedule = start, clock = now) {
  const records: string[] = [],
    pending: Array<() => Promise<void>> = [];
  const witness = createSsrWitness({
    appId,
    serverKey,
    parentKey: parent,
    start: schedule,
    now: () => clock,
    after: (cb) => pending.push(cb),
    store: async (window, sent, value) => {
      expect(window).toBe(clock - 1000);
      expect(sent).toBe(clock);
      records.push(value);
    },
  });
  return {
    witness,
    records,
    flush: () => Promise.all(pending.splice(0).map((cb) => cb())),
  };
}
test("issuer binds the tier and key before handing a render across bundles", () => {
  const lite = issue("lite");
  expect(signedByGrantIssuer(parent, lite)).toBe(true);
  expect(signedByGrantIssuer(parent, { ...lite, tier: "full" })).toBe(false);
  expect(signedByGrantIssuer(parent, { ...lite, apiKey: "another" })).toBe(
    false,
  );
  expect(issue("lite").issuerProof).not.toBe(lite.issuerProof);
});
test.each([
  { schedule: start, clock: now },
  {
    schedule: shadowSchedule(start, "2026-12-03T00:00:00Z"),
    clock: NEXT_SEARCH_WINDOW + 1000,
  },
])("records a physical SSR result at $clock", async ({ schedule, clock }) => {
  const { witness, records, flush } = installation(schedule, clock);
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      requests++;
      const payload = await req.json();
      expect(payload.requests.length).toBe(2);
      return Response.json({
        results: [
          {
            page: 0,
            hitsPerPage: 24,
            nbHits: 1,
            exhaustiveNbHits: true,
            hits: [{ objectID: vin, neverStore: "record detail" }],
          },
          { page: 0, hitsPerPage: 24, nbHits: 0, hits: [] },
        ],
      });
    },
  });
  try {
    const requester: Requester = {
      send: async (req) => {
        const reply = await fetch(server.url, {
          method: req.method,
          body: req.data,
        });
        return {
          status: reply.status,
          content: await reply.text(),
          isTimedOut: false,
        };
      },
    };
    const client = liteClient(appId, serverKey, { requester });
    witness.attach(client.transporter.requester);
    witness.attach(client.transporter.requester);
    const grant = issue("full", ["pyp"], clock);
    const queries = {
      requests: [
        {
          indexName: "vehicles",
          query: "audi",
          page: 0,
          hitsPerPage: 24,
          filters: 'NOT source:"pyp"',
        },
        {
          indexName: "vehicles",
          query: "private phrase",
          page: 0,
          hitsPerPage: 24,
          filters: 'NOT source:"pyp"',
        },
      ],
    };
    const answer = await witness.scope(grant, () => client.search(queries));
    expect(answer.results.length).toBe(2);
    expect(requests).toBe(1);
    expect(records.length).toBe(0);
    await flush();
    expect(records.length).toBe(1);
    const output = records[0] ?? "";
    for (const sensitive of [
      "private phrase",
      "record detail",
      "never-store-this",
      serverKey,
      grant.apiKey,
      grant.issuerProof ?? "",
    ])
      expect(output.includes(sensitive)).toBe(false);
    expect(JSON.parse(output)).toMatchObject({
      path: "signed-in-ssr",
      batch: {
        grant: {
          credential: "unrestricted-server",
          tier: "full",
          hiddenSources: ["pyp"],
        },
        outsidePanel: 1,
        pages: [{ orderedVins: [vin], countPrecision: "exact", total: 1 }],
      },
    });
  } finally {
    await server.stop(true);
  }
});
test("failed, unscoped, forged, conflicting and foreign-origin attempts cannot emit evidence or change the returned promise", async () => {
  const { witness, records, flush } = installation();
  const reply = Promise.resolve({
    status: 200,
    isTimedOut: false,
    content: '{"results":[]}',
  });
  const requester: Requester = { send: () => reply };
  witness.attach(requester);
  const request: EndRequest = {
    method: "POST",
    url: "https://fixture-dsn.algolia.net/1/indexes/*/queries",
    headers: {
      "x-algolia-api-key": serverKey,
      "x-algolia-application-id": appId,
    },
    connectTimeout: 1000,
    responseTimeout: 1000,
    data: '{"requests":[]}',
  };
  expect(requester.send(request)).toBe(reply);
  const grant = issue("lite");
  for (const bad of [
    { ...request, url: "https://foreign.example/1/indexes/*/queries" },
    { ...request, url: request.url + "?x-algolia-api-key=wrong" },
  ]) {
    expect(witness.scope(grant, () => requester.send(bad))).toBe(reply);
  }
  expect(
    witness.scope({ ...grant, tier: "full" }, () => requester.send(request)),
  ).toBe(reply);
  const failure = Promise.resolve({
    status: 503,
    isTimedOut: false,
    content: "private error",
  });
  const failing: Requester = { send: () => failure };
  witness.attach(failing);
  expect(witness.scope(grant, () => failing.send(request))).toBe(failure);
  await flush();
  expect(records.length).toBe(0);
});
