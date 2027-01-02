import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createVisibility } from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { photoPrefix } from "../photos/donor-photo.ts";
import { listBountyBoard } from "./store.ts";
import { findNearbyBountiesForSavedSearches, readNearbyOpenBounties } from "./nearby.ts";
import { matchOpenBountiesForYard, readOpenBountyCandidates } from "./yard-match.ts";

const PROOF = photoPrefix + "0123456789abcdef".repeat(4);

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createInventory;
  yield* createVisibility;
  yield* createSearch;
  yield* createYardPoints;
  yield* createAuth;
  yield* createBountyBoard;
  yield* addOfferDeliveryMethod;
  yield* createBountyProblems;

  for (const id of ["buyer", "puller", "other"])
    yield* sql`INSERT INTO auth."user"(id, name, email) VALUES (${id}, ${id}, ${id + "@example.invalid"})`;

  yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
    VALUES ('wrenchapart', 'yard', 'Yard', 'Austin', 'Texas', 30.35, -97.7, 1)`;
  yield* sql`INSERT INTO inventory.vehicle(
      vin, source, year, make, model, location_code, location_name, state, state_abbr,
      lat, lng, first_seen_at, last_seen_at
    ) VALUES ('1', 'wrenchapart', 2018, 'BMW', '330i', 'yard', 'Yard', 'Texas', 'TX', 30.35, -97.7, 1, 1)`;
  yield* sql`INSERT INTO search.vehicle(
      vin, search_vin, source, location_code, service, make, make_aliases, year,
      known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
    ) VALUES ('1', '1', 'wrenchapart', 'yard', 'self_service', 'BMW', ARRAY['bmw'], 2018,
      1, 1, 1, true, ARRAY[]::text[], ARRAY[]::text[], to_tsvector('simple', 'BMW 330i'),
      ${JSON.stringify({ objectID: "1", model: "330i", isMissing: false, locationName: "Yard", _geoloc: { lat: 30.35, lng: -97.7 } })}::jsonb)`;

  yield* sql`INSERT INTO bounties.bounty(
      buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
      destination_zip, destination_city, destination_state, destination_lat, destination_lng,
      bounty_cents, platform_fee_cents, status, claimed_by_user_id, claimed_by_name,
      proof_photo_url, proof_notes, shipping_carrier, tracking_number
    ) VALUES
      ('buyer', 'Buyer', 'Shipped', 2016, 2018, 'BMW', '330i', '78701', 'Austin', 'TX', 30.2672, -97.7431,
        10000, 1500, 'shipped', 'puller', 'Puller', ${PROOF}, 'Clean', 'UPS', '1Z999AA10123456784'),
      ('buyer', 'Buyer', 'No state', 2016, 2018, 'BMW', '330i', '78701', NULL, NULL, NULL, NULL,
        10000, 1500, 'open', NULL, NULL, NULL, NULL, NULL, NULL),
      ('buyer', 'Buyer', 'Open', 2016, 2018, 'BMW', '330i', '78701', 'Austin', 'TX', 30.2672, -97.7431,
        10000, 1500, 'open', NULL, NULL, NULL, NULL, NULL, NULL)`;

  yield* sql`INSERT INTO bounties.offer(
      bounty_id, puller_user_id, puller_display_name, offer_cents, shipping_cents, yard_name, eta_days, message
    ) SELECT id, 'puller', 'Puller', 10000, 0, 'Yard', 2, 'Call me on 555 0100'
      FROM bounties.bounty WHERE part_name = 'Open'`;
});

const readAs = (id: string | null, origin?: { readonly lat: number; readonly lng: number }) =>
  listBountyBoard({ status: "all", ...origin }, id === null ? null : { id, displayName: id }).pipe(
    Effect.map(
      ({ bounties }) =>
        (part: string) =>
          bounties.find((b) => b.partName === part),
    ),
  );

const partNames = (filter: Parameters<typeof listBountyBoard>[0]) =>
  listBountyBoard(filter, null).pipe(Effect.map(({ bounties }) => bounties.map((b) => b.partName)));

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.runPromise(seed.pipe(Effect.andThen(effect), Effect.provide(PgliteClient.layer({}))));

test("only the buyer and the accepted puller read delivery details", async () => {
  await run(
    Effect.gen(function* () {
      for (const id of ["buyer", "puller"])
        expect((yield* readAs(id))("Shipped")).toMatchObject({
          destinationZip: "78701",
          destinationCity: "Austin",
          proofPhotoUrl: PROOF,
          proofNotes: "Clean",
          shippingCarrier: "UPS",
          trackingNumber: "1Z999AA10123456784",
        });

      for (const id of [null, "other"]) {
        const read = yield* readAs(id);
        expect(read("Shipped")).toMatchObject({
          destinationZip: "",
          destinationCity: "Austin",
          destinationState: "TX",
          proofPhotoUrl: null,
          proofNotes: null,
          shippingCarrier: null,
          trackingNumber: null,
        });
        expect(read("No state")).toMatchObject({ destinationZip: "787xx", destinationState: null });
        expect(JSON.stringify([read("Shipped"), read("No state"), read("Open")])).not.toContain(
          "78701",
        );
      }

      // Having made an offer does not make a puller part of the bounty.
      expect((yield* readAs("puller"))("Open")?.destinationZip).toBe("");
    }),
  );
}, 30_000);

test("an offer is read by the buyer and its author only, and counted for everyone", async () => {
  await run(
    Effect.gen(function* () {
      for (const id of ["buyer", "puller"])
        expect((yield* readAs(id))("Open")).toMatchObject({
          offerCount: 1,
          offers: [{ offerCents: 10_000, message: "Call me on 555 0100" }],
        });

      for (const id of ["other", null])
        expect((yield* readAs(id))("Open")).toMatchObject({ offerCount: 1, offers: [] });
    }),
  );
}, 30_000);

test("public names come from the account, never from a stored or typed email", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const names = Effect.gen(function* () {
        const read = yield* readAs("buyer");

        return [
          read("Shipped")?.buyerDisplayName,
          read("Shipped")?.claimedByName,
          read("Open")?.offers[0]?.pullerDisplayName,
        ];
      });

      yield* sql`UPDATE auth."user" SET name = 'Sam Lee Puller' WHERE id = 'puller'`;
      expect(yield* names).toEqual(["buyer", "Sam L.", "Sam L."]);

      // Rows written earlier can hold the start of an email address.
      yield* sql`UPDATE bounties.bounty SET buyer_display_name = 'rob.smith', claimed_by_name = 'sam.p'`;
      yield* sql`UPDATE bounties.offer SET puller_display_name = 'sam.p'`;
      yield* sql`UPDATE auth."user" SET name = ' ' WHERE id = 'buyer'`;
      yield* sql`UPDATE auth."user" SET name = 'sam.p@example.invalid' WHERE id = 'puller'`;
      expect(yield* names).toEqual(["Buyer", "Puller", "Puller"]);
    }),
  );
}, 30_000);

test("distances shown to others do not locate the destination", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const donorMiles = (read: Effect.Success<ReturnType<typeof readAs>>) =>
        read("Shipped")?.matchingDonors[0]?.distanceMiles;

      expect(donorMiles(yield* readAs("buyer"))).toBe(6);
      expect(donorMiles(yield* readAs(null))).toBeNull();

      // Two buyers in the same half-degree square look the same from anywhere.
      const probes = [
        { lat: 30, lng: -97 },
        { lat: 31, lng: -99 },
        { lat: 29.5, lng: -98.2 },
      ];

      const seen = Effect.gen(function* () {
        const board = [];

        for (const origin of probes)
          board.push((yield* readAs(null, origin))("Shipped")?.distanceMiles);

        return { board, open: (yield* readOpenBountyCandidates).map((b) => b.destinationLat) };
      });

      // Cars would otherwise be the closest thing to every probe.
      yield* sql`DELETE FROM search.vehicle`;
      const before = yield* seen;
      yield* sql`UPDATE bounties.bounty SET destination_lat = 30.40, destination_lng = -97.60
        WHERE destination_lat IS NOT NULL`;
      expect(yield* seen).toEqual(before);
      expect(before.board).not.toContain(null);
    }),
  );
}, 30_000);

test("a linked bounty is on the board whatever the filters leave out", async () => {
  await run(
    Effect.gen(function* () {
      const id = (yield* readAs(null))("Shipped")?.id;
      const far = { lat: 47.6, lng: -122.3, radiusMiles: 25 };

      expect(yield* partNames({ status: "open" })).not.toContain("Shipped");
      expect(yield* partNames({ status: "open", bounty: id })).toEqual(
        expect.arrayContaining(["Shipped", "Open", "No state"]),
      );
      expect(yield* partNames({ status: "open", make: "Ford", bounty: id })).toEqual(["Shipped"]);
      expect(yield* partNames({ status: "open", ...far, bounty: id })).toEqual(["Shipped"]);
    }),
  );
}, 30_000);

test("a puller finds a bounty just across the state line by distance", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const covingtonKy = { lat: 39.0837, lng: -84.5086 };

      yield* sql`UPDATE bounties.bounty SET destination_zip = '45202', destination_city = 'Cincinnati',
        destination_state = 'OH', destination_lat = 39.1031, destination_lng = -84.512
        WHERE part_name = 'Open'`;

      const near = { status: "open", ...covingtonKy, radiusMiles: 25 } as const;
      expect(yield* partNames(near)).toEqual(["Open"]);
      expect(yield* partNames({ ...near, state: "KY" })).toEqual([]);
      expect((yield* readNearbyOpenBounties(covingtonKy, "41011", 25)).count).toBe(1);
      expect((yield* readAs(null, covingtonKy))("Open")).toMatchObject({
        destinationCity: "Cincinnati",
        destinationState: "OH",
        destinationZip: "",
      });
    }),
  );
}, 30_000);

test("a distance filter keeps a bounty in range whose rough point is not", async () => {
  await run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const origin = { lat: 30.0, lng: -97.91 };
      const near = { status: "open", ...origin, radiusMiles: 25 } as const;

      // Only the destination can match.
      yield* sql`DELETE FROM search.vehicle`;

      const moveTo = (lat: number, lng: number) =>
        sql`UPDATE bounties.bounty SET destination_lat = ${lat}, destination_lng = ${lng}
          WHERE part_name = 'Open'`;

      const found = Effect.gen(function* () {
        const saved = yield* findNearbyBountiesForSavedSearches("other", [
          {
            id: "s-1",
            name: "Near me",
            query: "",
            filters: { near: { ...origin, radiusMiles: 25 } },
            emailAlertsEnabled: false,
            discordAlertsEnabled: false,
          },
        ]);

        const yard = matchOpenBountiesForYard(origin, [], yield* readOpenBountyCandidates);

        return {
          board: yield* partNames(near),
          nearby:
            (yield* readNearbyOpenBounties(origin, null, 25)).topBounty?.distanceMiles ?? null,
          saved: saved.map((bounty) => bounty.distanceMiles),
          yard: yard.map((bounty) => bounty.partName),
        };
      });

      // 20 miles away, and 35 miles from its rough point.
      yield* moveTo(30.26, -97.76);
      expect(yield* found).toEqual({ board: ["Open"], nearby: 35, saved: [35], yard: ["Open"] });

      // About 100 miles away.
      yield* moveTo(31.5, -98.5);
      expect(yield* found).toEqual({ board: [], nearby: null, saved: [], yard: [] });

      // The buyer's own view measures to the exact point, so it needs no allowance.
      yield* moveTo(30.5, -98);
      const own = yield* listBountyBoard(near, { id: "buyer", displayName: "Buyer" });
      expect(own.bounties).toEqual([]);
    }),
  );
}, 30_000);

test("a yard page keeps a buyer within 50 miles whose rough point is further", () => {
  const bounty = {
    id: "b-1",
    partName: "Mirror",
    yearMin: 2016,
    yearMax: 2018,
    make: "BMW",
    model: "330i",
    destinationLat: 30.5,
    destinationLng: -98,
    bountyCents: 10_000,
    platformFeeCents: 1500,
    pullerPayoutCents: 8500,
    shippingCents: 0,
  };

  // One degree of latitude is 69 miles.
  expect(matchOpenBountiesForYard({ lat: 29.5, lng: -98 }, [], [bounty])).toHaveLength(1);
  expect(matchOpenBountiesForYard({ lat: 29.3, lng: -98 }, [], [bounty])).toHaveLength(0);
});
