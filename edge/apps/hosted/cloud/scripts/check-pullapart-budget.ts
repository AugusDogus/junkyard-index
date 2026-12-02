import { verifyPullapartReceipts } from "./verify-pullapart-receipts.ts";
import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { PgClient } from "@effect/sql-pg";
import {
  pullapartRequest,
  type PullapartRequest,
} from "@junkyard-index/crawlers/pullapart-request";
import { Config, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { admit, finish } from "../src/crawl-budget/authority.ts";
import { createGroupedCrawlBudget } from "../src/migrations/grouped-crawl-budget.ts";
import { createPullapartJointDemand } from "../src/migrations/pullapart-joint-demand.ts";
import { createCrawlBudget } from "../src/migrations/crawl-budget.ts";
import { admissionFor, complete, reserve } from "../src/pullapart/budget.ts";

const day = "2026-12-01";
const start = Date.parse(day + "T12:00:00Z");
const address = (request: PullapartRequest) => admissionFor(crypto.randomUUID(), request);

const verify = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  yield* clock.setTime(start);
  const time = clock.currentTimeMillis;
  yield* createCrawlBudget;
  yield* createGroupedCrawlBudget;
  yield* createPullapartJointDemand;
  yield* verifyPullapartReceipts;

  const locations = address(pullapartRequest.locations()),
    geo = address(pullapartRequest.geo("12345"));

  const make = address(pullapartRequest.makes(3)),
    search = address(pullapartRequest.search(3, 2)),
    image = address(pullapartRequest.image({ locID: 3, ticketID: 1, lineID: 2 }));

  const host = (request: typeof make) => "host:" + request.destination.url.hostname;

  for (const scope of [host(locations), host(geo), host(make), host(image), "yard:fixture"])
    yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms) VALUES(${scope},4,1,150,5000)`;

  for (const req of [locations, geo])
    yield* sql`INSERT INTO crawl_budget.discovery_route VALUES('pullapart',${req.destination.url.href},${host(req)})`;

  for (const req of [make, image])
    yield* sql`INSERT INTO crawl_budget.inventory_route VALUES('pullapart','3',${host(req)},'yard:fixture')`;
  const unknownZip = yield* Effect.flip(reserve(address(pullapartRequest.geo("12346")), day, time));
  assert.equal(unknownZip._tag, "PullapartDocumentError");
  assert.match(unknownZip.message, /configured/);

  for (const req of [locations, geo]) {
    assert.equal(yield* reserve(req, day, time), 1000);
    assert.equal(
      yield* complete(
        {
          id: req.id,
          outcome: { kind: "response", status: 200, challenge: false, retryAfter: null },
        },
        time,
      ),
      true,
    );
  }

  assert.equal(yield* reserve(make, day, time), 1000);
  const charged = yield* Effect.flip(reserve(make, day, time));
  assert.equal(charged._tag, "PullapartDocumentError");
  assert.match(charged.message, /permanent charge/);
  assert.deepEqual(yield* admit("vercel", image, time), { decision: "defer" });
  assert.equal(
    yield* complete(
      {
        id: make.id,
        outcome: { kind: "response", status: 429, challenge: false, retryAfter: "17" },
      },
      time,
    ),
    true,
  );
  const delayed = yield* Effect.flip(reserve(image, day, time));
  assert.equal(delayed._tag, "PullapartBudgetDeferred");
  assert.equal(delayed.retryAt, start + 17000);
  assert.equal(delayed.pacingMs, 150);
  yield* clock.adjust(16999);
  assert.equal((yield* admit("vercel", image, time)).decision, "defer");
  yield* clock.adjust(1);
  assert.equal((yield* admit("vercel", image, time)).decision, "send");
  assert.equal(
    yield* finish(
      "vercel",
      {
        id: image.id,
        outcome: { kind: "response", status: 200, challenge: false, retryAfter: null },
      },
      time,
    ),
    true,
  );
  yield* clock.adjust(150);
  assert.equal(yield* reserve(search, day, time), 1000);
  assert.equal(
    yield* complete(
      {
        id: search.id,
        outcome: { kind: "response", status: 200, challenge: true, retryAfter: "malformed" },
      },
      time,
    ),
    true,
  );
  const hold = yield* Effect.flip(reserve(address(pullapartRequest.search(3, 3)), day, time));
  assert.equal(hold._tag, "PullapartDocumentError");
  assert.match(hold.message, /crawl day/);

  const counts =
    yield* sql`SELECT used,candidate_used FROM crawl_budget.scope WHERE id='yard:fixture'`;

  assert.deepEqual(counts, [{ used: 3, candidate_used: 2 }]);
  // Even with the current cooldown cleared by an operator, candidates cannot consume the Vercel reserve.
  yield* sql`UPDATE crawl_budget.scope SET next_send_at='-infinity',daily_limit=3 WHERE id='yard:fixture'`;
  const limit = yield* Effect.flip(reserve(address(pullapartRequest.search(3, 4)), day, time));
  assert.equal(limit._tag, "PullapartDocumentError");
  assert.match(limit.message, /allowance/);
  console.log(
    JSON.stringify({
      sharedYardRequests: 3,
      candidateYardRequests: 2,
      globalDiscoveries: 2,
      blockedRetryAfterMs: 17_000,
    }),
  );
});

await Effect.runPromise(
  Effect.gen(function* () {
    const socket = yield* Config.String("TEST_PG_SOCKET").pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/u)),
        ),
      ),
    );

    yield* verify.pipe(
      Effect.scoped,
      Effect.provide(
        PgClient.layer({
          path: socket + "/.s.PGSQL.5432",
          database: "postgres",
          username: userInfo().username,
          maxConnections: 1,
          prepare: false,
        }),
      ),
    );
  }),
);
