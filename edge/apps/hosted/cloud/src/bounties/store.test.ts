import { expect, test } from "bun:test";
import { PgliteClient } from "@effect/sql-pglite";
import { BountyCommand, type OfferTerms } from "@junkyard-index/hosted-cloud-web/bounties";
import { PublishedVehicle, type VinDecode } from "@junkyard-index/inventory/published-vehicle";
import { vehicleSelection } from "@junkyard-index/search";
import { createYardPoints } from "@junkyard-index/search/yard-point";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { addOfferDeliveryMethod } from "../migrations/bounty-offer-delivery-method.ts";
import { createBountyProblems } from "../migrations/bounty-problem.ts";
import { createVisibility } from "../search-visibility-fixtures.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { markEscrowFunded } from "./escrow-store.ts";
import { photoPrefix } from "../photos/donor-photo.ts";
import { indexRecord } from "../search/index-record.ts";
import {
  canUploadProofPhoto,
  listBountyBoard,
  mutateBounty,
  readPublicBountyOgById,
  type ZipGeoLookup,
} from "./store.ts";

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
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;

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
        seenOffer: { offerCents: 24_000, shippingCents: 3_500, deliveryMethod: "ship", etaDays: 2 },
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

test("an offer the puller edited is accepted only on the terms the buyer saw", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES ('buyer-1', 'Rob Buyer', 'rob@example.invalid', true, now(), now()),
          ('puller-1', 'Sam Puller', 'sam@example.invalid', true, now(), now())`;

      const { id: bountyId } = yield* mutateBounty(
        "buyer-1",
        "Rob B.",
        {
          action: "create_bounty",
          partName: "Headlight",
          yearMin: 2016,
          yearMax: 2018,
          make: "BMW",
          model: "330i",
          destinationZip: "78701",
          deliveryPreference: "either",
          bountyCents: 12_000,
          shippingCents: 2500,
        },
        () => Effect.succeed(null),
      );

      const seen = {
        offerCents: 12_000,
        shippingCents: 2500,
        deliveryMethod: "ship",
        etaDays: 2,
      } as const;

      const offer = Effect.fnUntraced(function* (terms: OfferTerms) {
        yield* mutateBounty("puller-1", "Sam P.", {
          action: "submit_offer",
          bountyId,
          yardName: "Test Yard",
          ...terms,
        });

        const [row] = yield* sql<{ id: string }>`SELECT id::text AS id FROM bounties.offer`;

        return row?.id ?? "";
      });

      const accept = (offerId: string, seenOffer?: OfferTerms) =>
        mutateBounty("buyer-1", "Rob B.", {
          action: "accept_offer",
          bountyId,
          offerId,
          seenOffer,
        });

      const offerId = yield* offer(seen);

      for (const edited of [
        { ...seen, offerCents: 40_000 },
        { ...seen, shippingCents: 9000 },
        { ...seen, etaDays: 20 },
        { ...seen, deliveryMethod: "pickup", shippingCents: 0 },
      ] as const) {
        expect(yield* offer(edited)).toBe(offerId);

        expect(yield* accept(offerId, seen).pipe(Effect.flip)).toMatchObject({
          status: 409,
          message: expect.stringContaining("The puller just changed this offer"),
        });
      }

      // A page from before the release says nothing about what it showed.
      expect(yield* accept(offerId).pipe(Effect.flip)).toMatchObject({
        status: 409,
        message: expect.stringContaining("Refresh it"),
      });

      expect(yield* sql`SELECT status, bounty_cents FROM bounties.bounty`).toEqual([
        { status: "open", bounty_cents: 12_000 },
      ]);

      const latest = { ...seen, offerCents: 15_000 };
      yield* offer(latest);
      yield* accept(offerId, latest);

      expect(
        yield* sql`SELECT status, bounty_cents, shipping_cents, platform_fee_cents
          FROM bounties.bounty`,
      ).toEqual([
        { status: "claimed", bounty_cents: 15_000, shipping_cents: 2500, platform_fee_cents: 2250 },
      ]);
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});

test("the board matches hyphenated codes, make nicknames, and trims through shared search", async () => {
  const counts = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;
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
            ${JSON.stringify({ objectID: vin, model, trim, isMissing: false, _geoloc: { lat: 30.35, lng: -97.7 } })}::jsonb)`;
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
}, 30_000);

test("a bounty posted twice with one request id is created once, for its own buyer", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;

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

test("one account posts at most five open requests and ten a day, and the same form counts once", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`INSERT INTO auth."user" (id, name, email, email_verified, created_at, updated_at)
        VALUES ('buyer-1', 'Rob Buyer', 'rob@example.invalid', true, now(), now()),
          ('buyer-2', 'Pat Buyer', 'pat@example.invalid', true, now(), now())`;

      const post = (requestId: string = crypto.randomUUID(), userId = "buyer-1") =>
        mutateBounty(
          userId,
          "Rob B.",
          {
            action: "create_bounty",
            requestId,
            partName: "Headlight",
            yearMin: 2016,
            yearMax: 2018,
            make: "BMW",
            model: "330i",
            destinationZip: "78701",
            deliveryPreference: "ship_to_me",
            bountyCents: 12_000,
            shippingCents: 0,
          },
          () => Effect.succeed(null),
        );

      const refused = (text: string) => ({
        status: 409,
        message: expect.stringContaining(text),
      });

      const ids = yield* Effect.forEach([1, 2, 3, 4, 5], () => post());
      expect(yield* post().pipe(Effect.flip)).toMatchObject(refused("5 open requests at once"));

      // A form sent again after a lost answer is not another request, and nobody else is affected.
      expect(yield* post(ids[0]?.id)).toMatchObject({ status: "open" });
      expect(yield* post(crypto.randomUUID(), "buyer-2")).toMatchObject({ status: "open" });

      // Cancelling makes room, but not for more than ten a day.
      for (let posted = 5; posted < 10; posted += 1) {
        yield* sql`UPDATE bounties.bounty SET status = 'cancelled'
          WHERE buyer_user_id = 'buyer-1' AND status = 'open'`;
        yield* post();
      }

      expect(yield* post().pipe(Effect.flip)).toMatchObject(refused("10 requests in 24 hours"));

      // At both limits, cancelling would not help, so nobody is told to.
      yield* sql`UPDATE bounties.bounty SET status = 'open' WHERE buyer_user_id = 'buyer-1'`;
      expect(yield* post().pipe(Effect.flip)).toMatchObject(refused("10 requests in 24 hours"));

      yield* sql`UPDATE bounties.bounty SET status = 'cancelled',
        created_at = created_at - interval '25 hours'`;
      expect(yield* post()).toMatchObject({ status: "open" });
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
});

test("VIN-settled shortened/family models match both normal search and bounty donor selection while preserving sourceModel", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createInventory;
      yield* createVisibility;
      yield* createSearch;
      yield* createYardPoints;
      yield* createAuth;
      yield* createBountyBoard;
      yield* addOfferDeliveryMethod;
      yield* createBountyProblems;

      yield* sql`INSERT INTO auth."user"(id, name, email) VALUES ('buyer', 'Buyer', 'buyer@example.invalid')`;
      yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
        VALUES
          ('autorecycler', 'stockbridge', 'Ez Pull N Pay Stockbridge', 'Stockbridge', 'Georgia', 33.54, -84.23, 1),
          ('pratt', 'hoxie', 'Pratts Auto', 'Hoxie', 'Arkansas', 36.05, -90.97, 1)`;

      const markDecode: typeof VinDecode.Type = {
        make: "Lincoln",
        model: "Mark",
        year: 1998,
        series: "VIII",
        trim: "Base",
      };

      const vehicles = [
        {
          vin: "1LNFM91V7WY634229",
          source: "autorecycler" as const,
          code: "stockbridge",
          name: "Ez Pull N Pay Stockbridge",
          city: "Stockbridge",
          state: "Georgia",
          stateAbbr: "GA",
          lat: 33.54,
          lng: -84.23,
          yardModel: "Mark",
        },
        {
          vin: "1LNFM91V6WY677279",
          source: "pratt" as const,
          code: "hoxie",
          name: "Pratts Auto",
          city: "Hoxie",
          state: "Arkansas",
          stateAbbr: "AR",
          lat: 36.05,
          lng: -90.97,
          yardModel: "MARK SERIES",
        },
      ] as const;

      for (const item of vehicles) {
        const pattern = PublishedVehicle.pattern(item.vin, 1998);
        expect(pattern).not.toBeNull();
        const decodes = new Map([[pattern ?? "", markDecode]]);

        const identity = PublishedVehicle.resolve(
          {
            vin: item.vin,
            year: 1998,
            make: "Lincoln",
            model: item.yardModel,
            source: item.source,
            locationName: item.name,
            locationCity: item.city,
            detailsUrl: null,
            trim: null,
            engine: null,
          },
          { indexVersion: 12, storedSourceMake: null, decodes },
        );

        expect(identity.model).toBe("Mark VIII");
        expect(identity.sourceModel).toBe(item.yardModel);

        const rec = indexRecord(
          {
            vin: item.vin,
            source: item.source,
            year: 1998,
            make: identity.make,
            model: identity.model,
            source_make: identity.sourceMake,
            source_model: identity.sourceModel,
            color: "White",
            stock_number: null,
            image_url: null,
            available_date: "2026-12-20T00:00:00.000Z",
            location_code: item.code,
            location_name: identity.locationName,
            location_city: item.city,
            state: item.state,
            state_abbr: item.stateAbbr,
            lat: item.lat,
            lng: item.lng,
            section: null,
            row: null,
            space: null,
            details_url: null,
            parts_url: null,
            prices_url: null,
            engine: identity.engine,
            trim: identity.trim,
            transmission: identity.transmission,
            drive_type: identity.driveType,
            first_seen_at: 1790000000000,
            first_sighting: "arrival",
            missing_since_at: null,
            missing_run_count: 0,
            observed_arrival_at: null,
          },
          {
            source: item.source,
            code: item.code,
            name: item.name,
            city: item.city,
            operator: null,
          },
        );

        expect(rec.search_tokens).toContain("viii");
        expect(rec.card.sourceModel).toBe(item.yardModel);

        yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, trim, color,
            location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${item.vin}, ${item.source}, 1998, ${identity.make}, ${identity.model},
            ${identity.sourceMake}, ${identity.sourceModel}, ${identity.trim}, 'White',
            ${item.code}, ${identity.locationName}, ${item.city}, ${item.state}, ${item.stateAbbr},
            ${item.lat}, ${item.lng}, 1790000000000, 1790000000000
          )`;

        yield* sql`INSERT INTO search.vehicle(
            vin, search_vin, source, location_code, service, make, make_aliases, year, color,
            known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
          ) VALUES (
            ${rec.vin}, ${rec.search_vin}, ${rec.source}, ${rec.location_code}, ${rec.service},
            ${rec.make}, ${rec.make_aliases}, ${rec.year}, ${rec.color}, ${rec.known},
            ${rec.arrival_ts}, ${rec.first_seen}, ${rec.alert_eligible}, ${rec.vin_tokens},
            ${rec.search_tokens}, to_tsvector('simple', ${rec.words}), ${JSON.stringify(rec.card)}::jsonb
          )`;
      }

      // Normal search for 'lincoln & mark & viii' matches both settled vehicles
      const viiiSearch = yield* vehicleSelection({
        terms: ["lincoln", "mark", "viii"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: 1993,
        maximumYear: 1998,
        page: 0,
        hitsPerPage: 20,
      });

      const viiiHits = yield* sql<{
        vin: string;
      }>`SELECT vin FROM search.vehicle ${viiiSearch.where} ORDER BY vin`;

      expect(viiiHits.map((r) => r.vin)).toEqual(["1LNFM91V6WY677279", "1LNFM91V7WY634229"]);

      // Searching by the yard's own wording ('mark & series') still matches Pratt's via sourceModel
      const seriesSearch = yield* vehicleSelection({
        terms: ["lincoln", "mark", "series"],
        makes: [],
        models: [],
        yardNames: [],
        service: null,
        earliestArrival: null,
        minimumYear: 1993,
        maximumYear: 1998,
        page: 0,
        hitsPerPage: 20,
      });

      const seriesHits = yield* sql<{
        vin: string;
      }>`SELECT vin FROM search.vehicle ${seriesSearch.where}`;

      expect(seriesHits.map((r) => r.vin)).toEqual(["1LNFM91V6WY677279"]);

      // Bounty donor matching for 1993-1998 Lincoln Mark VIII matches both vehicles
      yield* sql`INSERT INTO bounties.bounty(
          buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
          destination_zip, bounty_cents, platform_fee_cents
        ) VALUES ('buyer', 'Buyer', 'HID Headlight', 1993, 1998, 'Lincoln', 'Mark VIII', '78701', 20000, 3000)`;

      const board = yield* listBountyBoard({ status: "open" }, null);
      expect(board.bounties[0]?.matchingDonorCount).toBe(2);

      // Spaced letter+number and number+letter bounty targets match joined donor vehicles,
      // and board text search finds bounties regardless of spaced vs joined spelling.
      for (const donor of [
        { vin: "JT8BD68S010123456", year: 2001, make: "Lexus", model: "IS300", trim: "300" },
        { vin: "WBAPH5C59BA123456", year: 2011, make: "BMW", model: "328i", trim: null },
      ] as const) {
        const rec = indexRecord(
          {
            vin: donor.vin,
            source: "autorecycler",
            year: donor.year,
            make: donor.make,
            model: donor.model,
            source_make: donor.make,
            source_model: donor.model,
            color: "Silver",
            stock_number: null,
            image_url: null,
            available_date: null,
            location_code: "stockbridge",
            location_name: "Ez Pull N Pay Stockbridge",
            location_city: "Stockbridge",
            state: "Georgia",
            state_abbr: "GA",
            lat: 33.54,
            lng: -84.23,
            section: null,
            row: null,
            space: null,
            details_url: null,
            parts_url: null,
            prices_url: null,
            engine: null,
            trim: donor.trim,
            transmission: null,
            drive_type: null,
            first_seen_at: 1790000000000,
            first_sighting: "arrival",
            missing_since_at: null,
            missing_run_count: 0,
            observed_arrival_at: null,
          },
          {
            source: "autorecycler",
            code: "stockbridge",
            name: "Ez Pull N Pay Stockbridge",
            city: "Stockbridge",
            operator: null,
          },
        );

        yield* sql`INSERT INTO inventory.vehicle(
          vin, source, year, make, model, source_make, source_model, trim, color,
          location_code, location_name, location_city, state, state_abbr,
          lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          ${donor.vin}, 'autorecycler', ${donor.year}, ${donor.make}, ${donor.model},
          ${donor.make}, ${donor.model}, ${donor.trim}, 'Silver',
          'stockbridge', 'Ez Pull N Pay Stockbridge', 'Stockbridge', 'Georgia', 'GA',
          33.54, -84.23, 1790000000000, 1790000000000
        )`;

        yield* sql`INSERT INTO search.vehicle(
          vin, search_vin, source, location_code, service, make, make_aliases, year, color,
          known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
        ) VALUES (
          ${rec.vin}, ${rec.search_vin}, ${rec.source}, ${rec.location_code}, ${rec.service},
          ${rec.make}, ${rec.make_aliases}, ${rec.year}, ${rec.color}, ${rec.known},
          ${rec.arrival_ts}, ${rec.first_seen}, ${rec.alert_eligible}, ${rec.vin_tokens},
          ${rec.search_tokens}, to_tsvector('simple', ${rec.words}), ${JSON.stringify(rec.card)}::jsonb
        )`;
      }

      yield* sql`INSERT INTO bounties.bounty(
        buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
        destination_zip, bounty_cents, platform_fee_cents
      ) VALUES
        ('buyer', 'Buyer', 'Tail light', 2001, 2005, 'Lexus', 'IS 300', '78701', 10000, 1500),
        ('buyer', 'Buyer', 'Headlight', 2009, 2012, 'BMW', '328 i', '78701', 12000, 1800)`;

      const is300Board = yield* listBountyBoard({ status: "open", q: "is300" }, null);
      expect(is300Board.bounties).toHaveLength(1);
      expect(is300Board.bounties[0]?.model).toBe("IS 300");
      expect(is300Board.bounties[0]?.matchingDonorCount).toBe(1);

      const bmwBoard = yield* listBountyBoard({ status: "open", q: "328i" }, null);
      expect(bmwBoard.bounties).toHaveLength(1);
      expect(bmwBoard.bounties[0]?.model).toBe("328 i");
      expect(bmwBoard.bounties[0]?.matchingDonorCount).toBe(1);

      // Review B P1 regression: number+trim and spaced-code bounties must still match
      // when `sourceModel` sits between `model` and `trim` in the concatenated field text.
      const nonAdjacentDonors = [
        {
          vin: "1GCHK23D06F100001",
          year: 2006,
          make: "Chevrolet",
          model: "Silverado 2500",
          sourceModel: "SILVERADO 2500 PICKUP",
          trim: "HD",
        },
        {
          vin: "1GCEK19V05E100002",
          year: 2005,
          make: "Chevrolet",
          model: "Silverado 1500",
          sourceModel: "SILVERADO 1500 PICKUP",
          trim: "LS",
        },
        {
          vin: "1GCEK19Z07E100003",
          year: 2007,
          make: "Chevrolet",
          model: "Silverado 1500",
          sourceModel: "SILVERADO 1500 CREW CAB",
          trim: "LT",
        },
        {
          vin: "1C6RD6GP0CS100004",
          year: 2012,
          make: "Ram",
          model: "1500",
          sourceModel: "RAM 1500 QUAD CAB",
          trim: "ST",
        },
        {
          vin: "1FTSS34L08DA00005",
          year: 2008,
          make: "Ford",
          model: "E-Series",
          sourceModel: "ECONOLINE VAN",
          trim: "350",
        },
        {
          vin: "2C3CCABG0CH100006",
          year: 2012,
          make: "Chrysler",
          model: "300",
          sourceModel: "300 SEDAN",
          trim: "S",
        },
        {
          vin: "WDDGF54X09R100007",
          year: 2009,
          make: "Mercedes-Benz",
          model: "C-Class",
          sourceModel: "C-CLASS SEDAN",
          trim: "300",
        },
        // Decoy vehicles that must NOT inflate counts
        {
          vin: "1GCHK33D06F100008",
          year: 2006,
          make: "Chevrolet",
          model: "Silverado 3500",
          sourceModel: "SILVERADO 3500 PICKUP",
          trim: "HD",
        },
        {
          vin: "2C3CCABG0CH100009",
          year: 2012,
          make: "Chrysler",
          model: "300",
          sourceModel: "300 SEDAN",
          trim: "Limited",
        },
        // Round 3 Review B P2-2 + Round 4 Review B P2: Mercedes-Benz 300E bounty must match
        // 300E and E-Class trim 300E while rejecting reversed E 300 and E-Class trim 300 decoys;
        // 500SL bounty must match SL-Class trim 500SL while rejecting SL 500 and SL-Class trim 500.
        {
          vin: "WDBEA30D0NB100010",
          year: 1992,
          make: "Mercedes-Benz",
          model: "300E",
          sourceModel: "300E",
          trim: null,
        },
        {
          vin: "WDBEA30D0SB100011",
          year: 1995,
          make: "Mercedes-Benz",
          model: "E 300",
          sourceModel: "E 300",
          trim: null,
        },
        {
          vin: "WDBEA30D0SB100012",
          year: 1995,
          make: "Mercedes-Benz",
          model: "E-Class",
          sourceModel: "E-CLASS",
          trim: "300",
        },
        {
          vin: "WDBEA30D0NB100013",
          year: 1993,
          make: "Mercedes-Benz",
          model: "E-Class",
          sourceModel: "E-CLASS",
          trim: "300E",
        },
        {
          vin: "WDBFA66E0MF100014",
          year: 1991,
          make: "Mercedes-Benz",
          model: "SL-Class",
          sourceModel: "SL-CLASS",
          trim: "500SL",
        },
        {
          vin: "WDBFA67E0RF100015",
          year: 1994,
          make: "Mercedes-Benz",
          model: "SL 500",
          sourceModel: "SL 500",
          trim: null,
        },
        {
          vin: "WDBFA67E0RF100016",
          year: 1994,
          make: "Mercedes-Benz",
          model: "SL-Class",
          sourceModel: "SL-CLASS",
          trim: "500",
        },
      ] as const;

      for (const donor of nonAdjacentDonors) {
        const rec = indexRecord(
          {
            vin: donor.vin,
            source: "autorecycler",
            year: donor.year,
            make: donor.make,
            model: donor.model,
            source_make: donor.make,
            source_model: donor.sourceModel,
            color: "Silver",
            stock_number: null,
            image_url: null,
            available_date: null,
            location_code: "stockbridge",
            location_name: "Ez Pull N Pay Stockbridge",
            location_city: "Stockbridge",
            state: "Georgia",
            state_abbr: "GA",
            lat: 33.54,
            lng: -84.23,
            section: null,
            row: null,
            space: null,
            details_url: null,
            parts_url: null,
            prices_url: null,
            engine: null,
            trim: donor.trim,
            transmission: null,
            drive_type: null,
            first_seen_at: 1790000000000,
            first_sighting: "arrival",
            missing_since_at: null,
            missing_run_count: 0,
            observed_arrival_at: null,
          },
          {
            source: "autorecycler",
            code: "stockbridge",
            name: "Ez Pull N Pay Stockbridge",
            city: "Stockbridge",
            operator: null,
          },
        );

        yield* sql`INSERT INTO inventory.vehicle(
          vin, source, year, make, model, source_make, source_model, trim, color,
          location_code, location_name, location_city, state, state_abbr,
          lat, lng, first_seen_at, last_seen_at
        ) VALUES (
          ${donor.vin}, 'autorecycler', ${donor.year}, ${donor.make}, ${donor.model},
          ${donor.make}, ${donor.sourceModel}, ${donor.trim}, 'Silver',
          'stockbridge', 'Ez Pull N Pay Stockbridge', 'Stockbridge', 'Georgia', 'GA',
          33.54, -84.23, 1790000000000, 1790000000000
        )`;

        yield* sql`INSERT INTO search.vehicle(
          vin, search_vin, source, location_code, service, make, make_aliases, year, color,
          known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
        ) VALUES (
          ${rec.vin}, ${rec.search_vin}, ${rec.source}, ${rec.location_code}, ${rec.service},
          ${rec.make}, ${rec.make_aliases}, ${rec.year}, ${rec.color}, ${rec.known},
          ${rec.arrival_ts}, ${rec.first_seen}, ${rec.alert_eligible}, ${rec.vin_tokens},
          ${rec.search_tokens}, to_tsvector('simple', ${rec.words}), ${JSON.stringify(rec.card)}::jsonb
        )`;
      }

      const sevenCases = [
        {
          tag: "case-2500hd",
          yearMin: 2005,
          yearMax: 2007,
          make: "Chevrolet",
          model: "Silverado 2500 HD",
          expectedDonors: 1,
        },
        {
          tag: "case-1500ls",
          yearMin: 2004,
          yearMax: 2006,
          make: "Chevrolet",
          model: "Silverado 1500 LS",
          expectedDonors: 1,
        },
        {
          tag: "case-1500lt",
          yearMin: 2006,
          yearMax: 2008,
          make: "Chevrolet",
          model: "Silverado 1500 LT",
          expectedDonors: 1,
        },
        {
          tag: "case-ram1500st",
          yearMin: 2011,
          yearMax: 2013,
          make: "Ram",
          model: "1500 ST",
          expectedDonors: 1,
        },
        {
          tag: "case-e350",
          yearMin: 2007,
          yearMax: 2009,
          make: "Ford",
          model: "E 350",
          expectedDonors: 1,
        },
        {
          tag: "case-300s",
          yearMin: 2011,
          yearMax: 2013,
          make: "Chrysler",
          model: "300 S",
          expectedDonors: 1,
        },
        {
          tag: "case-c300",
          yearMin: 2008,
          yearMax: 2010,
          make: "Mercedes-Benz",
          model: "C 300",
          expectedDonors: 1,
        },
        {
          tag: "case-300e",
          yearMin: 1990,
          yearMax: 1996,
          make: "Mercedes-Benz",
          model: "300E",
          expectedDonors: 2,
        },
        {
          tag: "case-500sl",
          yearMin: 1990,
          yearMax: 1996,
          make: "Mercedes-Benz",
          model: "500SL",
          expectedDonors: 1,
        },
        {
          tag: "case-300c-board",
          yearMin: 2005,
          yearMax: 2010,
          make: "Chrysler",
          model: "300C",
          expectedDonors: 0,
        },
      ] as const;

      for (const c of sevenCases) {
        yield* sql`INSERT INTO bounties.bounty(
          buyer_user_id, buyer_display_name, part_name, year_min, year_max, make, model,
          destination_zip, bounty_cents, platform_fee_cents
        ) VALUES (
          'buyer', 'Buyer', ${c.tag}, ${c.yearMin}, ${c.yearMax}, ${c.make}, ${c.model},
          '78701', 10000, 1500
        )`;
      }

      const allBoard = yield* listBountyBoard({ status: "open" }, null);

      for (const c of sevenCases) {
        const found = allBoard.bounties.find((b) => b.partName === c.tag);
        expect([c.tag, found?.matchingDonorCount]).toEqual([c.tag, c.expectedDonors]);
      }

      // Bounty board q="300c" / "300 c" matches Chrysler 300C and excludes Mercedes-Benz C 300.
      for (const q of ["300c", "300 c"]) {
        const boardRes = yield* listBountyBoard({ status: "open", q }, null);
        expect([q, boardRes.bounties.map((b) => b.partName)]).toEqual([q, ["case-300c-board"]]);
      }
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);

test("readPublicBountyOgById returns only non-PII fields and excludes cancelled or missing bounties", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* createAuth;
      yield* createBountyBoard;

      const openId = "550e8400-e29b-41d4-a716-446655440101";
      const cancelledId = "550e8400-e29b-41d4-a716-446655440102";
      const missingId = "550e8400-e29b-41d4-a716-446655440199";

      yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
        VALUES ('buyer-og', 'Private Buyer Name', 'private@example.invalid', true, now(), now())`;

      yield* sql`INSERT INTO bounties.bounty(
        id, buyer_user_id, buyer_display_name, status, part_name, year_min, year_max, make, model,
        notes, destination_zip, destination_city, destination_state, bounty_cents, platform_fee_cents
      ) VALUES
        (
          ${openId}::uuid, 'buyer-og', 'Private Buyer Name', 'open', 'Driver Side LED Headlight',
          2004, 2008, 'Ford', 'F-150', 'Call 512-555-0199', '78701', 'Austin', 'TX', 15000, 2250
        ),
        (
          ${cancelledId}::uuid, 'buyer-og', 'Private Buyer Name', 'cancelled', 'Cancelled Part',
          2004, 2008, 'Ford', 'F-150', NULL, '78701', 'Austin', 'TX', 15000, 2250
        )`;

      const active = yield* readPublicBountyOgById(openId);

      expect(active).toEqual({
        id: openId,
        status: "open",
        partName: "Driver Side LED Headlight",
        yearMin: 2004,
        yearMax: 2008,
        make: "Ford",
        model: "F-150",
        bountyCents: 15000,
        destinationCity: "Austin",
        destinationState: "TX",
      });

      const serialized = JSON.stringify(active);
      expect(serialized).not.toContain("78701");
      expect(serialized).not.toContain("Private Buyer Name");
      expect(serialized).not.toContain("private@example.invalid");
      expect(serialized).not.toContain("512-555-0199");
      expect(Object.keys(active ?? {}).sort()).toEqual([
        "bountyCents",
        "destinationCity",
        "destinationState",
        "id",
        "make",
        "model",
        "partName",
        "status",
        "yearMax",
        "yearMin",
      ]);

      expect(yield* readPublicBountyOgById(cancelledId)).toBeNull();
      expect(yield* readPublicBountyOgById(missingId)).toBeNull();
    }).pipe(Effect.provide(PgliteClient.layer({}))),
  );
}, 30_000);
