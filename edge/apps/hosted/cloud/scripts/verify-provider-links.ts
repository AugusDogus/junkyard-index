import assert from "node:assert/strict";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PgClient, PgMigrator } from "@effect/sql-pg";
import puppeteer from "@cloudflare/puppeteer";
import { Effect, ManagedRuntime, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { HttpServerResponse } from "effect/http";
import { activeSources } from "@junkyard-index/inventory/source-visibility";
import { createInventory } from "../src/migrations/inventory.ts";
import { createCrawlBudget } from "../src/migrations/crawl-budget.ts";
import { createGroupedCrawlBudget } from "../src/migrations/grouped-crawl-budget.ts";
import { createSearchVisibility } from "../src/migrations/search-visibility.ts";
import { createCrawlerPublication } from "../src/migrations/crawler-publication.ts";
import { addPublicationClock } from "../src/migrations/publication-clock.ts";
import { createProviderLinkCheck } from "../src/migrations/provider-link-check.ts";
import { admit } from "../src/crawl-budget/authority.ts";
import { readPage } from "../src/provider-links/read.ts";
import { browserRender } from "../src/provider-links/browser.ts";
import { runOwner, browserChecks, plainChecks } from "../src/provider-links/monitor.ts";
import { sampleLinks } from "../src/provider-links/sample.ts";
import {
  importLegacyReport,
  recordResults,
  cachedProviderLinkStatus,
} from "../src/provider-links/store.ts";
import { RecordedSource } from "../src/provider-links/status.ts";
import type { LinkSample } from "../src/provider-links/check.ts";

const socket = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^\/tmp\/jyi-postgres\.[a-zA-Z0-9]+$/)),
)(process.env.TEST_PG_SOCKET);

const ws = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isPattern(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]+$/)),
)(process.env.TEST_PROVIDER_BROWSER);

const db = ManagedRuntime.make(
  PgClient.layer({ path: socket + "/.s.PGSQL.5432", database: "postgres", prepare: false }),
);

const at = Date.now();
const origin = "https://yard.invalid";
const vin = "1HGCM82633A004352";
const sends: string[] = [];

const fixture = async (url: URL, init: RequestInit) => {
  assert.equal(init.redirect, "manual");
  assert.equal(url.origin, origin);
  sends.push(url.pathname);

  switch (url.pathname) {
    case "/shell":
      return new Response(
        '<html><head></head><body><main></main><script src="/app.js"></script></body></html>',
        { headers: { "content-type": "text/html" } },
      );
    case "/app.js":
      return new Response(
        'document.querySelector("main").textContent=' + JSON.stringify("A12345"),
        { headers: { "content-type": "application/javascript" } },
      );
    case "/limited":
      return new Response("Please slow down", { status: 429, headers: { "retry-after": "120" } });
    case "/challenge":
      return new Response("<title>Just a moment</title>", { status: 200 });
    case "/other":
      return new Response("<h1>Gone</h1>", { status: 410 });
    default:
      throw new Error("Unexpected fixture read " + url.pathname);
  }
};

const report = async () => {
  const response = HttpServerResponse.toWeb(await db.runPromise(cachedProviderLinkStatus())),
    headers = response.headers;

  assert.equal(headers.get("cache-control"), "no-store");
  const body = await response.json();

  return {
    body,
    status: response.status,
    sources: Schema.decodeUnknownSync(Schema.Struct({ sources: Schema.Array(RecordedSource) }))(
      body,
    ).sources,
  };
};

try {
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createCrawlBudget;
      yield* createGroupedCrawlBudget;
      yield* createSearchVisibility;
      yield* createCrawlerPublication;
      yield* addPublicationClock;
      // Exercise the real journal transaction. A stacked checkout must not skip 35 and 36.
      yield* PgMigrator.run({ loader: PgMigrator.fromRecord({}) }).pipe(
        Effect.provide(NodeServices.layer),
      );
      yield* sql`INSERT INTO effect_sql_migrations(migration_id,name) SELECT n,'fixture' FROM generate_series(1,34) n`;

      const migrate = PgMigrator.run({
        loader: PgMigrator.fromRecord({ "37_provider_link_check": createProviderLinkCheck }),
      }).pipe(Effect.provide(NodeServices.layer));

      assert.equal(yield* migrate.pipe(Effect.isFailure), true);
      assert.deepEqual(
        yield* sql`SELECT migration_id FROM effect_sql_migrations WHERE migration_id=37`,
        [],
      );
      yield* sql`INSERT INTO effect_sql_migrations(migration_id,name) VALUES (35,'fixture'),(36,'fixture')`;
      assert.deepEqual(yield* migrate, [[37, "provider_link_check"]]);
      yield* sql`INSERT INTO inventory.search_visibility VALUES(true,${at},'["urgiis"]',${JSON.stringify(activeSources.map((source) => ({ source, publishedAt: at })))}::jsonb)`;

      for (const [source, code, id, path] of [
        ["pyp", "001", vin, "/other"],
        ["pyp", "002", "2TEST000000000002", "/other"],
        ["pyp", "003", "3TEST000000000003", "/other"],
        ["pyp", "004", "4TEST000000000004", "/limited"],
        ["row52", "005", "5TEST000000000005", "/challenge"],
        ["row52", "006", "6TEST000000000006", "/limited"],
      ]) {
        yield* sql`INSERT INTO inventory.yard(source,code,name,city,state,updated_at) VALUES(${source},${code},'Test yard','Test city','TX',0)`;
        yield* sql`INSERT INTO inventory.vehicle(source,vin,year,make,model,location_code,location_name,state,state_abbr,lat,lng,first_seen_at,last_seen_at,details_url)
        VALUES(${source},${id},2003,'Honda','Accord',${code},'Test yard','Texas','TX',0,0,0,0,${origin + path})`;
        yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms) VALUES(${"yard:" + code},100,0,1,1000)`;
        yield* sql`INSERT INTO crawl_budget.scope(id,daily_limit,vercel_reserve,pacing_ms,block_ms) VALUES(${"host:" + code + ".invalid"},100,0,1,1000)`;
        yield* sql`INSERT INTO crawl_budget.inventory_route VALUES(${source},${code},${"host:" + code + ".invalid"},${"yard:" + code})`;
        yield* sql`UPDATE inventory.vehicle SET details_url=${"https://" + code + ".invalid" + path} WHERE vin=${id}`;
      }
    }),
  );
  assert.equal((await report()).status, 503);
  const picks = await db.runPromise(sampleLinks(at));
  const pyp = picks.find((x) => x.source === "pyp");
  assert.ok(pyp?.kind === "checked");
  assert.equal(pyp.samples.length, 3);

  const controlledRead = (samples: readonly LinkSample[], key: string, href: string) =>
    db.runPromise(
      readPage(at, samples, key, href, (url, init) => fixture(new URL(url.pathname, origin), init)),
    );

  // Three live yards selected today, every active source reported once.
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE inventory.vehicle SET details_url='https://'||location_code||'.invalid/shell',stock_number='A12345'
      WHERE source='pyp' AND location_code=${pyp.samples[0]?.locationCode}`;
    }),
  );
  await runOwner({
    sample: () => db.runPromise(sampleLinks(at)),
    plain: (plan) => plainChecks(plan, controlledRead),
    browser: (group) =>
      browserChecks(
        group,
        controlledRead,
        browserRender(() => puppeteer.connect({ browserWSEndpoint: ws })),
      ),
    record: (results) => db.runPromise(recordResults(results, at)),
  });
  const actual = await report();
  assert.equal(actual.sources.length, activeSources.length);
  const details = actual.sources.find((s) => s.source === "pyp")?.detail;
  assert.ok(details?.kind === "checked" && details.samples.length === 3);
  assert.ok(
    details.samples.some(
      (s) => s.verdict.outcome === "pass" && s.verdict.evidence.via === "browser",
    ),
    JSON.stringify({ details, sends }),
  );
  assert.deepEqual(actual.sources.find((s) => s.source === "urgiis")?.detail, {
    kind: "skipped",
    reason: "hidden",
  });
  const row = actual.sources.find((s) => s.source === "row52")?.detail;
  assert.ok(row?.kind === "checked");
  assert.deepEqual(
    row.samples
      .map((s) => (s.verdict.outcome === "inconclusive" ? s.verdict.reason : s.verdict.outcome))
      .sort(),
    ["challenge", "rate_limited"],
  );
  assert.equal(sends.filter((p) => p === "/challenge").length, 1);
  assert.equal(sends.filter((p) => p === "/app.js").length, 1);
  await db.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const [usage] =
        yield* sql`SELECT count(*)::int AS count,sum((finished_at IS NOT NULL)::int)::int AS closed FROM crawl_budget.attempt`;

      assert.deepEqual(usage, { count: sends.length, closed: sends.length });

      const [yards] =
        yield* sql`SELECT sum(used)::int AS used FROM crawl_budget.scope WHERE id LIKE 'yard:%'`;

      assert.equal(yards?.used, sends.length);
      assert.equal(
        (yield* admit("vercel", {
          id: crypto.randomUUID(),
          source: "row52",
          destination: {
            kind: "inventory",
            localYard: "006",
            url: new URL("https://006.invalid/vehicles"),
          },
        })).decision,
        "defer",
      );
    }),
  );
  await db.runPromise(recordResults(actual.sources, at));
  assert.deepEqual((await report()).sources, actual.sources);
  const next = at + 1000;
  await db.runPromise(recordResults(actual.sources, next));
  await db.runPromise(recordResults(actual.sources, at));
  assert.ok(
    (await report()).sources.every(
      (s) => s.streak === 2 && s.since.getTime() === at && s.checkedAt.getTime() === next,
    ),
  );
  const ordinary = actual.sources.map((s) => ({ ...s, checkedAt: new Date(at + 2000), streak: 7 }));

  for (let i = 0; i < 2; i++)
    await db.runPromise(
      importLegacyReport(Response.json({ sources: ordinary }, { status: 503 }), at),
    );
  assert.deepEqual((await report()).sources, ordinary);
  await assert.rejects(
    db.runPromise(importLegacyReport(Response.json({ sources: actual.sources }), at + 1000)),
  );
  assert.deepEqual((await report()).sources, ordinary);
  await db.runPromise(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`UPDATE inventory.provider_link_check SET detail='{}' WHERE source='pyp'`,
    ),
  );
  const damaged = (await report()).sources.find((s) => s.source === "pyp");
  assert.equal(damaged?.detail.kind, "unreadable");
  assert.equal(damaged?.streak, 7);
  console.log(
    `Verified ${activeSources.length} sources, three live picks, ${sends.length} shared yard charges, browser DOM, cooldown and idempotent overlap.`,
  );
} finally {
  await db.dispose();
}
