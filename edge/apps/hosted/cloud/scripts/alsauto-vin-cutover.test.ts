import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PgliteClient } from "@effect/sql-pglite";
import { ALSAUTO_CATALOG_URL, alsautoListingUrl } from "@junkyard-index/crawlers/sources/alsauto";
import { addPackedSearchCards } from "@junkyard-index/search/packed-card";
import { expect, test } from "bun:test";
import { Clock, ConfigProvider, Duration, Effect, Layer, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createSourceProgressStore, runDuePass } from "../src/ingestion-worker.ts";
import { IngestionDay } from "../src/ingestion/contracts.ts";
import { loadEnginePriorRunSnapshot } from "../src/ingestion/engine-prior-run.ts";
import type { HandoffBucket } from "../src/ingestion/handoff-store.ts";
import { useIngestionTestClock } from "../src/ingestion/ingestion-clock-test-fixtures.ts";
import { publishSourceCensus } from "../src/publication/source.ts";
import { projectSearchRows } from "../src/search/publish.ts";
import { runAlsautoCutover } from "./alsauto-vin-cutover.ts";
import { createAcceptedCensusBaseline } from "../src/migrations/accepted-census-baseline.ts";
import { createCrawlerPublication } from "../src/migrations/crawler-publication.ts";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { verifyFromYardPoints } from "../src/migrations/verify-from-yard-points.ts";
import { createDefaultCountReceipt } from "../src/migrations/default-count-receipt.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../src/migrations/directory-sitemap.ts";
import { createIngestionSourceDay } from "../src/migrations/ingestion-source-day.ts";
import { addIngestionSourceDayFailedAttempts } from "../src/migrations/ingestion-source-day-failed-attempts.ts";
import { createInventory } from "../src/migrations/inventory.ts";
import { createReconciliations } from "../src/migrations/inventory-reconciliation.ts";
import { createNativeYardDirectory } from "../src/migrations/native-yard-directory.ts";
import { addPublicationClock } from "../src/migrations/publication-clock.ts";
import { createSearch } from "../src/migrations/search.ts";
import { addVehicleSpecFilters } from "../src/migrations/search-vehicle-specs.ts";
import { addYardLastSeenAt } from "../src/migrations/yard-last-seen-at.ts";
import { createSearchVisibility } from "../src/migrations/search-visibility.ts";
import { createSourceCensus } from "../src/migrations/source-census.ts";
import { createSourcePause } from "../src/migrations/source-pause.ts";
import { createVehicleObservation } from "../src/migrations/vehicle-observation.ts";
import { createYardPageContexts } from "../src/migrations/yard-page-context.ts";
import { seedSourceCensusBaseline } from "../src/publication/baseline.ts";

const setupSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations(migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations SELECT generate_series(1, 40)`;
  yield* createInventory;
  yield* createSearch;
  yield* addVehicleSpecFilters;
  yield* addYardLastSeenAt;
  yield* addPackedSearchCards;
  yield* createDefaultCountReceipt;
  yield* createYardPoints;
  yield* verifyFromYardPoints;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createReconciliations;
  yield* createCrawlerPublication;
  yield* createVehicleObservation;
  yield* createSourceCensus;
  yield* createAcceptedCensusBaseline;
  yield* createSearchVisibility;
  yield* createSourcePause;
  yield* createIngestionSourceDay;
  yield* addIngestionSourceDayFailedAttempts;
  yield* addPublicationClock;
  yield* sql`INSERT INTO inventory.publication_bootstrap(singleton, sha256, index_version, baselines, departures, patterns)
    VALUES(true, repeat('0', 64), 1, 0, 0, 0)`;
  yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
    VALUES(true, 1000, '[]'::jsonb, '[]'::jsonb, 'native')`;
});

const now = new Date(useIngestionTestClock());
const DAY = Schema.decodeUnknownSync(IngestionDay)(now.toISOString().slice(0, 10));

const acquired = now.toLocaleDateString("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "short",
  day: "numeric",
});

const prior = now.getTime() - 86_400_000;

const seed = Effect.fnUntraced(function* (count: number) {
  yield* setupSchema;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.yard (source,code,name,city,state,lat,lng,updated_at,last_seen_at)
    VALUES ('alsauto','franklin','Al''s Auto Salvage','Franklin','WI',42.85,-88.07,${prior},${prior}),
    ('joliet','joliet','Joliet','Joliet','IL',41.52,-88.05,${prior},${prior})`;
  yield* sql`INSERT INTO inventory.yard_arrival_baseline (source,location_code,established_at)
    SELECT source,code,updated_at FROM inventory.yard`;
  yield* sql`INSERT INTO inventory.vehicle (vin,source,location_code,location_name,location_city,state,state_abbr,
    year,make,model,stock_number,lat,lng,first_seen_at,last_seen_at,kept_last_seen_at,missing_run_count,color,drive_type)
    SELECT '1FADP3F20GL'||lpad(i::text,6,'0'),source,code,name,city,state,state,
    2016,'Ford','Focus',(73195266+i)::text,lat,lng,${prior - 5000},${prior - 2000},
    CASE WHEN i=1 THEN ${prior - 1000}::bigint END,0,'Blue','FWD'
    FROM inventory.yard CROSS JOIN generate_series(0,${count}::int) i
    WHERE (source='alsauto' AND i>0) OR (source='joliet' AND i=0)`;
  yield* projectSearchRows(sql`inventory.vehicle v`);
  yield* seedSourceCensusBaseline({
    source: "alsauto",
    runId: "franklin-baseline",
    publishedAt: prior,
    accepted: 693,
    sha256: "1".repeat(64),
    yards: [{ code: "franklin", accepted: 693 }],
  });
});

const snapshot = Effect.fnUntraced(function* (source: string) {
  const sql = yield* SqlClient.SqlClient;

  return yield* sql`SELECT
    (SELECT jsonb_agg(v ORDER BY vin) FROM inventory.vehicle v WHERE source=${source}) AS vehicles,
    (SELECT jsonb_agg(o ORDER BY vin) FROM inventory.vehicle_observation o
      JOIN inventory.vehicle v USING(vin) WHERE v.source=${source}) AS observations,
    (SELECT to_jsonb(b) FROM inventory.yard_arrival_baseline b WHERE source=${source}) AS baseline,
    (SELECT jsonb_agg(b) FROM inventory.source_census_baseline b WHERE source=${source}) AS census,
    (SELECT jsonb_agg(s ORDER BY vin) FROM search.vehicle s WHERE source=${source}) AS search`;
});

function rehearsal<R, E>(
  count: number,
  body: (path: string) => Effect.Effect<R, E, SqlClient.SqlClient>,
) {
  const dir = mkdtempSync(join(tmpdir(), "alsauto-"));

  return Effect.runPromise(
    Effect.gen(function* () {
      yield* seed(count);
      const other = yield* snapshot("joliet");
      yield* body(join(dir, "backup.json"));
      expect(yield* snapshot("joliet")).toEqual(other);
    }).pipe(
      Effect.provide(PgliteClient.layer({})),
      Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true }))),
    ),
  );
}

for (const count of [775, 777]) {
  test(
    `refuses ${count} active VINs before writing a backup`,
    () =>
      rehearsal(count, (path) =>
        Effect.gen(function* () {
          const before = yield* snapshot("alsauto");
          const result = yield* Effect.result(runAlsautoCutover(["--retire", path]));

          if (Result.isSuccess(result)) throw new Error("Unexpected retirement.");
          expect(result.failure._tag).toBe("CutoverRefused");
          expect(yield* Effect.promise(() => Bun.file(path).exists())).toBe(false);
          expect(yield* snapshot("alsauto")).toEqual(before);
        }),
      ),
    20_000,
  );
}

test(
  "protects the backup, retires every VIN, rejects corrupt files and restores all columns",
  () =>
    rehearsal(776, (path) =>
      Effect.gen(function* () {
        const before = yield* snapshot("alsauto");
        writeFileSync(path, "previous");
        expect((yield* Effect.result(runAlsautoCutover(["--retire", path])))._tag).toBe("Failure");
        expect(readFileSync(path, "utf8")).toBe("previous");
        expect(yield* snapshot("alsauto")).toEqual(before);
        yield* runAlsautoCutover(["--retire", path, "--force"]);
        const backup = readFileSync(path, "utf8");
        const saved: unknown = JSON.parse(backup);
        expect(saved).toMatchObject({
          snapshot: {
            vehicles: before[0]?.vehicles,
            observations: [],
            baseline: before[0]?.baseline,
          },
        });
        const after = yield* snapshot("alsauto");
        expect(after[0]?.baseline).toBeNull();
        expect((yield* loadEnginePriorRunSnapshot("alsauto")).priorCountsByYard.size).toBe(0);
        writeFileSync(path, backup.replace("Blue", "Pink"));
        expect((yield* Effect.result(runAlsautoCutover(["--undo", path])))._tag).toBe("Failure");
        expect(yield* snapshot("alsauto")).toEqual(after);
        writeFileSync(path, backup);

        // One changed row must roll back the update of the other 775.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE inventory.vehicle SET color='Red' WHERE source='alsauto' AND stock_number='73195267'`;
        expect((yield* Effect.result(runAlsautoCutover(["--undo", path])))._tag).toBe("Failure");
        expect((yield* loadEnginePriorRunSnapshot("alsauto")).priorCountsByYard.size).toBe(0);
        yield* sql`UPDATE inventory.vehicle SET color='Blue' WHERE source='alsauto' AND stock_number='73195267'`;
        expect(yield* snapshot("alsauto")).toEqual(after);
        yield* runAlsautoCutover(["--undo", path]);
        expect(yield* snapshot("alsauto")).toEqual(before);
      }),
    ),
  20_000,
);

test(
  "restores all three observations after retirement and refuses to overwrite a later observation",
  () =>
    rehearsal(776, (path) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO inventory.vehicle_observation(vin,observed_at)
          SELECT vin,last_seen_at + row_number() OVER (ORDER BY vin)
          FROM inventory.vehicle WHERE source='alsauto' ORDER BY vin LIMIT 3`;
        const before = yield* snapshot("alsauto");
        expect(before[0]?.observations).toHaveLength(3);

        yield* runAlsautoCutover(["--retire", path]);
        const saved: unknown = JSON.parse(readFileSync(path, "utf8"));
        expect(saved).toMatchObject({ snapshot: { observations: before[0]?.observations } });
        expect((yield* snapshot("alsauto"))[0]?.observations).toBeNull();

        yield* sql`INSERT INTO inventory.vehicle_observation(vin,observed_at)
          VALUES ('1FADP3F20GL000001',${prior - 1500})`;
        const changed = yield* snapshot("alsauto");
        expect((yield* Effect.result(runAlsautoCutover(["--undo", path])))._tag).toBe("Failure");
        expect(yield* snapshot("alsauto")).toEqual(changed);
        yield* sql`DELETE FROM inventory.vehicle_observation WHERE vin='1FADP3F20GL000001'`;

        yield* runAlsautoCutover(["--undo", path]);
        expect(yield* snapshot("alsauto")).toEqual(before);
      }),
    ),
  20_000,
);

function catalog(page: number) {
  const start = (page - 1) * 18;

  const cards = Array.from(
    { length: Math.min(854 - start, 18) },
    (_, i) => `<article class="inventory-card">
    <a class="inventory-photo" href="${ALSAUTO_CATALOG_URL}/vehicle/${2000000794 + start + i}"></a>
    <span class="inventory-card-date">${acquired}</span>
    <h3>2016 FORD FOCUS</h3>
    <div class="inventory-card-meta">Lot #${73195267 + start + i}</div></article>`,
  );

  return `<html><link rel="canonical" href="${ALSAUTO_CATALOG_URL}">
    <p>Al's Auto Salvage</p><a href="tel:+14144251890">Call</a><address>10942 S 124th Street<br>Franklin, WI 53132</address>
    <p>854 records listed · Newest records first</p>
    <div class="inventory-card-grid">${cards.join("")}</div>
    <nav class="inventory-pagination"><span>Page ${page} of 48</span>
    ${page < 48 ? `<a href="${alsautoListingUrl(page + 1)}">Next</a>` : ""}</nav></html>`;
}

const publish = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const objects = new Map<string, Uint8Array>();

  const bucket: HandoffBucket = {
    put: (key, value) =>
      Effect.sync(
        () =>
          void objects.set(
            key,
            Schema.is(Schema.String)(value) ? new TextEncoder().encode(value) : value,
          ),
      ),
    get: (key) =>
      Effect.sync(() => {
        const bytes = objects.get(key);

        return bytes === undefined
          ? null
          : {
              text: () => Effect.succeed(new TextDecoder().decode(bytes)),
              arrayBuffer: () => Effect.succeed(new Uint8Array(bytes).buffer),
            };
      }),
    delete: (keys) =>
      Effect.sync(() => {
        for (const key of Schema.is(Schema.String)(keys) ? [keys] : keys) objects.delete(key);
      }),
    list: (options) =>
      Effect.succeed({
        objects: [...objects.keys()].flatMap((key) =>
          key.startsWith(options?.prefix ?? "") ? [{ key }] : [],
        ),
        truncated: false,
      }),
  };

  const missing = () => Effect.succeed<{ readonly status: "missing" }>({ status: "missing" });
  const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);

  const parse = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ transport: Schema.Literal("proxy"), url: Schema.String }),
    ),
  );

  let page = 0;

  const result = yield* runDuePass(
    { day: DAY, requestedSources: ["alsauto"], republish: false },
    dbLayer,
    () => Effect.die("Unexpected legacy HTTP request"),
    () => Effect.die("Unexpected legacy container request"),
    () => Effect.void,
    () => Effect.void,
    () => Effect.void,
    () => Effect.succeed(true),
    missing,
    (source) => createSourceProgressStore(bucket, source),
    { load: missing, save: () => Effect.void },
    { load: missing, merge: () => Effect.void, reserve: () => Effect.void },
    { load: () => Effect.succeed([]), merge: () => Effect.void },
    { load: missing, merge: () => Effect.void },
    { load: () => Effect.succeed({}), save: () => Effect.void },
    () => Effect.succeed({}),
    () => Effect.void,
    () => Effect.succeed(false),
    {
      saveCensus: publishSourceCensus,
      engineBucket: bucket,
      callContainerEngineFetch: (_slot, body) => {
        const req = parse(body);
        page += 1;
        expect(req.url).toBe(alsautoListingUrl(page));
        const html = catalog(page);

        return Effect.succeed({
          status: 200,
          text: JSON.stringify({
            ok: true,
            status: 200,
            finalUrl: req.url,
            headers: { "content-type": "text/html; charset=utf-8" },
            setCookies: [],
            body: html,
            bodyEncoding: "utf8",
            bytes: Buffer.byteLength(html),
          }),
        });
      },
    },
  );

  expect(result.outcomes).toMatchObject([
    { source: "alsauto", status: "published", accepted: 854 },
  ]);
  expect(page).toBe(48);
}).pipe(
  // Skip the one-second network spacing for local fixtures. Keep real deadlines.
  Effect.updateService(Clock.Clock, (clock) => ({
    ...clock,
    currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (delay) => (Duration.toMillis(delay) <= 1000 ? Effect.void : clock.sleep(delay)),
  })),
  Effect.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        INGESTION_CONTAINER_SECRET: "test-secret",
        INGESTION_ENABLED_SOURCES: "alsauto",
      }),
    ),
  ),
);

test(
  "the real scheduled proxy pass publishes 854 unique backfills and leaves all prior VINs retired",
  () =>
    rehearsal(776, (path) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        expect(
          (yield* loadEnginePriorRunSnapshot("alsauto")).priorCountsByYard.get("franklin"),
        ).toBe(776);
        yield* runAlsautoCutover(["--retire", path]);
        expect((yield* loadEnginePriorRunSnapshot("alsauto")).priorCountsByYard.size).toBe(0);
        yield* publish;

        const [result] = yield* sql`SELECT
    count(*)::int AS total,
    count(*) FILTER(WHERE missing_since_at IS NOT NULL AND vin ~ '^[A-Z0-9]{17}$')::int AS retired,
    count(DISTINCT stock_number) FILTER(WHERE missing_since_at IS NULL)::int AS lots,
    count(*) FILTER(WHERE missing_since_at IS NULL AND first_sighting='yard_backfill'
      AND vin='~nv1:alsauto:franklin:'||stock_number||':g1')::int AS backfills
    FROM inventory.vehicle WHERE source='alsauto'`;

        expect(result).toEqual({ total: 1630, retired: 776, lots: 854, backfills: 854 });

        const [search] = yield* sql`SELECT count(*)::int AS active,
    count(*) FILTER(WHERE alert_eligible)::int AS alerts,
    count(*) FILTER(WHERE search_vin='' AND cardinality(vin_tokens)=0 AND card->>'vin'=''
      AND card->>'stockNumber' ~ '^[0-9]{8}$')::int AS stock_only
    FROM search.vehicle WHERE source='alsauto' AND card->>'isMissing'='false'`;

        expect(search).toEqual({ active: 854, alerts: 0, stock_only: 854 });
        expect((yield* Effect.result(runAlsautoCutover(["--undo", path])))._tag).toBe("Failure");
        expect(
          (yield* loadEnginePriorRunSnapshot("alsauto")).priorCountsByYard.get("franklin"),
        ).toBe(854);
      }),
    ),
  30_000,
);
