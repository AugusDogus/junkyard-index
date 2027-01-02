import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { VehicleKey } from "@junkyard-index/inventory/vehicle-key";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { afterAll, expect, test } from "bun:test";
import { Clock, ConfigProvider, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { refreshSite } from "../site-snapshots/refresh.ts";
import { statusResponse } from "../status/response.ts";
import { readSnapshotHealth } from "../status/snapshots.ts";
import { createYardPageMemory, readYardPage } from "../yard-response.ts";
import { DAY, publish, snapshotDatabase, t0 } from "./fixtures.ts";
import { edgeReader } from "./edge-reader.ts";
import { YardSnapshotFormat } from "./format.ts";
import { memorySnapshotStore } from "./memory-store.ts";
import { pack, SnapshotUnavailable } from "./objects.ts";
import { createYardSnapshots, type SnapshotReader } from "./reader.ts";
import { runSnapshotSync, syncYardSnapshots } from "./sync.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

const Page = Schema.Struct({ title: Schema.String, html: Schema.String });

/** Reads as a fresh isolate would, unless given one that has read before. */
const read = Effect.fnUntraced(function* (
  reader: SnapshotReader,
  path: string,
  memory = createYardPageMemory(),
) {
  const route = YardDetailRoute.parse(path);

  if (!route) throw new Error(`Expected a yard route for ${path}`);

  const response = HttpServerResponse.toWeb(
    yield* readYardPage(reader, path, route, "redirect-metadata", memory),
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
          stuck: [path, other],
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

        const cars = yield* createYardSnapshots().readCars(
          store,
          index.yards[path]?.content?.cars ?? "",
        );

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
        const isolate = createYardPageMemory();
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

        // It also repairs an object that was lost or damaged, though nothing changed.
        const { cars = "", context = "" } = (yield* openIndex(store)).yards[path]?.content ?? {};
        yield* TestClock.adjust("1 minute");
        yield* store.write(cars, new Uint8Array([1]));
        yield* store.remove([context]);
        expect(yield* read(store, path).pipe(Effect.isFailure)).toBe(true);
        yield* syncYardSnapshots(store, "all");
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
        expect(yield* health).toMatchObject({ status: "healthy", minutesBehind: 0 });

        // The sync stops, and other yards keep publishing.
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }]);
        yield* TestClock.adjust("40 minutes");
        yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000003" }]);
        expect(yield* health).toMatchObject({ status: "healthy", minutesBehind: 40 });
        yield* TestClock.adjust("20 minutes");
        expect(yield* health).toMatchObject({
          status: "stale",
          syncStopped: true,
          minutesBehind: 60,
        });

        yield* syncYardSnapshots(store);
        expect(yield* health).toMatchObject({ status: "healthy", minutesBehind: 0 });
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
        reads.length = 0;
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

const openIndex = (store: SnapshotReader) => createYardSnapshots().readIndex(store);

test(
  "a day of 2,500 retired objects is deleted in calls the bucket accepts",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);

        const old = Array.from({ length: 2_500 }, (_, i) => `yard-snapshots/v1/context/old-${i}`);

        for (const key of old) yield* store.write(key, pack("{}"));
        yield* store.write(
          YardSnapshotFormat.retiredKey,
          pack(JSON.stringify(old.map((key) => ({ key, at: t0 })))),
        );

        yield* TestClock.adjust("2 days");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }]);
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published" });
        expect([...objects.keys()].filter((key) => key.includes("/old-"))).toEqual([]);
        expect((yield* read(store, path)).status).toBe(200);
      }),
    ),
  30_000,
);

test(
  "a delete that fails never holds up a publish, and is tried again",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        const [first = ""] = carsKeys(objects.keys());
        yield* TestClock.adjust("1 hour");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000002" }]);
        yield* syncYardSnapshots(store);

        const stubborn = { ...store, remove: () => Effect.fail(new Error("R2 is unavailable")) };
        yield* TestClock.adjust("2 days");
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000003" },
          { vin: "1FTFW1ET000000004" },
        ]);
        expect(yield* syncYardSnapshots(stubborn)).toMatchObject({ status: "published" });
        expect((yield* read(store, path)).page.title).toContain("2 Vehicles");
        expect(objects.has(first)).toBe(true);

        yield* TestClock.adjust("1 hour");
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000005" }]);
        yield* syncYardSnapshots(store);
        expect(objects.has(first)).toBe(false);
      }),
    ),
  30_000,
);

test(
  "a yard that cannot be read keeps its version while the others publish, and shows in the status",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const broken = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        const healthy = yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000002" }]);
        yield* syncYardSnapshots(store);

        yield* TestClock.adjust("1 hour");
        yield* publish("1", "Elkridge", [
          { vin: "1FTFW1ET000000003" },
          { vin: "1FTFW1ET000000004" },
        ]);
        yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000005" }, { vin: "1FTFW1ET000000006" }]);
        const fresh = yield* publish("3", "Bowie", [{ vin: "1FTFW1ET000000007" }]);

        // What a rollback meets: a value this release cannot read.
        yield* sql`UPDATE inventory.native_yard_context
  SET context = jsonb_set(context, '{yard,service}', '["new"]') WHERE code IN ('1', '3')`;

        expect(yield* syncYardSnapshots(store)).toEqual({
          status: "published",
          yards: 1,
          stuck: [fresh, broken].sort(),
        });
        expect((yield* read(store, broken)).page.title).toContain("1 Vehicle");
        expect((yield* read(store, healthy)).page.title).toContain("2 Vehicles");
        expect((yield* read(store, fresh)).status).toBe(503);

        // Other yards keep publishing, and the age still counts from the first miss.
        yield* TestClock.adjust("61 minutes");
        yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000008" }]);
        yield* syncYardSnapshots(store);
        const at = yield* Clock.currentTimeMillis;
        expect(yield* readSnapshotHealth(store, at)).toMatchObject({
          status: "stale",
          syncStopped: false,
          minutesBehind: 0,
          yardsStuck: [{ path: fresh }, { path: broken }].sort((a, b) =>
            a.path < b.path ? -1 : 1,
          ),
        });

        // Repaired without a publish: tried again within ten minutes, not every minute.
        yield* sql`UPDATE inventory.native_yard_context
        SET context = jsonb_set(context, '{yard,service}', 'null')`;
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        yield* TestClock.adjust("10 minutes");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ yards: 2, stuck: [] });
        expect((yield* read(store, broken)).page.title).toContain("2 Vehicles");
        expect((yield* openIndex(store)).stuck).toEqual([]);
      }),
    ),
  30_000,
);

test(
  "a query or an upload that fails for one yard leaves the rest of the run working",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const first = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        const second = yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000002" }]);
        const third = yield* publish("3", "Bowie", [{ vin: "1FTFW1ET000000003" }]);

        // A VIN decode row this query cannot read fails inside Postgres, not in our code.
        yield* sql`ALTER TABLE inventory.vin_decode_cache RENAME TO vin_decode_cache_real`;
        yield* sql`CREATE VIEW inventory.vin_decode_cache AS
        SELECT pattern, CASE WHEN 1 / (CASE WHEN pattern LIKE 'v2:%' THEN 0 ELSE 1 END) = 1 THEN data END AS data
        FROM inventory.vin_decode_cache_real`;
        yield* sql`INSERT INTO inventory.vin_decode_cache_real(pattern, data, updated_at)
        VALUES ('v2:1FTFW1EVAK:2010', '{"bodyClass":"Pickup"}', ${t0})`;
        yield* sql`UPDATE inventory.vehicle SET vin = '1FTFW1EV0AKA23366' WHERE location_code = '1'`;

        const flaky = {
          ...store,
          write: (key: string, bytes: Uint8Array) =>
            key.includes("/cars/pyp/2/")
              ? Effect.fail(new Error("reset"))
              : store.write(key, bytes),
        };

        const result = yield* syncYardSnapshots(flaky);
        yield* sql`DROP VIEW inventory.vin_decode_cache`;
        yield* sql`ALTER TABLE inventory.vin_decode_cache_real RENAME TO vin_decode_cache`;

        expect(result).toEqual({ status: "published", yards: 1, stuck: [first, second].sort() });
        expect((yield* read(store, third)).status).toBe(200);
        yield* TestClock.adjust("10 minutes");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ yards: 2, stuck: [] });
      }),
    ),
  30_000,
);

test(
  "a car seen today is not called stale when only its yard's date was updated",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const cars = [{ vin: "1FTFW1ET000000001" }, { vin: "1FTFW1ET000000002" }];
        const path = yield* publish("1", "Elkridge", cars);
        yield* TestClock.adjust("5 days");
        yield* publish("1", "Elkridge", cars);
        // The crawl saw both cars today and wrote neither row.
        yield* sql`UPDATE inventory.vehicle SET first_seen_at = ${t0}, last_seen_at = ${t0}`;
        yield* syncYardSnapshots(store);
        expect((yield* read(store, path)).page.html).toContain("Last checked");

        yield* sql`ALTER TABLE inventory.yard ADD COLUMN last_seen_at bigint`;
        yield* sql`ALTER TABLE inventory.vehicle ADD COLUMN kept_last_seen_at bigint`;
        yield* sql`UPDATE inventory.yard SET last_seen_at = ${t0 + 5 * DAY}`;
        yield* syncYardSnapshots(store, "all");
        expect((yield* read(store, path)).page.html).not.toContain("Last checked");

        // A kept car was not seen today and must still say so.
        yield* sql`UPDATE inventory.vehicle SET kept_last_seen_at = ${t0} WHERE vin = ${cars[0]?.vin ?? ""}`;
        yield* syncYardSnapshots(store, "all");
        expect((yield* read(store, path)).page.html.match(/Last checked/gu)).toHaveLength(1);
        yield* sql`ALTER TABLE inventory.yard DROP COLUMN last_seen_at`;
        yield* sql`ALTER TABLE inventory.vehicle DROP COLUMN kept_last_seen_at`;
      }),
    ),
  30_000,
);

/** Every source fresh and none paused, so only the yard pages decide the status. */
const healthySources = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = yield* Clock.currentTimeMillis;
  const sources = JSON.stringify(activeIngestionSources);
  yield* sql`TRUNCATE inventory.source_pause`;
  yield* sql`INSERT INTO inventory.source_pause(singleton, captured_at, owner_paused, flag_paused, authority)
    VALUES (true, ${at}, '[]', '[]', 'native')`;
  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
    SELECT s, 'status', 'Yard', 'Dayton', 'OH', ${at} FROM jsonb_array_elements_text(${sources}::jsonb) s`;
  yield* sql`INSERT INTO inventory.accepted_census_baseline
    SELECT s, 'status', 'run', 'run', ${at}, 1, repeat('a', 64) FROM jsonb_array_elements_text(${sources}::jsonb) s`;
});

const readStatus = Effect.fnUntraced(function* (reader: SnapshotReader, release = 0) {
  const response = HttpServerResponse.toWeb(
    yield* statusResponse({ kind: "sources" }, reader).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ SITE_RELEASE: String(release) })),
      ),
    ),
  );

  const body: unknown = yield* Effect.promise(() => response.json());

  return { http: response.status, body };
});

test(
  "/api/status: one stuck yard is degraded, a fifth of them or a stopped sync is an outage",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* healthySources;
        const paths: string[] = [];

        for (const code of ["1", "2", "3", "4", "5", "6"])
          paths.push(yield* publish(code, `Town ${code}`, [{ vin: `1FTFW1ET00000000${code}` }]));
        const [one = "", two = ""] = paths;

        const failing = (codes: readonly string[]) => ({
          ...store,
          write: (key: string, bytes: Uint8Array) =>
            codes.some((code) => key.includes(`/cars/pyp/${code}/`))
              ? Effect.fail(new Error("reset"))
              : store.write(key, bytes),
        });

        yield* syncYardSnapshots(store);
        yield* refreshSite(store, { refresh: "release", release: 1 });
        yield* TestClock.adjust("1 minute");
        yield* publish("1", "Town 1", [{ vin: "1FTFW1ET000000021" }]);
        yield* syncYardSnapshots(failing(["1"]));
        const missed = new Date(t0 + 60_000).toISOString();
        yield* TestClock.adjust("59 minutes");
        expect(yield* readStatus(store)).toMatchObject({ http: 200, body: { status: "healthy" } });
        yield* TestClock.adjust("1 minute");
        expect(yield* readStatus(store)).toMatchObject({
          http: 200,
          body: {
            status: "degraded",
            stale: [],
            yardPages: {
              status: "degraded",
              syncStopped: false,
              checked: 6,
              outageAfterStuck: 2,
              yardsStuck: [{ path: one, since: missed }],
            },
          },
        });

        yield* publish("2", "Town 2", [{ vin: "1FTFW1ET000000012" }]);
        yield* syncYardSnapshots(failing(["1", "2"]));
        yield* TestClock.adjust("60 minutes");
        expect(yield* readStatus(store)).toMatchObject({
          http: 503,
          body: {
            status: "stale",
            stale: [],
            yardPages: { syncStopped: false, yardsStuck: [{ path: one }, { path: two }] },
          },
        });

        yield* syncYardSnapshots(store);
        expect(yield* readStatus(store)).toMatchObject({ http: 200, body: { status: "healthy" } });
        yield* publish("3", "Town 3", [{ vin: "1FTFW1ET000000013" }]);
        yield* TestClock.adjust("60 minutes");
        expect(yield* readStatus(store)).toMatchObject({
          http: 503,
          body: { status: "stale", yardPages: { syncStopped: true, yardsStuck: [] } },
        });

        // At once, not after an hour: every yard page is failing.
        const unreadable: SnapshotReader = { read: () => Effect.succeed(null) };
        expect(yield* readStatus(unreadable)).toMatchObject({
          http: 503,
          body: {
            status: "stale",
            stale: [],
            yardPages: { status: "stale" },
            sitePages: { status: "stale" },
          },
        });
      }),
    ),
  30_000,
);

test(
  "the directory sitemaps outlive a sync by the version before them, and are rewritten if lost",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        // What the Worker being replaced writes when a yard publishes during the deploy.
        const { directory: _unknown, ...older } = yield* openIndex(store);
        yield* store.write(YardSnapshotFormat.indexKey, pack(JSON.stringify(older)));
        const sitemaps = objects.get(YardSnapshotFormat.sitemapsKey);
        expect(sitemaps).toBeDefined();

        // The new Worker's first run adds what the older index left out.
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
        expect((yield* openIndex(store)).directory).toBeDefined();

        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        yield* store.remove([YardSnapshotFormat.sitemapsKey]);
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
        expect(objects.has(YardSnapshotFormat.sitemapsKey)).toBe(true);
      }),
    ),
  30_000,
);

test(
  "a renamed yard that could not be stored answers 503, and its former address still redirects",
  () =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { store } = memorySnapshotStore();
        const former = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* TestClock.adjust("1 minute");
        const path = yield* publish("1", "Laurel", [{ vin: "1FTFW1ET000000002" }]);
        yield* sql`INSERT INTO inventory.yard_path_redirect(old_path, source, code, recorded_at)
          VALUES (${former}, 'pyp', '1', ${t0})`;

        yield* syncYardSnapshots({
          ...store,
          write: (key: string, bytes: Uint8Array) =>
            key.includes("/cars/") ? Effect.fail(new Error("reset")) : store.write(key, bytes),
        });

        const statuses = Effect.forEach([path, `${path}/make/ford`, `${path}/make/nope`], (at) =>
          read(store, at).pipe(Effect.map(({ status }) => status)),
        );

        const moved = { status: 308, location: path };
        expect(yield* statuses).toEqual([503, 503, 404]);
        expect(yield* read(store, former)).toMatchObject(moved);

        yield* syncYardSnapshots(store, "stuck");
        expect(yield* statuses).toEqual([200, 200, 404]);
        expect(yield* read(store, former)).toMatchObject(moved);
      }),
    ),
  30_000,
);

test(
  "/api/status is degraded once the site pages miss a release for an hour, or a day's rebuild",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* healthySources;
        yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        yield* refreshSite(store, { refresh: "release", release: t0 });
        yield* TestClock.adjust("1 day");
        const deployed = yield* Clock.currentTimeMillis;
        const status = readStatus(store, deployed);
        expect(yield* status).toMatchObject({ http: 200, body: { status: "healthy" } });
        yield* TestClock.adjust("59 minutes");
        expect(yield* status).toMatchObject({ http: 200, body: { status: "healthy" } });
        yield* TestClock.adjust("1 minute");
        expect(yield* status).toMatchObject({
          http: 200,
          body: { status: "degraded", sitePages: { status: "degraded", minutesBehind: 60 } },
        });
        yield* refreshSite(store, { refresh: "release", release: deployed });
        expect(yield* status).toMatchObject({ http: 200, body: { status: "healthy" } });

        // They are rebuilt every day, so without a rebuild for longer the job has stopped.
        yield* TestClock.adjust("24 hours");
        expect(yield* status).toMatchObject({ body: { sitePages: { status: "healthy" } } });
        yield* TestClock.adjust("1 hour");
        expect(yield* status).toMatchObject({
          body: { sitePages: { status: "degraded", minutesBehind: 60 } },
        });
      }),
    ),
  30_000,
);

test(
  "a deploy that reruns after a dropped upload tries that yard again at once",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);

        const dropped = {
          ...store,
          write: (key: string, bytes: Uint8Array) =>
            key.includes("/cars/") ? Effect.fail(new Error("reset")) : store.write(key, bytes),
        };

        expect(yield* syncYardSnapshots(dropped, "stuck")).toMatchObject({ stuck: [path] });
        yield* TestClock.adjust("15 seconds");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        expect(yield* syncYardSnapshots(store, "stuck")).toMatchObject({ yards: 1, stuck: [] });
        expect((yield* openIndex(store)).yards[path]?.content).not.toBeNull();
        expect(yield* syncYardSnapshots(store, "stuck")).toEqual({ status: "current" });
      }),
    ),
  30_000,
);

test(
  "an edge copy that is damaged, or has a shape from another version, is read again and replaced",
  () =>
    run(
      Effect.gen(function* () {
        const { store, reads } = memorySnapshotStore();
        const path = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
        yield* syncYardSnapshots(store);
        const copies = new Map<string, Response>();

        const cached = edgeReader(store, () => ({
          match: async (request: Request) => copies.get(request.url)?.clone(),
          put: async (request: Request, response: Response) => {
            copies.set(request.url, response);
          },
        }));

        const page = yield* read(cached, path);

        const damaged = Effect.fnUntraced(function* (spoil: (whole: Uint8Array) => Uint8Array) {
          for (const [url, copy] of copies) {
            const whole = new Uint8Array(yield* Effect.promise(() => copy.clone().arrayBuffer()));
            copies.set(url, new Response(Uint8Array.from(spoil(whole))));
          }

          reads.length = 0;
          expect(yield* read(cached, path)).toEqual(page);
          expect(reads).toHaveLength(4);
          expect(yield* read(cached, path)).toEqual(page);
          expect(reads).toHaveLength(4);
        });

        yield* damaged((whole) => whole.slice(0, whole.length / 2));
        yield* damaged(() => pack('{"shape":"another"}'));
      }),
    ),
  30_000,
);

test(
  "runSnapshotSync suppresses YardsStuck during the 60-minute grace window and alerts at the exact boundary",
  () =>
    run(
      Effect.gen(function* () {
        const envelopes: string[] = [];

        const sink = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            envelopes.push(await request.text());

            return Response.json({});
          },
        });

        const sentryConfig = ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            JUNKYARD_WORKER_SENTRY: JSON.stringify({
              dsn: `http://synthetic@127.0.0.1:${sink.port}/1`,
              environment: "verification",
              release: "fixture",
            }),
          }),
        );

        yield* Effect.gen(function* () {
          const { store } = memorySnapshotStore();
          const one = yield* publish("1", "Elkridge", [{ vin: "1FTFW1ET000000001" }]);
          yield* publish("2", "Laurel", [{ vin: "1FTFW1ET000000002" }]);

          const failingOne = {
            ...store,
            write: (key: string, bytes: Uint8Array) =>
              key.includes("/cars/pyp/1/")
                ? Effect.fail(new Error("reset"))
                : store.write(key, bytes),
          };

          // First transient failure at t0 -> logged and retried, no false-positive Sentry YardsStuck.
          expect(yield* runSnapshotSync(failingOne)).toEqual({
            status: "published",
            yards: 1,
            stuck: [one],
          });
          expect(envelopes).toEqual([]);

          // Still inside the 60-minute grace window at 50m -> retry runs, still no Sentry alert.
          yield* TestClock.adjust("50 minutes");
          expect(yield* runSnapshotSync(failingOne)).toEqual({
            status: "published",
            yards: 0,
            stuck: [one],
          });
          expect(envelopes).toEqual([]);

          // At exact 60m -> retry still fails and alerts loudly on snapshots.sync YardsStuck.
          yield* TestClock.adjust("10 minutes");
          expect(yield* runSnapshotSync(failingOne)).toEqual({
            status: "published",
            yards: 0,
            stuck: [one],
          });
          expect(envelopes).toHaveLength(1);
          expect(envelopes[0]).toContain("snapshots.sync");
          expect(envelopes[0]).toContain("YardsStuck");
          expect(envelopes[0]).toContain(`"yards":["${one}"]`);

          // Once the failure clears, sync publishes cleanly with zero new alerts.
          envelopes.length = 0;
          yield* TestClock.adjust("10 minutes");
          expect(yield* runSnapshotSync(store)).toEqual({
            status: "published",
            yards: 1,
            stuck: [],
          });
          expect(envelopes).toEqual([]);
        }).pipe(
          Effect.provide(sentryConfig),
          Effect.ensuring(Effect.promise(() => sink.stop(true))),
        );
      }),
    ),
  30_000,
);
