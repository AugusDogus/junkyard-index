import { PgliteClient } from "@effect/sql-pglite";
import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardContext } from "@junkyard-index/inventory/yard-context";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { afterAll, expect, test } from "bun:test";
import { Clock, Effect, ManagedRuntime, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { createCrawlerPublication } from "../migrations/crawler-publication.ts";
import {
  addLegacyInventoryPaths,
  createDirectorySitemaps,
} from "../migrations/directory-sitemap.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createNativeYardDirectory } from "../migrations/native-yard-directory.ts";
import { addPublicationClock } from "../migrations/publication-clock.ts";
import { createSearch } from "../migrations/search.ts";
import { createSearchVisibility } from "../migrations/search-visibility.ts";
import { createSourceCensus } from "../migrations/source-census.ts";
import { createYardPageContexts } from "../migrations/yard-page-context.ts";
import { createYardPathRedirect } from "../migrations/yard-path-redirect.ts";
import { readSnapshotHealth } from "../status/snapshots.ts";
import { readYardPage } from "../yard-response.ts";
import { edgeReader } from "./edge-reader.ts";
import { SnapshotUnavailable, YardSnapshotFormat } from "./format.ts";
import { memorySnapshotStore } from "./memory-store.ts";
import { createYardSnapshots, type SnapshotReader } from "./reader.ts";
import { syncYardSnapshots } from "./sync.ts";

const DAY = 86_400_000;
const t0 = 1_798_000_000_000;

const taxonomy = [
  { name: "Ford", slug: "ford", key: "FORD", models: [{ name: "F-150", slug: "f-150" }] },
  { name: "Honda", slug: "honda", key: "HONDA", models: [{ name: "Civic", slug: "civic" }] },
];

const createSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE effect_sql_migrations (migration_id integer PRIMARY KEY)`;
  yield* sql`INSERT INTO effect_sql_migrations(migration_id) SELECT generate_series(1, 37)`;
  yield* createInventory;
  yield* createDirectorySitemaps;
  yield* addLegacyInventoryPaths;
  yield* createCrawlerPublication;
  yield* addPublicationClock;
  yield* createSearchVisibility;
  yield* createSourceCensus;
  yield* createYardPageContexts;
  yield* createNativeYardDirectory;
  yield* createYardPathRedirect;
  yield* createSearch;
  yield* createYardPoints;
});

/** An empty, bootstrapped directory at `t0`. */
const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* TestClock.setTime(t0);
  yield* sql`TRUNCATE inventory.vehicle, inventory.yard, inventory.crawl_publication,
    inventory.vin_decode_cache, inventory.search_visibility, inventory.yard_page_publication,
    search.vehicle, search.yard_point CASCADE`;
  const sha = "a".repeat(64);
  yield* sql`INSERT INTO inventory.search_visibility VALUES (true, ${t0}, '[]', '[{"source":"pyp","publishedAt":null}]')`;
  yield* sql`INSERT INTO inventory.yard_page_publication
    VALUES (true, ${sha}, ${sha}, ${t0}, 1, ${JSON.stringify(taxonomy)}::jsonb)`;
  yield* sql`INSERT INTO inventory.native_yard_directory (singleton, inputs, committed_at, taxonomy, catalog)
    VALUES (true, '[]', ${t0}, ${JSON.stringify(taxonomy)}::jsonb,
      '{"hubs":[],"makes":[],"chains":[],"legacyPypPaths":{}}')`;
});

// One database for the file: starting one takes longer than every test here.
const database = ManagedRuntime.make(PgliteClient.layer());
const schema = database.runPromise(createSchema);

afterAll(() => database.dispose());

type Car = {
  readonly vin: string;
  readonly make?: string;
  readonly model?: string;
  readonly photo?: string;
};

/** What one committed publication of a yard leaves in the database. */
const publish = Effect.fnUntraced(function* (
  code: string,
  city: string,
  cars: readonly Car[],
  options: { readonly count?: number } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const at = yield* Clock.currentTimeMillis;

  const [context] = YardContext.contexts(
    [
      {
        source: "pyp",
        code,
        name: `Pick Your Part - ${city}`,
        city,
        state: "MD",
        lat: 39.2,
        lng: -76.7,
        count: options.count ?? cars.length,
        inventoryUrl: null,
        publishedAt: at,
        departedAt: null,
        metadata: null,
        check: { at, lastArrivalAt: at },
      },
    ],
    { capturedAt: at, publications: [{ source: "pyp", publishedAt: at }], ownerHidden: [] },
  );

  if (!context) throw new Error("Expected a yard context");
  const path = context.yard.path.href;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('pyp', ${code}, ${context.yard.name}, ${city}, 'MD', 39.2, -76.7, ${at})
        ON CONFLICT (source, code) DO UPDATE SET updated_at = excluded.updated_at`;
      yield* sql`INSERT INTO inventory.crawl_publication(source, yard, day, started_at, digest, accepted, observed, committed_at)
        VALUES ('pyp', ${code}, ${new Date(at).toISOString().slice(0, 10)}::date, ${at}, ${"b".repeat(64)}, 1, 1, ${at})
        ON CONFLICT (source, yard, day) DO UPDATE SET committed_at = excluded.committed_at`;
      yield* sql`DELETE FROM inventory.vehicle WHERE source = 'pyp' AND location_code = ${code}`;

      for (const { vin, make = "Ford", model = "F-150", photo = null } of cars)
        yield* sql`INSERT INTO inventory.vehicle(vin, source, location_code, location_name, state, state_abbr,
            year, make, model, image_url, lat, lng, first_seen_at, last_seen_at)
          VALUES (${vin}, 'pyp', ${code}, ${context.yard.name}, 'Maryland', 'MD', 2010, ${make}, ${model}, ${photo},
            39.2, -76.7, ${at}, ${at})`;
      yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
        VALUES ('pyp', ${code}, 'self_service', 39.2, -76.7, ${cars.length})
        ON CONFLICT (source, location_code, service, lat, lng) DO UPDATE SET vehicles = excluded.vehicles`;
      yield* sql`DELETE FROM inventory.native_yard_context WHERE source = 'pyp' AND code = ${code}`;
      yield* sql`INSERT INTO inventory.native_yard_context(path, source, code, context)
        VALUES (${path}, 'pyp', ${code}, ${JSON.stringify(context)}::jsonb)`;
      yield* sql`UPDATE inventory.native_yard_directory SET committed_at = ${at}`;
    }),
  );

  return path;
});

const Page = Schema.Struct({ title: Schema.String, html: Schema.String });

/** Reads as a fresh isolate would, unless given one that has read before. */
const read = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  path: string,
  snapshots = createYardSnapshots(),
) {
  const route = YardDetailRoute.parse(path);

  if (!route) throw new Error(`Expected a yard route for ${path}`);

  const response = HttpServerResponse.toWeb(
    yield* readYardPage(reader, path, route, "redirect-metadata", snapshots),
  );

  const text = yield* Effect.promise(() => response.text());

  return {
    status: response.status,
    location: response.headers.get("location"),
    page:
      response.status === 200
        ? yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Page))(text)
        : { title: "", html: "" },
  };
});

const run = async <E>(body: Effect.Effect<void, E, SqlClient.SqlClient>) => {
  await schema;
  await database.runPromise(reset.pipe(Effect.andThen(body), Effect.provide(TestClock.layer())));
};

const carsKeys = (keys: Iterable<string>) => [...keys].filter((key) => key.includes("/cars/"));

test(
  "a page is served from storage alone, and only changed yards are written again",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store, objects } = memorySnapshotStore();
        const elkridge = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000002" }]);

        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 2 });
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });

        const before = carsKeys(objects.keys());
        yield* TestClock.adjust("1 hour");
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000001" },
          { vin: "2HGFA16500H000003", make: "Honda", model: "Civic" },
        ]);
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 1 });
        expect(carsKeys(objects.keys()).filter((key) => !before.includes(key))).toHaveLength(1);

        // The page reads no inventory table.
        yield* sql`TRUNCATE inventory.vehicle, inventory.yard_page_publication CASCADE`;
        const shown = yield* read(store, elkridge);
        expect(shown.status).toBe(200);
        expect(shown.page.title).toContain("2 Vehicles");
        expect((yield* read(store, `${elkridge}/make/honda/model/civic`)).status).toBe(200);
        expect((yield* read(store, `${elkridge}/make/not-a-make`)).status).toBe(404);
        expect((yield* read(store, "/junkyards/maryland/never-existed")).status).toBe(404);
      }),
    ),
  30_000,
);

test(
  "a publish that lands during a read leaves that read whole, and the next one new",
  () =>
    run(
      Effect.gen(function* () {
        const context = yield* Effect.context<SqlClient.SqlClient>();
        const { store } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        let landed = false;

        // The publish and its sync finish after the page has its index and before it has the cars.
        const racing: SnapshotReader = {
          read: (key) =>
            Effect.gen(function* () {
              if (!landed && key !== YardSnapshotFormat.indexKey) {
                landed = true;
                yield* TestClock.adjust("1 hour");
                yield* publish("1", "Elkridge", [
                  { vin: "2HGFA16500H000003", make: "Honda", model: "Civic" },
                  { vin: "2HGFA16500H000004", make: "Honda", model: "Civic" },
                ]);
                yield* syncYardSnapshots(store);
              }

              return yield* store.read(key);
            }).pipe(Effect.provideContext(context)),
        };

        const during = yield* read(racing, path);
        expect(landed).toBe(true);
        expect(during.page.title).toContain("1 Vehicle");
        expect(during.page.html).toContain("Ford F-150");
        expect(during.page.html).not.toContain("Honda");

        const after = yield* read(store, path);
        expect(after.page.title).toContain("2 Vehicles");
        expect(after.page.html).not.toContain("Ford F-150");
      }),
    ),
  30_000,
);

test(
  "replaced objects outlive every reader by a day and are then removed",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        const [first] = carsKeys(objects.keys());

        if (!first) throw new Error("Expected a stored car list");

        yield* TestClock.adjust("12 hours");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }]);
        yield* syncYardSnapshots(store);

        yield* TestClock.adjust("23 hours");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000003" }]);
        yield* syncYardSnapshots(store);
        expect(objects.has(first)).toBe(true);

        yield* TestClock.adjust("2 hours");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000004" }]);
        yield* syncYardSnapshots(store);
        expect(objects.has(first)).toBe(false);
      }),
    ),
  30_000,
);

test(
  "a missing index or object fails the read instead of answering 404, and the next sync repairs it",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);

        // Before any sync. The API turns this into a 503, and Marketing serves its last good copy.
        expect(yield* read(store, path).pipe(Effect.flip)).toBeInstanceOf(SnapshotUnavailable);

        yield* syncYardSnapshots(store);
        expect((yield* read(store, path)).status).toBe(200);

        const [cars] = carsKeys(objects.keys());

        if (cars) objects.delete(cars);
        expect(yield* read(store, path).pipe(Effect.flip)).toBeInstanceOf(SnapshotUnavailable);

        objects.delete(YardSnapshotFormat.indexKey);
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 1 });
        expect((yield* read(store, path)).status).toBe(200);
      }),
    ),
  30_000,
);

test(
  "a yard is hidden when it goes unconfirmed, keeps its page for 60 days, and returns when read again",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const cars = [{ vin: "1FTFW1ET000000001" }];
        const path = yield* publish("1", "Elkridge", cars);
        yield* syncYardSnapshots(store);

        // Every other source stays current, so this is one silent yard and not an outage.
        const keepOthersFresh = Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis;

          yield* sql`UPDATE inventory.search_visibility SET captured_at = ${at}, publications = ${JSON.stringify(
            activeIngestionSources
              .filter((source) => source !== "pyp")
              .map((source) => ({ source, publishedAt: at })),
          )}::jsonb`;
        });

        yield* TestClock.adjust(13 * DAY);
        yield* keepOthersFresh;
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        const stale = yield* read(store, path);
        expect(stale.page.title).toContain("1 Vehicle");
        expect(stale.page.html).toContain("Last checked");

        yield* TestClock.adjust(2 * DAY);
        yield* keepOthersFresh;
        // Only the clock moved, so no car list is written again.
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
        const hidden = yield* read(store, path);
        expect(hidden.status).toBe(200);
        expect(hidden.page.html).not.toContain("Ford F-150");
        expect(hidden.page.title).not.toContain("1 Vehicle");

        yield* TestClock.adjust(46 * DAY);
        yield* keepOthersFresh;
        yield* syncYardSnapshots(store);
        expect((yield* read(store, path)).status).toBe(404);

        yield* publish("1", "Elkridge", cars);
        yield* syncYardSnapshots(store);
        expect((yield* read(store, path)).page.title).toContain("1 Vehicle");
      }),
    ),
  30_000,
);

test(
  "a source the owner hides disappears without a publish",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* sql`UPDATE inventory.search_visibility SET owner_hidden = '["pyp"]'`;
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
        expect((yield* read(store, path)).page.html).not.toContain("Ford F-150");
      }),
    ),
  30_000,
);

test(
  "cars that disagree with the yard's count never replace a whole version",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* TestClock.adjust("1 hour");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }], { count: 5 });
        const other = yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000003" }], { count: 5 });
        expect(yield* syncYardSnapshots(store)).toMatchObject({
          status: "published",
          skipped: [path, other],
        });
        expect((yield* read(store, path)).page.title).toContain("1 Vehicle");
        expect((yield* read(store, other)).status).toBe(503);
      }),
    ),
  30_000,
);

test(
  "a sync that lost the race replaces nothing",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);

        const beaten = {
          ...store,
          swap: (key: string, bytes: Uint8Array, etag: string | null) =>
            store
              .write(key, new Uint8Array([1]))
              .pipe(Effect.andThen(store.swap(key, bytes, etag))),
        };

        expect(yield* syncYardSnapshots(beaten)).toEqual({ status: "superseded" });
        expect(objects.get(YardSnapshotFormat.indexKey)?.bytes).toEqual(new Uint8Array([1]));
        // An index that cannot be read is rebuilt, not trusted.
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 1 });
      }),
    ),
  30_000,
);

test(
  "cars without a VIN keep their public ids, and body classes come with the cars",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const synthetic = "~nv1:pyp:1:000000026776:g1";
        const real = "1FTFW1EV0AKA23366";
        yield* sql`INSERT INTO inventory.vin_decode_cache(pattern, data, updated_at)
        VALUES ('v2:1FTFW1EVAK:2010', '{"bodyClass":"Pickup"}', ${t0})`;

        const path = yield* publish("1", "Elkridge", [
          { vin: synthetic, photo: "https://cdn.example.test/car.jpg" },
          { vin: real },
        ]);

        yield* syncYardSnapshots(store);
        const index = yield* createYardSnapshots().readIndex(store);
        const cars = yield* createYardSnapshots().readCars(store, index.yards[path]?.cars ?? "");
        expect([...cars.bodyClasses]).toEqual([[real, "Pickup"]]);
        const { html } = (yield* read(store, path)).page;
        expect(html).toContain(`data-car="${VehicleKey.publicId(synthetic)}"`);
        expect(html).toContain(real);
        expect(html).not.toContain("~nv1:");
      }),
    ),
  30_000,
);

test(
  "an isolate reads the index every time and each immutable object once",
  () =>
    run(
      Effect.gen(function* () {
        const { store, reads } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        const isolate = createYardSnapshots();
        reads.length = 0;
        yield* read(store, path, isolate);
        expect(reads).toHaveLength(4);
        yield* read(store, `${path}/make/ford`, isolate);
        expect(reads.slice(4)).toEqual([YardSnapshotFormat.indexKey]);
      }),
    ),
  30_000,
);

test(
  "a full sync picks up a stored change that no publication recorded",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* sql`UPDATE inventory.vehicle SET color = 'Teal'`;
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        expect(yield* syncYardSnapshots(store, "all")).toMatchObject({ yards: 1 });
        expect((yield* read(store, path)).page.html).toContain("Teal");
      }),
    ),
  30_000,
);

test(
  "status turns stale once a publish has waited an hour, however busy the hour was",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();

        const health = Effect.flatMap(Clock.currentTimeMillis, (at) =>
          readSnapshotHealth(store, at),
        );

        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);

        // A quiet week is not a stopped sync.
        yield* TestClock.adjust("7 days");
        expect(yield* health).toMatchObject({ fresh: true, minutesBehind: 0 });

        // The sync stops, and other yards keep publishing.
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }]);
        yield* TestClock.adjust("40 minutes");
        yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000003" }]);
        expect(yield* health).toMatchObject({ fresh: true, minutesBehind: 40 });
        yield* TestClock.adjust("20 minutes");
        expect(yield* health).toMatchObject({ fresh: false, minutesBehind: 60 });

        yield* syncYardSnapshots(store);
        expect(yield* health).toMatchObject({ fresh: true, minutesBehind: 0 });
      }),
    ),
  30_000,
);

test(
  "the edge copy spares the bucket, keeps objects a day and the index seconds, and fails open",
  () =>
    run(
      Effect.gen(function* () {
        const { store, reads } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        const copies = new Map<string, Response>();

        const cache = {
          match: async (request: Request) => copies.get(request.url)?.clone(),
          put: async (request: Request, response: Response) => {
            copies.set(request.url, response);
          },
        };

        const cached = edgeReader(store, () => cache);
        const first = yield* read(cached, path);
        expect(reads).toHaveLength(4);
        expect(yield* read(cached, path)).toEqual(first);
        expect(reads).toHaveLength(4);

        expect(
          [...copies].map(([url, copy]) => [
            url.endsWith("/index.json"),
            copy.headers.get("cache-control"),
          ]),
        ).toEqual(
          expect.arrayContaining([
            [true, "public, max-age=10"],
            [false, "public, max-age=86400"],
          ]),
        );

        const broken = edgeReader(store, () => ({
          match: () => Promise.reject(new Error("down")),
          put: () => Promise.reject(new Error("down")),
        }));

        expect(yield* read(broken, path)).toEqual(first);
      }),
    ),
  30_000,
);
