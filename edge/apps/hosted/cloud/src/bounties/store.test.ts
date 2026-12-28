import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { BountyCommand } from "@junkyard-index/hosted-cloud-web/bounties";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { markEscrowFunded } from "./escrow-store.ts";
import { photoPrefix } from "../photos/donor-photo.ts";
import { canUploadProofPhoto, listBountyBoard, mutateBounty, type ZipGeoLookup } from "./store.ts";

const stubZip: ZipGeoLookup = (zip) =>
  Effect.succeed(
    zip === "78701"
      ? { city: "Austin", stateAbbr: "TX", lat: 30.2672, lng: -97.7431 }
      : { city: "Dallas", stateAbbr: "TX", lat: 32.7767, lng: -96.797 },
  );

// The URL the proof photo upload returns.
const sampleProof = photoPrefix + "0123456789abcdef".repeat(4);

test("proof of pull accepts the URL its photo upload returns, and no other host or path", () => {
  const accepts = (proofPhotoUrl: string) =>
    Schema.is(BountyCommand)({
      action: "submit_proof",
      bountyId: "550e8400-e29b-41d4-a716-446655440000",
      proofPhotoUrl,
    });

  expect(accepts(sampleProof)).toBe(true);
  expect(accepts("https://evil.example" + sampleProof)).toBe(false);
  expect(accepts(sampleProof + "/../x")).toBe(false);
  expect(accepts(photoPrefix + "short")).toBe(false);
});

test("full bounty lifecycle matches live donor vehicles and enforces role state machine", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createSearch;
      yield* createAuth;
      yield* createBountyBoard;

      yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
        VALUES
          ('buyer-1', 'Rob Buyer', 'rob@example.invalid', true, now(), now()),
          ('puller-1', 'Sam Puller', 'sam@example.invalid', true, now(), now())`;

      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('wrenchapart', 'austin', 'Wrench-A-Part Austin', 'Austin', 'Texas', 30.35, -97.70, 1000)`;

      yield* sql`INSERT INTO inventory.vehicle(
        vin, source, year, make, model, location_code, location_name, state, state_abbr,
        lat, lng, first_seen_at, last_seen_at
      ) VALUES (
        'WBA8B9G56JNU12345', 'wrenchapart', 2018, 'BMW', '330i', 'austin',
        'Wrench-A-Part Austin', 'Texas', 'TX', 30.35, -97.70, 1000, 1000
      )`;

      yield* sql`INSERT INTO search.vehicle(
        vin, search_vin, source, location_code, service, make, make_aliases, year, color,
        known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
      ) VALUES (
        'WBA8B9G56JNU12345', 'WBA8B9G56JNU12345', 'wrenchapart', 'austin', 'self_service',
        'BMW', ARRAY['bmw'], 2018, 'Black', 1, 1790000000, 1790000000, true,
        ARRAY[]::text[], ARRAY['bmw', '330i'], to_tsvector('simple', 'BMW 330i'),
        ${JSON.stringify({
          objectID: "WBA8B9G56JNU12345",
          vin: "WBA8B9G56JNU12345",
          year: 2018,
          make: "BMW",
          model: "330i",
          trim: "M Sport",
          locationName: "Wrench-A-Part Austin",
          locationCity: "Austin",
          stateAbbr: "TX",
          row: "14",
          section: "Euro",
          isMissing: false,
          _geoloc: { lat: 30.35, lng: -97.7 },
          arrivalDate: { kind: "yard", date: "2026-12-20T00:00:00.000Z" },
          imageUrl: null,
        })}::jsonb
      )`;

      yield* sql`INSERT INTO search.facet_count(source, location_code, service, make, make_aliases, year, color, vehicles)
        VALUES ('wrenchapart', 'austin', 'self_service', 'BMW', ARRAY['bmw'], 2018, 'Black', 1)`;

      yield* mutateBounty(
        "puller-1",
        "Sam Puller",
        {
          action: "save_puller_profile",
          displayName: "Sam Puller",
          homeZip: "78701",
          metroArea: "Austin, TX",
          frequentYards: "Wrench-A-Part Austin",
          canShip: true,
          specialties: "German headlights and ECUs",
        },
        stubZip,
      );

      const created = yield* mutateBounty(
        "buyer-1",
        "Rob Buyer",
        {
          action: "create_bounty",
          partName: "Driver side adaptive LED headlight",
          partNumber: "63117419633",
          yearMin: 2016,
          yearMax: 2018,
          make: "BMW",
          model: "330i",
          destinationZip: "78701",
          deliveryPreference: "ship_to_me",
          bountyCents: 25_000,
          shippingCents: 3_500,
        },
        stubZip,
      );

      expect(created.status).toBe("open");

      // 3. Public board lists the bounty with LIVE matching donor vehicle and distance!
      const publicBoard = yield* listBountyBoard(
        { status: "open", lat: 30.2672, lng: -97.7431, radiusMiles: 50 },
        null,
      );

      expect(publicBoard.counts.open).toBe(1);
      expect(publicBoard.counts.totalVehiclesIndexed).toBe(1);
      expect(publicBoard.bounties).toHaveLength(1);
      const [first] = publicBoard.bounties;
      expect(first?.matchingDonorCount).toBe(1);
      expect(first?.matchingDonors[0]).toMatchObject({
        vin: "WBA8B9G56JNU12345",
        locationName: "Wrench-A-Part Austin",
        row: "14",
      });
      expect(first?.matchingDonors[0]?.distanceMiles).toBeLessThan(15);

      // 4. Buyer cannot submit an offer on their own bounty.
      const selfOffer = yield* mutateBounty("buyer-1", "Rob Buyer", {
        action: "submit_offer",
        bountyId: created.id,
        offerCents: 22_000,
        shippingCents: 3_000,
        yardName: "Wrench-A-Part Austin",
        etaDays: 2,
      }).pipe(Effect.flip);

      expect(selfOffer.status).toBe(403);

      // 5. Puller submits an offer; buyer accepts it.
      const offerOutcome = yield* mutateBounty("puller-1", "Sam Puller", {
        action: "submit_offer",
        bountyId: created.id,
        offerCents: 24_000,
        shippingCents: 3_500,
        yardName: "Wrench-A-Part Austin",
        etaDays: 2,
        message: "Heading there Saturday morning.",
      });

      expect(offerOutcome.notifyUserId).toBe("buyer-1");

      const buyerView = yield* listBountyBoard(
        { status: "open" },
        { id: "buyer-1", displayName: "Rob Buyer" },
      );

      const offerId = buyerView.bounties[0]?.offers[0]?.id;
      expect(offerId).toBeDefined();

      if (!offerId) return;

      const accepted = yield* mutateBounty("buyer-1", "Rob Buyer", {
        action: "accept_offer",
        bountyId: created.id,
        offerId,
      });

      expect(accepted.status).toBe("claimed");
      expect(accepted.notifyUserId).toBe("puller-1");

      expect(yield* canUploadProofPhoto("puller-1", created.id)).toBe(false);
      yield* markEscrowFunded(created.id, "pi_test_lifecycle");

      // 6. Proof upload authorization & state transitions: claimed -> pulled -> shipped -> completed.
      expect(yield* canUploadProofPhoto("puller-1", created.id)).toBe(true);
      expect(yield* canUploadProofPhoto("buyer-1", created.id)).toBe(false);

      const pulled = yield* mutateBounty("puller-1", "Sam Puller", {
        action: "submit_proof",
        bountyId: created.id,
        proofPhotoUrl: sampleProof,
        proofNotes: "Clean lens, all tabs intact.",
      });

      expect(pulled.status).toBe("pulled");

      const shipped = yield* mutateBounty("puller-1", "Sam Puller", {
        action: "submit_tracking",
        bountyId: created.id,
        shippingCarrier: "UPS",
        trackingNumber: "1Z999AA10123456784",
      });

      expect(shipped.status).toBe("shipped");

      const completed = yield* mutateBounty("buyer-1", "Rob Buyer", {
        action: "confirm_delivery",
        bountyId: created.id,
      });

      expect(completed.status).toBe("completed");
      expect(completed.notifyUserId).toBe("puller-1");

      const finalBoard = yield* listBountyBoard(
        { status: "completed" },
        { id: "puller-1", displayName: "Sam Puller" },
      );

      expect(finalBoard.counts.completed).toBe(1);
      expect(finalBoard.viewer.kind).toBe("account");

      if (finalBoard.viewer.kind === "account")
        expect(finalBoard.viewer.pullerProfile?.metroArea).toBe("Austin, TX");
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);

test("the board matches hyphenated codes, make nicknames, and trims through shared search", async () => {
  const counts = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createSearch;
      yield* createAuth;
      yield* createBountyBoard;
      yield* sql`INSERT INTO auth."user"(id, name, email) VALUES ('buyer', 'Buyer', 'buyer@example.invalid')`;
      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES ('wrenchapart', 'yard', 'Yard', 'Austin', 'Texas', 30, -97, 1)`;

      for (const [vin, make, model, trim, tokens] of [
        ["1", "Ford", "F-150", "XLT", ["ford", "f-150", "f", "150", "xlt"]],
        ["2", "Ford", "F-250", null, ["ford", "f-250", "f", "250"]],
        ["3", "GMC", "Sierra 1500", "SLE", ["gmc", "sierra 1500", "sierra", "1500", "sle"]],
        ["4", "GMC", "SIERRA350", null, ["gmc", "sierra350"]],
        [
          "5",
          "Mercedes-Benz",
          "C-Class",
          "C230",
          ["mercedes-benz", "mercedes", "benz", "c-class", "c", "class", "c230"],
        ],
        ["6", "Chevrolet", "Malibu", "LT", ["chevrolet", "malibu", "lt"]],
      ] as const) {
        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, trim, location_code, location_name, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at
          ) VALUES (${vin}, 'wrenchapart', 2005, ${make}, ${model}, ${trim}, 'yard', 'Yard', 'Texas', 'TX', 30, -97, 1, 1)`;
        yield* sql`INSERT INTO search.vehicle(
            vin, search_vin, source, location_code, service, make, make_aliases, year,
            known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
          ) VALUES (${vin}, ${vin}, 'wrenchapart', 'yard', 'self_service', ${make}, ARRAY[${make.toLowerCase()}], 2005,
            1, 1, 1, true, ARRAY[]::text[], ${tokens}, to_tsvector('simple', ${`${make} ${model}`}),
            ${JSON.stringify({ objectID: vin, model, trim, isMissing: false })}::jsonb)`;
      }

      for (const [make, model] of [
        ["Ford", "F150"],
        ["GMC", "Sierra 1500"],
        ["Mercedes", "C230"],
        ["Chevy", "Malibu LT"],
        ["Ford", "Mustang"],
      ] as const)
        yield* sql`INSERT INTO bounties.bounty(
            buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
            destination_zip, bounty_cents, platform_fee_cents
          ) VALUES ('buyer', 'Buyer', ${model}, 2004, 2006, ${make}, ${model}, '78701', 10000, 1500)`;

      const board = yield* listBountyBoard({ status: "open" }, null);

      return Object.fromEntries(board.bounties.map((b) => [b.partName, b.matchingDonorCount]));
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );

  expect(counts).toEqual({
    F150: 1,
    "Sierra 1500": 1,
    C230: 1,
    "Malibu LT": 1,
    Mustang: 0,
  });
});

test("a bounty posted twice with one request id is created once, for its own buyer", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createSearch;
      yield* createAuth;
      yield* createBountyBoard;

      for (const id of ["buyer", "other"])
        yield* sql`INSERT INTO auth."user"(id, name, email) VALUES (${id}, ${id}, ${id + "@example.invalid"})`;

      const post = (userId: string, requestId?: string) =>
        mutateBounty(
          userId,
          userId,
          {
            action: "create_bounty",
            ...(requestId ? { requestId } : undefined),
            partName: "Headlight",
            yearMin: 2016,
            yearMax: 2018,
            make: "BMW",
            model: "330i",
            destinationZip: "78701",
            deliveryPreference: "ship_to_me",
            bountyCents: 25_000,
            shippingCents: 0,
          },
          stubZip,
        );

      const requestId = "550e8400-e29b-41d4-a716-446655440000";
      expect((yield* post("buyer", requestId)).id).toBe(requestId);
      expect((yield* post("buyer", requestId)).id).toBe(requestId);
      expect(yield* post("other", requestId).pipe(Effect.flip)).toMatchObject({ status: 409 });
      yield* post("buyer");
      expect(yield* sql`SELECT count(*)::int AS n FROM bounties.bounty`).toEqual([{ n: 2 }]);
    }).pipe(Effect.provide(PgliteClient.layer())),
  );
}, 30_000);
