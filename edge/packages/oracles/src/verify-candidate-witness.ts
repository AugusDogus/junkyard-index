import assert from "node:assert/strict";
import { PgClient } from "@effect/sql-pg";
import { search, SearchSpec } from "@junkyard-index/search";
import { ConfigProvider, Effect, Redacted, Schema } from "effect";
import { buyerHourFixture, vin } from "./buyer-hour-fixture.ts";
import { sanitizedLog } from "./hourly-shadow-log.ts";
import { candidateRelay } from "./candidate-relay.ts";
import { digest, type SlotStore } from "./candidate-slot.ts";
import { observeCandidate } from "./candidate-witness.ts";
import { observationPeriod } from "./search-observation-period.ts";

const pg = process.env.TEST_CANDIDATE_PG;

if (!pg || !/^postgresql:\/\/postgres@127\.0\.0\.1:[0-9]+\/postgres$/u.test(pg))
  throw Error("Set TEST_CANDIDATE_PG to the disposable loopback Postgres fixture.");

const fixture = buyerHourFixture(0);
const [log, ...brackets] = fixture.logs.logs;
const record = fixture.redis.bucket.records[0];
const page = record?.submission.pages[0];

if (!log || !record || !page) throw Error("Missing physical Algolia fixture.");

const request = {
  ...page.request,
  indexName: "vehicles_newest",
  query: "",
  numericFilters: ["year>=2009"],
};

const orderedVins = ["1FTPW14596K123457", vin];

const archived = sanitizedLog({
  ...log,
  requestBody: JSON.stringify({ requests: [request] }),
  responseBody: JSON.stringify({
    results: [
      {
        offset: 0,
        length: 24,
        nbHits: 2,
        exhaustiveNbHits: true,
        hits: orderedVins.map((objectID) => ({ objectID })),
      },
    ],
  }),
});

const body = JSON.stringify({
  ...fixture,
  redis: {
    ...fixture.redis,
    bucket: {
      ...fixture.redis.bucket,
      records: [
        {
          ...record,
          submission: {
            ...record.submission,
            pages: [{ ...page, request, total: 2, orderedVins }],
          },
        },
      ],
    },
  },
  logs: { ...fixture.logs, logs: [archived, ...brackets] },
});

const now = fixture.source.capturedAt + 2;
const version = "3b9273e6-f19e-4095-92df-1cc362cf9caa";
const token = "ab".repeat(32);

const stage = {
  origin: "https://junkyard-index-rewrite-api-parallel-test.augusdogus.workers.dev",
  version,
  oracle: Redacted.make("synthetic"),
};

let sent = 0;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    assert.equal(new URL(req.url).pathname, "/internal/search");
    assert.equal(req.headers.get("authorization"), "Bearer synthetic");

    const spec = Schema.decodeUnknownSync(SearchSpec)(await req.json(), {
      onExcessProperty: "error",
    });

    assert.deepEqual(spec.terms, []);
    assert.equal(spec.minimumYear, 2009);
    assert.equal(spec.sort, "newest");
    assert.deepEqual(
      { page: spec.page, hitsPerPage: spec.hitsPerPage },
      { page: 0, hitsPerPage: 24 },
    );
    sent++;

    const result = await Effect.runPromise(
      search(spec).pipe(
        Effect.provide(
          PgClient.layer({ url: Redacted.make(pg), maxConnections: 1, prepare: false }),
        ),
      ),
    );

    return Response.json(result);
  },
});

try {
  const results = new Map<string, string>();

  const store: SlotStore = {
    readBuyer: async () => body,
    reserve: async (i, s) => {
      const k = i + "/" + s;

      if (results.has(k)) return "existing";
      results.set(k, "");

      return "reserved";
    },
    read: async (i, s) => results.get(i + "/" + s) ?? null,
    publish: async (r) => {
      results.set(r.index + "/" + r.slot, JSON.stringify(r));
    },
  };

  const route = candidateRelay(
    store,
    stage,
    digest(token),
    (url, init) => fetch(new URL(url.pathname, server.url), init),
    () => now,
  );

  const endpoint =
    "https://junkyardindex.com/api/internal/rewrite/candidate/v1/" +
    observationPeriod.start +
    "/replay";

  assert.equal((await route(new Request(endpoint, { method: "POST" }))).status, 401);
  assert.equal(
    (await route(new Request(endpoint + "?target=elsewhere", { method: "POST" }))).status,
    404,
  );
  assert.equal(sent, 0);

  const relay = async (
    cmd: Parameters<ReturnType<typeof import("./candidate-relay.ts").candidateRelayClient>>[0],
    signal: AbortSignal,
  ) => {
    const r = await route(
      new Request(endpoint, {
        method: "POST",
        signal,
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(cmd),
      }),
    );

    if (!r.ok) throw Error("Missing fixture slot");

    return r.text();
  };

  const readUrl = pg.replace("postgres@", observationPeriod.readerRole + "@");

  const run = (url: string) =>
    Effect.runPromise(
      observeCandidate(body, digest(body), 0, version, relay, () => now).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ CANDIDATE_WITNESS_READER_URL: url })),
        ),
      ),
    );

  const observed = await run(readUrl);
  assert.equal(observed.candidate.status, "candidate-checkpoint-stable");
  assert.equal(observed.candidate.comparisons.length, 1);
  assert.deepEqual(
    observed.measured[0]?.result.hits.map((hit) => hit.objectID),
    orderedVins,
  );
  const comparison = observed.candidate.comparisons[0];

  assert.equal(comparison?.currentEligibilityAgrees, true);
  assert.equal(comparison?.workerMatchesSqlPage, true);
  assert.deepEqual(
    {
      n: comparison?.independent.n,
      missing: comparison?.independent.missing,
      unexpected: comparison?.independent.unexpected,
    },
    { n: 2, missing: 0, unexpected: 0 },
  );
  assert.equal(observed.measured.length, 1);
  assert.equal(observed.candidate.gatedDays, 0);
  assert.equal(sent, 1);
  const repeated = await run(readUrl);
  assert.equal(repeated.candidate.comparisons.length, 0);
  assert.equal(repeated.candidate.unavailable.length, 1);
  assert.equal(sent, 1);
  assert.equal((await run(pg)).candidate.status, "candidate-unavailable");
  assert.equal(sent, 1);
  console.log(
    JSON.stringify({
      stable: 1,
      eligibleVins: 2,
      activeWorkerRequests: sent,
      staleChallengesRefused: 1,
      administratorConnectionsRefused: 1,
      gatedDays: 0,
    }),
  );
} finally {
  await server.stop(true);
}
