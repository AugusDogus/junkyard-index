import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ALSHNED_CONTACT, ALSHNED_CATALOG } from "@junkyard-index/crawlers/alshned";
import { ReceiptUnavailable } from "@junkyard-index/crawlers/bristol-census";
import { InvalidStoredObservation } from "../src/bristol/journal.ts";
import { BristolManifest } from "@junkyard-index/crawlers/bristol-archive";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { ordinaryDocument } from "../src/bristol/ordinary-document.ts";
import { registerBristolDemand } from "../src/bristol/pairing.ts";
import { pairedWorkerDocument, sealBristolPair } from "../src/bristol/paired-document.ts";
import type { Received } from "../src/bristol/transport.ts";
import {
  admit,
  admitBristolFallback,
  admitBristolPair,
  finish,
} from "../src/crawl-budget/authority.ts";

async function fixture(archive: string | undefined) {
  if (!archive)
    return [
      { url: ALSHNED_CONTACT, body: "<html>contact</html>" },
      { url: ALSHNED_CATALOG, body: "<html>opening</html>" },
      { url: ALSHNED_CATALOG, body: "<html>closing</html>" },
    ];

  const rows = Schema.decodeUnknownSync(BristolManifest)(
    await Bun.file(join(archive, "manifest.json")).json(),
  );

  return Promise.all(
    rows.map(async (row) => {
      const bytes = await Bun.file(join(archive, "bodies", row.name + ".html")).bytes();
      assert.equal(bytes.length, row.bytes);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), row.sha256);

      return {
        url: row.url,
        body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
      };
    }),
  );
}

export const verifyBristolPairing = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;
  const wall = () => clock.currentTimeMillisUnsafe();
  const day = "2027-02-01";
  const startedAt = Date.parse(day + "T04:00:00Z");
  yield* clock.setTime(startedAt);
  const rows = yield* Effect.promise(() => fixture(process.env.BRISTOL_TEST_ARCHIVE));
  const runId = crypto.randomUUID();
  const bodies = new Map<string, Received>();
  yield* sql`UPDATE crawl_budget.scope SET daily_limit=${rows.length},vercel_reserve=${rows.length} WHERE id IN ('host:alshnedauto.com','yard:bristol')`;
  yield* sql`INSERT INTO crawl_budget.bristol_day(day,mode) VALUES(${day}::date,'paired')`;

  const request = (url: string) => ({
    id: crypto.randomUUID(),
    source: "alshned",
    destination: { kind: "inventory" as const, localYard: "bristol", url: new URL(url) },
  });

  assert.equal((yield* admit("vercel", request(ALSHNED_CONTACT), time)).decision, "defer");
  assert.equal(
    (yield* admitBristolFallback(request(ALSHNED_CONTACT), day, runId, time)).decision,
    "defer",
  );
  assert.ok(yield* Effect.isFailure(sealBristolPair(day, startedAt, rows.length)));
  let sent = 0;

  for (const [ordinal, row] of rows.entries()) {
    const demand = { day, runId, ordinal, url: row.url };

    const read = ordinaryDocument(
      demand,
      (_key, _ordinal, _url, id) => Effect.succeed(bodies.get(id) ?? null),
      time,
    );

    assert.equal((yield* read).status, 202);

    const interrupted = new ReceiptUnavailable({
      ordinal,
      url: row.url,
      message: "Crash after durable R2 put",
    });

    const worker = pairedWorkerDocument(
      day,
      startedAt,
      ordinal,
      row.url,
      {
        wall,
        mono: wall,
        journal: (id) => ({
          prior: () => Effect.succeed(bodies.get(id) ?? null),
          save: (_, received) =>
            Effect.sync(() => {
              assert.ok(!bodies.has(id));
              bodies.set(id, received);
            }).pipe(Effect.andThen(ordinal === 0 ? Effect.fail(interrupted) : Effect.void)),
        }),
        send: async (url, init) => {
          assert.equal(url, row.url);
          assert.equal(init.method, "GET");
          assert.equal(init.redirect, "manual");
          sent++;

          return new Response(row.body, {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      },
      time,
    );

    if (ordinal === 0) {
      assert.ok(yield* Effect.isFailure(worker));
      assert.equal((yield* read).status, 202);
    }

    assert.equal(yield* worker, row.body);
    assert.equal(yield* worker, row.body);
    const response = HttpServerResponse.toWeb(yield* read);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-bristol-url"), row.url);
    assert.equal(response.headers.get("x-bristol-run"), runId);
    assert.equal(response.headers.get("x-bristol-ordinal"), String(ordinal));
    assert.equal(response.headers.get("x-bristol-day"), day);
    assert.equal(
      response.headers.get("x-bristol-sha256"),
      createHash("sha256").update(row.body).digest("hex"),
    );
    const bytes = yield* Effect.promise(() => response.arrayBuffer());
    assert.equal(response.headers.get("content-length"), String(bytes.byteLength));
    assert.deepEqual(Buffer.from(bytes), Buffer.from(row.body));
    yield* clock.adjust(2500);
  }

  assert.equal(sent, rows.length);
  assert.deepEqual(
    yield* sql`SELECT used,candidate_used FROM crawl_budget.scope WHERE id='yard:bristol'`,
    [{ used: rows.length, candidate_used: 0 }],
  );
  const first = { day, runId, ordinal: 0, url: ALSHNED_CONTACT };
  const attempt = yield* registerBristolDemand(day, 0, first.url, { side: "vercel", runId }, time);
  assert.ok(attempt.state === "paired");
  const receipt = bodies.get(attempt.id);
  assert.ok(receipt);
  const quarantined = sql`SELECT FROM crawl_budget.bristol_day WHERE day=${day}::date AND quarantine IS NOT NULL`;

  const revert = <A, E, R>(work: Effect.Effect<A, E, R>) =>
    sql.withTransaction(work.pipe(Effect.andThen(Effect.fail("undo scenario" as const)))).pipe(
      Effect.catchIf(
        (error) => error === "undo scenario",
        () => Effect.void,
      ),
    );

  assert.ok(
    yield* Effect.isFailure(
      ordinaryDocument(
        first,
        () =>
          Effect.fail(
            new ReceiptUnavailable({
              ordinal: 0,
              url: first.url,
              message: "Transient bucket error",
            }),
          ),
        time,
      ),
    ),
  );
  assert.equal((yield* quarantined).length, 0);

  for (const stored of [null, { ...receipt, html: "changed" }]) {
    yield* revert(
      Effect.gen(function* () {
        assert.equal(
          (yield* ordinaryDocument(first, () => Effect.succeed(stored), time)).status,
          409,
        );
        assert.equal((yield* quarantined).length, 1);
      }),
    );
    yield* revert(
      Effect.gen(function* () {
        const read = pairedWorkerDocument(
          day,
          startedAt,
          0,
          first.url,
          {
            wall,
            mono: wall,
            send: () => Promise.reject(new Error("A closed slot cannot dispatch again.")),
            journal: () => ({
              prior: () => Effect.succeed(stored),
              save: () => Effect.die("A closed slot cannot be replaced."),
            }),
          },
          time,
        );

        assert.ok(yield* Effect.isFailure(read));
        assert.equal((yield* quarantined).length, 1);
      }),
    );
  }

  yield* revert(
    Effect.gen(function* () {
      assert.equal(
        (yield* ordinaryDocument(
          first,
          () =>
            Effect.fail(
              new InvalidStoredObservation({ message: "Receipt metadata digest changed." }),
            ),
          time,
        )).status,
        409,
      );
      assert.equal((yield* quarantined).length, 1);
    }),
  );
  yield* revert(
    Effect.gen(function* () {
      const read =
        sql`UPDATE crawl_budget.bristol_day SET quarantine='Fenced during read' WHERE day=${day}::date`.pipe(
          Effect.orDie,
          Effect.as(receipt),
        );

      assert.equal((yield* ordinaryDocument(first, () => read, time)).status, 409);
    }),
  );
  yield* revert(
    Effect.gen(function* () {
      assert.deepEqual(
        yield* registerBristolDemand(
          day,
          1,
          ALSHNED_CATALOG + "?page=2",
          { side: "vercel", runId },
          time,
        ),
        { state: "fenced" },
      );
      assert.equal((yield* quarantined).length, 1);
    }),
  );
  const current = wall();
  assert.equal(
    (yield* ordinaryDocument(
      first,
      () => clock.setTime(startedAt + 7200000).pipe(Effect.as(receipt)),
      time,
    )).status,
    409,
  );
  yield* clock.setTime(current);
  yield* sealBristolPair(day, startedAt, rows.length);
  assert.ok(
    yield* Effect.isFailure(
      sql`UPDATE crawl_budget.bristol_day SET mode='vercel-only' WHERE day=${day}::date`,
    ),
  );
  assert.ok(
    yield* Effect.isFailure(
      sql`UPDATE crawl_budget.bristol_slot SET url=${ALSHNED_CATALOG} WHERE day=${day}::date AND ordinal=0`,
    ),
  );
  assert.ok(
    yield* Effect.isFailure(
      sql`UPDATE crawl_budget.bristol_slot SET bytes=1 WHERE day=${day}::date AND ordinal=0`,
    ),
  );
  yield* Effect.logInfo("Bristol two-demand physical budget and immutable read-through verified", {
    documents: sent,
    bytes: rows.reduce((n, r) => n + Buffer.byteLength(r.body), 0),
  });
});

export const verifyBristolFallback = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* TestClock.make();
  const time = clock.currentTimeMillis;

  const day = "2027-02-02",
    startedAt = Date.parse(day + "T04:00:00Z");

  const ordinary = crypto.randomUUID(),
    fallback = crypto.randomUUID(),
    url = ALSHNED_CONTACT;

  const request = (id: string = crypto.randomUUID()) => ({
    id,
    source: "alshned",
    destination: { kind: "inventory" as const, localYard: "bristol", url: new URL(url) },
  });

  yield* clock.setTime(startedAt);
  assert.equal((yield* admitBristolFallback(request(), day, fallback, time)).decision, "defer");
  yield* sql`INSERT INTO crawl_budget.bristol_day(day,mode) VALUES(${day}::date,'paired')`;
  assert.deepEqual(
    yield* registerBristolDemand(day, 0, url, { side: "vercel", runId: ordinary }, time),
    { state: "waiting" },
  );
  const slot = yield* registerBristolDemand(day, 0, url, { side: "cloudflare", startedAt }, time);
  assert.ok(slot.state === "paired");

  const charge = admitBristolPair(
    request(slot.id),
    { day, ordinal: 0, workerStart: startedAt },
    time,
  );

  const decisions = yield* Effect.all([charge, charge], { concurrency: 2 });
  assert.equal(decisions.filter((r) => r.decision === "send").length, 1);
  yield* sql`UPDATE crawl_budget.bristol_day SET quarantine='Unknown dispatch completion' WHERE day=${day}::date`;
  const fence = sql`UPDATE crawl_budget.bristol_day SET mode='vercel-only' WHERE day=${day}::date`;
  assert.ok(yield* Effect.isFailure(fence));
  assert.equal((yield* charge).decision, "defer");
  assert.ok(
    yield* finish(
      "cloudflare",
      {
        id: slot.id,
        outcome: { kind: "response", status: 429, retryAfter: "120", challenge: false },
      },
      time,
    ),
  );
  yield* fence;
  assert.equal((yield* admitBristolFallback(request(), day, fallback, time)).decision, "defer");
  yield* clock.adjust(120000);
  assert.equal((yield* admit("vercel", request(), time)).decision, "defer");
  assert.equal((yield* admitBristolFallback(request(), day, ordinary, time)).decision, "defer");
  const actual = request();
  assert.equal((yield* admitBristolFallback(actual, day, fallback, time)).decision, "send");
  assert.ok(yield* finish("vercel", { id: actual.id, outcome: { kind: "unanswered" } }, time));
  yield* clock.adjust(2500);
  assert.equal(
    (yield* admitBristolFallback(request(), day, crypto.randomUUID(), time)).decision,
    "defer",
  );
  assert.deepEqual(
    yield* registerBristolDemand(day, 0, url, { side: "vercel", runId: ordinary }, time),
    { state: "fenced" },
  );
  assert.ok(yield* Effect.isFailure(sealBristolPair(day, startedAt, 1)));
  yield* clock.adjust(86400000);
  assert.equal((yield* admitBristolFallback(request(), day, fallback, time)).decision, "defer");
});
