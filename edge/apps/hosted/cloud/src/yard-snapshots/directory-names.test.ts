import { createHash } from "node:crypto";
import { afterAll, expect, test } from "bun:test";
import { Clock, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { HttpServerResponse } from "effect/http";
import { YardDetailRoute } from "@junkyard-index/inventory/yard-detail-route";
import { publishYardDirectory } from "../publication/directory.ts";
import { createYardPageMemory, readYardPage } from "../yard-response.ts";
import { CarCounts } from "./car-counts.ts";
import { directoryNames, readDirectoryYards } from "./directory-names.ts";
import { publish, snapshotDatabase } from "./fixtures.ts";
import { YardSnapshotFormat } from "./format.ts";
import { memorySnapshotStore } from "./memory-store.ts";
import { createYardSnapshots, readDecoded, type SnapshotReader } from "./reader.ts";
import { syncYardSnapshots, type SnapshotStore } from "./sync.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

/** Saves a yard with the crawler's own directory step, and names everything from a full recount. */
const save = Effect.fnUntraced(function* (
  code: string,
  city: string,
  cars: Parameters<typeof publish>[2],
) {
  const sql = yield* SqlClient.SqlClient;
  yield* TestClock.adjust("1 minute");
  const path = yield* publish(code, city, cars);

  yield* sql.withTransaction(
    publishYardDirectory({
      source: "pyp",
      affected: [{ source: "pyp", code }],
      accepted: new Set(["pyp:" + code]),
      arrivals: new Map(),
      committedAt: yield* Clock.currentTimeMillis,
    }),
  );

  const yards = yield* readDirectoryYards;
  const counts = CarCounts.of(yield* CarCounts.read(yards));

  return { path, names: yield* directoryNames(yards, counts, yield* Clock.currentTimeMillis) };
});

const stored = Effect.fnUntraced(function* (store: SnapshotReader) {
  const snapshots = createYardSnapshots();
  const { taxonomy } = yield* snapshots.readIndex(store);

  return {
    taxonomy: yield* snapshots.readTaxonomy(store, taxonomy),
    sitemaps: yield* readDecoded(
      store,
      YardSnapshotFormat.sitemapsKey,
      YardSnapshotFormat.decodeSitemaps,
    ),
  };
});

const cars = (...models: readonly (readonly [make: string, model: string])[]) =>
  models.map(([make, model], i) => ({ vin: `1FT${make}${model}${i}`.slice(0, 17), make, model }));

const answer = Effect.fnUntraced(function* (store: SnapshotReader, path: string) {
  const route = YardDetailRoute.parse(path);

  if (!route) throw new Error(`Expected a yard route for ${path}`);

  const { status, headers } = HttpServerResponse.toWeb(
    yield* readYardPage(store, path, route, "canonical", createYardPageMemory()),
  );

  return [status, headers.get("location")];
});

test(
  "names, slugs and directory sitemaps match a full recount, as makes come and go",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();

        const saveAndCompare = Effect.fnUntraced(function* (...input: Parameters<typeof save>) {
          const { path, names } = yield* save(...input);
          expect(yield* syncYardSnapshots(store)).toMatchObject({ stuck: [] });
          expect(yield* stored(store)).toEqual(names);

          return path;
        });

        const fords = cars(...Array.from({ length: 6 }, () => ["Ford", "F-150"] as const));
        yield* saveAndCompare("1", "Elkridge", fords);

        const path = yield* saveAndCompare("2", "Laurel", [
          ...cars(["Honda", "Civic"], ["Honda", "Civic"], ["Ford", "F150"]).map((car, i) => ({
            ...car,
            vin: `2HG000000000000${10 + i}`,
          })),
        ]);

        expect(yield* answer(store, `${path}/make/HONDA`)).toEqual([308, `${path}/make/honda`]);
        expect(yield* answer(store, `${path}/make/honda`)).toEqual([200, null]);

        // The last Honda anywhere leaves, and most yards now spell the truck another way.
        const spelled = cars(...Array.from({ length: 9 }, () => ["FORD", "F150"] as const));
        yield* saveAndCompare(
          "2",
          "Laurel",
          spelled.map((car, i) => ({ ...car, vin: `3FT000000000000${10 + i}` })),
        );
        expect(yield* answer(store, `${path}/make/honda`)).toEqual([404, null]);
        expect(yield* answer(store, `${path}/make/ford/model/f-150`)).toEqual([200, null]);
      }),
    ),
  30_000,
);

/** Etags from the content, as R2 makes them. */
const withContentEtags = ({ store, objects }: ReturnType<typeof memorySnapshotStore>) => {
  const etag = (key: string) => {
    const bytes = objects.get(key)?.bytes;

    return bytes ? createHash("md5").update(bytes).digest("hex") : null;
  };

  return {
    ...store,
    head: (key: string) => Effect.sync(() => etag(key)),
    swap: (key: string, bytes: Uint8Array, expected: string | null) =>
      etag(key) === expected
        ? store.write(key, bytes).pipe(Effect.as(true))
        : Effect.succeed(false),
  };
};

/** The store, with every write to keys that contain `part` failing. */
const failing = (store: SnapshotStore, part: string): SnapshotStore => ({
  ...store,
  write: (key, bytes) =>
    key.includes(part) ? Effect.fail(new Error("reset")) : store.write(key, bytes),
});

test(
  "the sitemaps never list a page the names cannot serve, and a missed write is made up",
  () =>
    run(
      Effect.gen(function* () {
        const store = withContentEtags(memorySnapshotStore());
        const fords = cars(...Array.from({ length: 6 }, () => ["Ford", "F-150"] as const));

        const rivians = cars(...Array.from({ length: 30 }, () => ["Rivian", "R1T"] as const)).map(
          (car, i) => ({ ...car, vin: `7FC000000000000${String(10 + i).padStart(2, "0")}` }),
        );

        const path = yield* publish("1", "Elkridge", fords);
        yield* syncYardSnapshots(store);
        const rivian = `${path}/make/rivian`;

        const listed = stored(store).pipe(
          Effect.map(({ sitemaps }) => (sitemaps.makes ?? []).some((page) => page.path === rivian)),
        );

        // The yard's first Rivians arrive, and the names cannot be uploaded.
        yield* TestClock.adjust("1 minute");
        yield* publish("1", "Elkridge", [...fords, ...rivians]);
        expect(yield* syncYardSnapshots(failing(store, "/taxonomy/"))).toMatchObject({
          stuck: ["names"],
        });
        expect([yield* listed, yield* answer(store, rivian)]).toEqual([false, [404, null]]);

        // The names go up, and the sitemaps cannot. The run fails, so it is reported.
        yield* TestClock.adjust("11 minutes");
        expect(
          yield* syncYardSnapshots(failing(store, "/sitemaps.json")).pipe(Effect.isFailure),
        ).toBe(true);
        expect([yield* listed, yield* answer(store, rivian)]).toEqual([false, [200, null]]);

        // Nothing else changed, and the next minute still writes them. Then it is quiet.
        yield* TestClock.adjust("1 minute");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", stuck: [] });
        expect(yield* listed).toBe(true);
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });

        // The same sitemaps written again have the same etag, which must not look like no write.
        yield* syncYardSnapshots(store, "all");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
      }),
    ),
  30_000,
);

test(
  "after names could not be stored, only the yards that changed are counted again",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", cars(["Ford", "F-150"]));
        yield* publish("2", "Laurel", cars(["Honda", "Civic"]));
        yield* syncYardSnapshots(store);

        // Only a count of yard 1 would find this make.
        yield* sql`UPDATE inventory.vehicle SET make = 'Tampered' WHERE location_code = '1'`;

        const slugs = Effect.gen(function* () {
          return (yield* stored(store)).taxonomy.map(({ slug }) => slug).toSorted();
        });

        for (const model of ["Accord", "Pilot"]) {
          yield* TestClock.adjust("1 minute");
          yield* publish("2", "Laurel", cars(["Honda", model], ["Acura", "MDX"]));
          expect(yield* syncYardSnapshots(failing(store, "/taxonomy/"))).toMatchObject({
            stuck: ["names"],
          });
          expect(yield* slugs).toEqual(["ford", "honda"]);
        }

        yield* TestClock.adjust("11 minutes");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ yards: 0, stuck: [] });
        expect(yield* slugs).toEqual(["acura", "ford", "honda"]);
      }),
    ),
  30_000,
);

test(
  "a sync counts cars again when the stored counts are lost, and otherwise only the yards that changed",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* publish("1", "Elkridge", cars(["Ford", "F-150"]));
        yield* publish("2", "Laurel", cars(["Honda", "Civic"]));
        yield* syncYardSnapshots(store);
        const before = yield* stored(store);

        // Yard 1 did not publish, so its stored counts still stand.
        yield* sql`UPDATE inventory.vehicle SET make = 'Tampered' WHERE location_code = '1'`;
        yield* TestClock.adjust("1 minute");
        yield* publish("2", "Laurel", cars(["Honda", "Civic"], ["Honda", "Accord"]));
        yield* syncYardSnapshots(store);
        const { taxonomy } = yield* stored(store);
        expect(taxonomy.map(({ slug }) => slug)).toEqual(["honda", "ford"]);
        yield* sql`UPDATE inventory.vehicle SET make = 'Ford' WHERE location_code = '1'`;

        const { counts = "" } = yield* createYardSnapshots().readIndex(store);
        yield* store.remove([counts]);
        yield* TestClock.adjust("1 minute");
        yield* publish("2", "Laurel", cars(["Honda", "Civic"]));
        yield* syncYardSnapshots(store);
        expect((yield* stored(store)).taxonomy).toEqual(before.taxonomy);
      }),
    ),
  30_000,
);
