import { afterAll, expect, test } from "bun:test";
import { Clock, Effect, Schema, Tracer } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { hideSources, publishEverySource } from "../search-visibility-fixtures.ts";
import { projectSearchRows } from "../search/publish.ts";
import { readSnapshotHealth } from "../status/snapshots.ts";
import { publish, snapshotDatabase } from "../yard-snapshots/fixtures.ts";
import { YardSnapshotFormat } from "../yard-snapshots/format.ts";
import { memorySnapshotStore } from "../yard-snapshots/memory-store.ts";
import { readDecoded, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { syncYardSnapshots } from "../yard-snapshots/sync.ts";
import { readNearbyOpenBounties } from "./nearby.ts";
import { liveMatches, storedMatches } from "./request-matches.ts";
import { listBountyBoard } from "./store.ts";
import { readYardLocalBountiesResponse } from "./yard-match.ts";

const { run, dispose } = snapshotDatabase();

afterAll(dispose);

type Car = { readonly n: number; readonly make: string; readonly model: string };

/** Publishes a yard, puts it at a place, and gives it the search rows a crawl save writes. */
const stock = Effect.fnUntraced(function* (
  code: string,
  city: string,
  at: { readonly lat: number; readonly lng: number },
  cars: readonly Car[],
) {
  const sql = yield* SqlClient.SqlClient;
  yield* publish(
    code,
    city,
    cars.map(({ n, make, model }) => ({ vin: `1FTFW1ET0000${1000 + n}`, make, model })),
  );
  yield* sql`UPDATE inventory.vehicle SET lat = ${at.lat}, lng = ${at.lng}, location_city = ${city},
    first_sighting = 'arrival' WHERE location_code = ${code}`;
  yield* sql`DELETE FROM search.vehicle WHERE location_code = ${code}`;
  yield* sql`DELETE FROM search.yard_point WHERE location_code = ${code}`;
  yield* projectSearchRows(
    sql`(SELECT vin FROM inventory.vehicle WHERE location_code = ${code}) c JOIN inventory.vehicle v USING (vin)`,
  );
});

const ask = Effect.fnUntraced(function* (make: string, model: string, status = "open") {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
    VALUES ('buyer', 'Buyer', 'buyer@example.test', true, now(), now()) ON CONFLICT DO NOTHING`;
  yield* sql`INSERT INTO bounties.bounty(buyer_user_id, buyer_display_name, status, part_name, year_min, year_max,
      make, model, destination_zip, destination_lat, destination_lng, bounty_cents, platform_fee_cents)
    VALUES ('buyer', 'Buyer', ${status}, 'Tail light', 2005, 2015, ${make}, ${model}, '21075', 39.2, -76.7, 5000, 500)`;
});

const elkridge = { lat: 39.2, lng: -76.7 };
const dayton = { lat: 39.76, lng: -84.19 };
const buyer = { id: "buyer", displayName: "Buyer" };

const fill = Effect.gen(function* () {
  yield* stock("1", "Elkridge", elkridge, [
    { n: 1, make: "Ford", model: "Mustang" },
    { n: 2, make: "Ford", model: "Mustang" },
    { n: 3, make: "Honda", model: "Civic" },
  ]);
  yield* TestClock.adjust("1 minute");
  yield* stock("2", "Dayton", dayton, [
    { n: 4, make: "Ford", model: "Mustang" },
    { n: 5, make: "Ford", model: "Mustang" },
    { n: 6, make: "Ford", model: "Mustang" },
  ]);
  yield* ask("Ford", "Mustang");
  yield* ask("Honda", "Civic");
  yield* ask("Tesla", "Roadster");
});

const countsOf = (
  bounties: readonly { readonly make: string; readonly matchingDonorCount: number }[],
) => Object.fromEntries(bounties.map((b) => [b.make, b.matchingDonorCount]));

/** Every way a board can be opened, and the nearby count. */
const views = Effect.fnUntraced(function* (reader: SnapshotReader | null) {
  const matches = reader ? yield* storedMatches(reader) : liveMatches;

  return {
    guest: (yield* listBountyBoard({}, null, false, matches)).bounties,
    near: (yield* listBountyBoard({ ...dayton, radiusMiles: 100 }, null, false, matches)).bounties,
    far: (yield* listBountyBoard(elkridge, null, false, matches)).bounties,
    buyer: (yield* listBountyBoard({ mine: true }, buyer, false, matches)).bounties,
    nearby: yield* readNearbyOpenBounties(dayton, null, 50, matches),
  };
});

test(
  "stored matches give every board view the database would, without reading a car",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* fill;
        expect(yield* syncYardSnapshots(store)).toMatchObject({ stuck: [] });
        const live = yield* views(null);
        expect(countsOf(live.guest)).toEqual({ Ford: 5, Honda: 1, Tesla: 0 });
        expect(
          live.near.find((b) => b.make === "Ford")?.matchingDonors.map((d) => d.locationCity),
        ).toEqual(["Dayton", "Dayton", "Dayton"]);
        expect(live.nearby.count).toBe(1);

        yield* sql`TRUNCATE search.vehicle CASCADE`;
        expect(yield* views(store)).toEqual(live);
        expect(countsOf((yield* views(null)).guest)).toEqual({ Ford: 0, Honda: 0, Tesla: 0 });
      }),
    ),
  30_000,
);

/** Only the read that says which yards are hidden has this. */
const visibilityReads = (statements: readonly string[]) =>
  statements.filter((text) => text.includes("source_census_latest")).length;

test(
  "matching every request, and a view asking the database, read what is hidden once",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* fill;
        expect(visibilityReads(yield* statementsOf(syncYardSnapshots(store)))).toBe(1);

        yield* store.remove([YardSnapshotFormat.matchesKey]);
        expect(visibilityReads(yield* statementsOf(views(store)))).toBe(1);
      }),
    ),
  30_000,
);

/** The makes of the requests a yard page offers its pullers. */
const yardBounties = Effect.fnUntraced(function* (code: string) {
  const sql = yield* SqlClient.SqlClient;

  const [{ slug }] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ slug: Schema.String })]),
  )(
    yield* sql`SELECT context->'yard'->'path'->>'slug' AS slug
      FROM inventory.native_yard_context WHERE code = ${code}`,
  );

  const response = HttpServerResponse.toWeb(yield* readYardLocalBountiesResponse(slug));

  const body = Schema.decodeUnknownSync(
    Schema.Struct({ bounties: Schema.Array(Schema.Struct({ make: Schema.String })) }),
  )(yield* Effect.promise(() => response.json()));

  return body.bounties.map(({ make }) => make).sort();
});

test(
  "a yard hidden with no publication leaves the stored matches and its own page's requests",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* fill;
        yield* syncYardSnapshots(store);
        expect(yield* yardBounties("2")).toEqual(["Ford", "Honda", "Tesla"]);

        // Yard 2 goes stale beside the fresh yard 1.
        yield* sql`INSERT INTO search.yard_point(source, location_code, service, lat, lng, vehicles)
          SELECT source, code, 'self_service', lat, lng, 1 FROM inventory.yard
          ON CONFLICT (source, location_code, service, lat, lng) DO NOTHING`;
        yield* TestClock.adjust("60 days");
        const now = yield* Clock.currentTimeMillis;
        yield* publishEverySource(now);
        yield* sql`UPDATE inventory.yard SET updated_at = ${now} WHERE code = '1'`;

        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published" });
        const stored = yield* views(store);
        expect(stored).toEqual(yield* views(null));
        expect(countsOf(stored.guest)).toEqual({ Ford: 2, Honda: 1, Tesla: 0 });
        expect(stored.nearby.count).toBe(0);
        expect(yield* yardBounties("2")).toEqual([]);
        expect(yield* yardBounties("1")).toEqual(["Ford", "Honda", "Tesla"]);
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });

        // The owner hides the whole source.
        yield* hideSources(["pyp"]);
        yield* syncYardSnapshots(store);
        expect(countsOf((yield* views(store)).guest)).toEqual({ Ford: 0, Honda: 0, Tesla: 0 });
        expect(yield* yardBounties("1")).toEqual([]);
      }),
    ),
  30_000,
);

test(
  "a new request and a damaged list ask the database until the next sync",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* fill;
        yield* syncYardSnapshots(store);
        yield* TestClock.adjust("1 minute");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });

        yield* ask("ford", "MUSTANG");
        expect(yield* views(store)).toEqual(yield* views(null));
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });

        const list = yield* readDecoded(
          store,
          YardSnapshotFormat.matchesKey,
          YardSnapshotFormat.decodeMatches,
        );

        expect(list).toHaveLength(4);

        for (const damage of [
          store.remove([YardSnapshotFormat.matchesKey]),
          store.write(YardSnapshotFormat.matchesKey, new Uint8Array([1])),
          store.remove(list.map(({ places }) => places)),
        ]) {
          yield* damage;
          expect(yield* views(store)).toEqual(yield* views(null));
        }

        yield* store.remove([YardSnapshotFormat.matchesKey]);
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published" });
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
      }),
    ),
  30_000,
);

test(
  "matches follow a publish within 15 minutes, and a new request waits only for the next sync",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* fill;
        yield* syncYardSnapshots(store);
        const before = countsOf((yield* views(store)).guest);

        yield* TestClock.adjust("5 minutes");
        yield* stock("2", "Dayton", dayton, [{ n: 4, make: "Ford", model: "Mustang" }]);
        yield* ask("Ford", "Fusion");
        yield* syncYardSnapshots(store);
        expect(countsOf((yield* views(store)).guest.filter((b) => b.model !== "Fusion"))).toEqual(
          before,
        );

        const { matches } = yield* readDecoded(
          store,
          YardSnapshotFormat.indexKey,
          YardSnapshotFormat.decodeIndex,
        );

        expect(Object.keys(matches?.places ?? {})).toHaveLength(4);
        yield* TestClock.adjust("5 minutes");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });

        // No other yard publishes, and the last one still arrives.
        yield* TestClock.adjust("5 minutes");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", yards: 0 });
        expect(yield* views(store)).toEqual(yield* views(null));
        yield* TestClock.adjust("20 minutes");
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
      }),
    ),
  30_000,
);

/** Moves the cars of a model to a yard that ships parts. */
const moveToShippingYard = Effect.fnUntraced(function* (model: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, website_url, updated_at)
    VALUES ('jandj', 'marshallville', 'J and J', 'Marshallville', 'OH', 40.9, -81.7, 'https://yard.example', 0)`;
  yield* sql`UPDATE search.vehicle SET source = 'jandj', location_code = 'marshallville'
    WHERE card->>'model' = ${model}`;
});

/** Runs `work` and returns the SQL it ran. */
const statementsOf = Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
  const statements: string[] = [];
  const outer = yield* Effect.tracer;

  yield* work.pipe(
    Effect.withTracer(
      Tracer.make({
        ...(outer.context ? { context: outer.context } : undefined),
        span: (options) => {
          const span = outer.span(options);
          const end = span.end.bind(span);

          return Object.assign(span, {
            end: (...[at, exit]: Parameters<typeof end>) => {
              statements.push(String(span.attributes.get("db.query.text")));
              end(at, exit);
            },
          });
        },
      }),
    ),
  );

  return statements;
});

/** Runs `work` and counts the searches for cars and for yards that ship. */
const countReads = Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
  const statements = yield* statementsOf(work);

  return {
    cars: statements.filter((text) => text.includes("place_rank")).length,
    shipping: statements.filter((text) => text.includes("v_source")).length,
  };
});

const listOf = (store: SnapshotReader) =>
  readDecoded(store, YardSnapshotFormat.matchesKey, YardSnapshotFormat.decodeMatches);

test(
  "a request posted again after it was cancelled still shows the yards that ship",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* fill;
        yield* moveToShippingYard("Civic");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE bounties.bounty SET status = 'cancelled' WHERE model = 'Civic'`;
        yield* syncYardSnapshots(store);
        yield* ask("Honda", "Civic");
        yield* TestClock.adjust("1 minute");
        yield* syncYardSnapshots(store);

        const { buyer } = yield* views(store);
        expect(
          buyer.find((b) => b.make === "Honda" && b.status === "open")?.shippingYards,
        ).toMatchObject([{ yardName: "J and J" }]);
        expect(buyer).toEqual((yield* views(null)).buyer);
      }),
    ),
  30_000,
);

test(
  "a lost file is written again at the next match, and the status page shows a lost list",
  () =>
    run(
      Effect.gen(function* () {
        const { store, objects } = memorySnapshotStore();
        yield* fill;
        yield* syncYardSnapshots(store);
        const files = (yield* listOf(store)).map(({ places }) => places);
        yield* store.remove(files);

        yield* TestClock.adjust("15 minutes");
        yield* publish("3", "Lima", []);
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", stuck: [] });
        const again = (yield* listOf(store)).map(({ places }) => places);
        expect(again).toHaveLength(files.length);
        expect(again.every((key) => objects.has(key))).toBe(true);

        const health = Effect.flatMap(Clock.currentTimeMillis, (now) =>
          readSnapshotHealth(store, now),
        );

        expect(yield* health).toMatchObject({ status: "healthy", requestMatchesReadable: true });
        yield* store.remove([YardSnapshotFormat.matchesKey]);
        expect(yield* health).toMatchObject({ status: "degraded", requestMatchesReadable: false });
        yield* syncYardSnapshots(store);
        expect(yield* health).toMatchObject({ status: "healthy", requestMatchesReadable: true });
      }),
    ),
  30_000,
);

test(
  "a request that cannot be matched keeps its cars and does not hold up the others",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* fill;
        yield* syncYardSnapshots(store);
        const before = yield* listOf(store);

        yield* TestClock.adjust("15 minutes");
        yield* stock("2", "Dayton", dayton, [{ n: 4, make: "Ford", model: "Mustang" }]);
        yield* sql`ALTER TABLE search.vehicle DISABLE TRIGGER USER`;
        yield* sql`UPDATE search.vehicle SET card = jsonb_set(card::jsonb, '{_geoloc,lat}', '"nowhere"')
          WHERE card->>'model' = 'Civic'`;
        yield* ask("Ford", "Fusion");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ stuck: ["matches"] });

        const counts = (list: typeof before) =>
          Object.fromEntries(list.map(({ target, count }) => [target, count]));

        const after = yield* listOf(store);
        expect(after).toHaveLength(4);
        expect(after.filter((m) => m.target.includes("Civic"))).toEqual(
          before.filter((m) => m.target.includes("Civic")),
        );
        expect(Object.values(counts(after)).sort()).toEqual([0, 0, 1, 3]);

        // Tried again after 10 minutes, though no yard published.
        yield* sql`UPDATE search.vehicle SET card = jsonb_set(card::jsonb, '{_geoloc,lat}', '39.2')
          WHERE card->>'model' = 'Civic'`;
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
        yield* TestClock.adjust("10 minutes");
        expect(yield* syncYardSnapshots(store)).toMatchObject({ status: "published", stuck: [] });
        expect(yield* syncYardSnapshots(store)).toEqual({ status: "current" });
      }),
    ),
  30_000,
);

test(
  "without stored matches a view reads each request's cars once, and the yards that ship only for the buyer",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        yield* fill;

        const board = (
          filter: Parameters<typeof listBountyBoard>[0],
          viewer: typeof buyer | null,
        ) =>
          Effect.flatMap(storedMatches(store), (matches) =>
            countReads(listBountyBoard(filter, viewer, false, matches)),
          );

        expect(yield* board(elkridge, null)).toEqual({ cars: 3, shipping: 0 });
        expect(yield* board({ mine: true }, buyer)).toEqual({ cars: 3, shipping: 2 });
        const matches = yield* storedMatches(store);
        expect(yield* countReads(readNearbyOpenBounties(dayton, null, 50, matches))).toEqual({
          cars: 3,
          shipping: 0,
        });
      }),
    ),
  30_000,
);

test(
  "while yards publish every minute, a request that keeps failing is tried again every 10 minutes",
  () =>
    run(
      Effect.gen(function* () {
        const { store } = memorySnapshotStore();
        const sql = yield* SqlClient.SqlClient;
        yield* fill;
        yield* syncYardSnapshots(store);
        yield* sql`ALTER TABLE search.vehicle DISABLE TRIGGER USER`;
        yield* sql`UPDATE search.vehicle SET card = jsonb_set(card::jsonb, '{_geoloc,lat}', '"nowhere"')
          WHERE card->>'model' = 'Civic'`;
        yield* TestClock.adjust("15 minutes");

        const matchedAt: number[] = [];
        const since = new Set<number | undefined>();

        const minute = Effect.fnUntraced(function* (n: number) {
          yield* publish("3", `Lima ${n}`, []);
          const { cars } = yield* countReads(syncYardSnapshots(store));

          if (cars > 0) matchedAt.push(n);

          const index = yield* readDecoded(
            store,
            YardSnapshotFormat.indexKey,
            YardSnapshotFormat.decodeIndex,
          );

          since.add(index.stuck.find(({ path }) => path === "matches")?.since);
          yield* TestClock.adjust("1 minute");
        });

        for (let n = 0; n < 22; n += 1) yield* minute(n);
        expect(matchedAt).toEqual([0, 10, 20]);
        expect(since.size).toBe(1);
        expect(since.has(undefined)).toBe(false);

        yield* sql`UPDATE search.vehicle SET card = jsonb_set(card::jsonb, '{_geoloc,lat}', '39.2')
          WHERE card->>'model' = 'Civic'`;

        for (let n = 22; n < 32; n += 1) yield* minute(n);
        expect(matchedAt).toEqual([0, 10, 20, 30]);
        expect(since.has(undefined)).toBe(true);
      }),
    ),
  60_000,
);
