import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { projectSearchRows } from "../search/publish.ts";
import { publish, snapshotDatabase } from "../yard-snapshots/fixtures.ts";
import { YardSnapshotFormat } from "../yard-snapshots/format.ts";
import { memorySnapshotStore } from "../yard-snapshots/memory-store.ts";
import { readDecoded, type SnapshotReader } from "../yard-snapshots/reader.ts";
import { syncYardSnapshots } from "../yard-snapshots/sync.ts";
import { readNearbyOpenBounties } from "./nearby.ts";
import { liveMatches, storedMatches } from "./request-matches.ts";
import { listBountyBoard } from "./store.ts";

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
