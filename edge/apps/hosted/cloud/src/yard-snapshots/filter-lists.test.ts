import { afterAll, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { dashboardFilterOptions } from "../dashboard-filter-options.ts";
import { publish, snapshotDatabase } from "./fixtures.ts";
import { YardSnapshotFormat } from "./format.ts";
import { memorySnapshotStore } from "./memory-store.ts";
import { createYardSnapshots } from "./reader.ts";
import { syncYardSnapshots, type SnapshotStore } from "./sync.ts";
import { readSnapshotHealth } from "../status/snapshots.ts";
import { pack } from "./objects.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

const car = (n: number, make: string) => ({ vin: `1FTFW1ET0000000${10 + n}`, make });

const paint = Effect.fnUntraced(function* (n: number, color: string | null) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE inventory.vehicle SET color = ${color} WHERE vin = ${car(n, "").vin}`;
});

const hide = Effect.fnUntraced(function* (...sources: readonly string[]) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE inventory.search_visibility SET owner_hidden = ${JSON.stringify(sources)}::jsonb`;
});

const lists = Effect.fnUntraced(function* (store: SnapshotStore) {
  const { makes, colors, states, yards } = yield* dashboardFilterOptions(store);

  return { makes, colors, states, yards };
});

test(
  "the lists name what each visible yard has, as search does, and drop a hidden source at once",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1, "Ford"), car(2, "chevrolet"), car(3, "Honda")]);
        yield* publish("2", "Laurel", [car(4, "Ford"), car(5, "Ford")], { count: 1 });
        yield* paint(1, "Red");
        yield* paint(2, "");
        yield* paint(4, "Blue");
        // Search still shows a car the last crawl missed.
        yield* sql`UPDATE inventory.vehicle SET missing_since_at = 1, state = 'Ohio' WHERE vin = ${car(4, "").vin}`;
        // A yard without a page, whose cars search has.
        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
          VALUES ('row52', '9', 'Nine', 'Dayton', 'OH', 1)`;
        yield* sql`INSERT INTO inventory.vehicle(vin, source, location_code, location_name, state, state_abbr,
            year, make, model, color, lat, lng, first_seen_at, last_seen_at)
          VALUES ('NINE', 'row52', '9', 'Nine', 'Texas', 'TX', 2010, 'Acura', 'TL', 'Green', 1, 1, 1, 1)`;
        yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
          VALUES ('row52', '9', 'self_service', 1, 1, 1)`;
        yield* hide();
        yield* syncYardSnapshots(store);

        const all = yield* lists(store);
        expect(all).toMatchObject({
          makes: ["Acura", "Chevrolet", "Ford", "Honda"],
          colors: ["Blue", "Green", "Red"],
          states: ["Maryland", "Texas"],
        });
        expect(all.yards).toHaveLength(2);

        yield* TestClock.adjust("1 minute");
        yield* hide("row52");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
        expect(yield* lists(store)).toMatchObject({
          makes: ["Chevrolet", "Ford", "Honda"],
          colors: ["Blue", "Red"],
          states: ["Maryland"],
        });
        const { sources } = yield* dashboardFilterOptions(store);
        expect(sources).toContain("pyp");
        expect(sources).toContain("upullitne");
        expect(sources).toContain("upickitaz");
        expect(sources).toContain("genesismetalrecycling");
        expect(sources).toContain("wangelinsparts");

        for (const source of ["row52", "brandywine", "thoroldauto"])
          expect(sources.map(String)).not.toContain(source);

        yield* TestClock.adjust("1 minute");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
      }),
    ),
  30_000,
);

test(
  "a sync reads only the yards that changed, and every yard when the stored values are lost",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1, "Ford")]);
        yield* publish("2", "Laurel", [car(2, "Honda")]);
        yield* syncYardSnapshots(store);

        // Yard 1 did not publish, so its stored values still stand.
        yield* sql`UPDATE inventory.vehicle SET make = 'Tampered' WHERE location_code = '1'`;
        yield* TestClock.adjust("1 minute");
        yield* publish("2", "Laurel", [car(2, "Acura")]);
        yield* syncYardSnapshots(store);
        expect((yield* lists(store)).makes).toEqual(["Acura", "Ford"]);

        const { filters } = yield* createYardSnapshots().readIndex(store);
        yield* store.remove([filters?.values ?? ""]);
        yield* TestClock.adjust("1 minute");
        yield* publish("2", "Laurel", [car(2, "Honda")]);
        yield* syncYardSnapshots(store);
        expect((yield* lists(store)).makes).toEqual(["Honda", "Tampered"]);
      }),
    ),
  30_000,
);

test(
  "lists that cannot be stored keep their last version, show as stuck, and are tried again",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [car(1, "Ford")]);
        yield* syncYardSnapshots(store);

        const failing: SnapshotStore = {
          ...store,
          write: (key, bytes) =>
            key === YardSnapshotFormat.filtersKey
              ? Effect.fail(new Error("down"))
              : store.write(key, bytes),
        };

        yield* TestClock.adjust("1 minute");
        yield* publish("1", "Elkridge", [car(1, "Honda")]);
        expect(yield* syncYardSnapshots(failing)).toMatchObject({ stuck: ["filters"] });
        expect((yield* lists(store)).makes).toEqual(["Ford"]);
        yield* TestClock.adjust("1 minute");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        yield* TestClock.adjust("10 minutes");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", stuck: [] });
        expect((yield* lists(store)).makes).toEqual(["Honda"]);
      }),
    ),
  30_000,
);

test(
  "a missing car that another source's crawl takes over leaves its old yard's choices",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", [car(1, "Ford"), car(2, "Honda")], { count: 1 });
        yield* paint(2, "Purple");
        yield* sql`UPDATE inventory.vehicle SET missing_since_at = 1 WHERE vin = ${car(2, "").vin}`;
        yield* publish("2", "Laurel", [car(3, "Ford")]);
        yield* syncYardSnapshots(store);
        expect(yield* lists(store)).toMatchObject({ makes: ["Ford", "Honda"], colors: ["Purple"] });

        // The other source is hidden, so the car is at no yard a buyer can see. Yard 1 did not publish.
        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, updated_at)
          VALUES ('row52', '9', 'Nine', 'Dayton', 'OH', 1)`;
        yield* sql`UPDATE inventory.vehicle SET source = 'row52', location_code = '9', missing_since_at = NULL
          WHERE vin = ${car(2, "").vin}`;
        yield* sql`UPDATE search.yard_point SET vehicles = 1 WHERE location_code = '1'`;
        yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
          VALUES ('row52', '9', 'self_service', 1, 1, 1)`;
        yield* hide("row52");
        yield* TestClock.adjust("1 minute");
        yield* publish("2", "Laurel", [car(3, "Ford")]);
        yield* syncYardSnapshots(store);
        expect(yield* lists(store)).toMatchObject({ makes: ["Ford"], colors: [] });
      }),
    ),
  30_000,
);

test(
  "lists that are missing or damaged show on the status page and are made again at the next sync",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* publish("1", "Elkridge", [car(1, "Ford")]);
        yield* syncYardSnapshots(store);

        const health = Effect.flatMap(Clock.currentTimeMillis, (now) =>
          readSnapshotHealth(store, now),
        );

        expect(yield* health).toMatchObject({ status: "healthy", filterListsReadable: true });
        const { filtersKey } = YardSnapshotFormat;

        for (const damage of [
          store.remove([filtersKey]),
          store.write(filtersKey, new Uint8Array([1, 2, 3])),
          store.write(filtersKey, pack('{"makes":[]}')),
        ]) {
          yield* damage;
          expect(yield* health).toMatchObject({ status: "degraded", filterListsReadable: false });
          yield* TestClock.adjust("1 minute");
          expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
          expect((yield* lists(store)).makes).toEqual(["Ford"]);
          expect(yield* health).toMatchObject({ status: "healthy", filterListsReadable: true });
          expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        }
      }),
    ),
  30_000,
);
