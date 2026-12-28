import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { BountyShippingYard } from "@junkyard-index/hosted-cloud-web/bounties";
import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { HttpServerResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { indexRecord } from "../search/index-record.ts";
import {
  findMatchingShippingYards,
  isVerifiedShippingYard,
  shippingYardsResponse,
  VERIFIED_SHIPPING_YARDS,
} from "./shipping-yards.ts";
import { listBountyBoard, mutateBounty } from "./store.ts";

describe("VERIFIED_SHIPPING_YARDS", () => {
  test("includes only the 39 yards with primary shipping evidence and excludes pickup-only or call-for-price yards", () => {
    expect(VERIFIED_SHIPPING_YARDS).toHaveLength(39);
    // Verified shippers
    expect(isVerifiedShippingYard("hollanderstores", "flap")).toBe(true);
    expect(isVerifiedShippingYard("urgiis", "tilghmans")).toBe(true);
    expect(isVerifiedShippingYard("aviation", "tucson")).toBe(true);
    expect(isVerifiedShippingYard("jandj", "marshallville")).toBe(true);
    // Excluded full-service yards without primary shipping evidence (pickup-only / call-for-price)
    expect(isVerifiedShippingYard("hollanderstores", "branson")).toBe(false);
    expect(isVerifiedShippingYard("hollanderstores", "brother")).toBe(false);
    expect(isVerifiedShippingYard("hollanderstores", "crossroid")).toBe(false);
    expect(isVerifiedShippingYard("urgiis", "eagle-martinsburg")).toBe(false);
    expect(isVerifiedShippingYard("pyp", "victorville")).toBe(false);
  });
});

describe("findMatchingShippingYards and shippingYardsResponse", () => {
  test("matches verified shipping yards via shared vehicle matcher, excludes non-shippers, sorts by distance, and caps at 3", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createSearch;
        yield* createAuth;
        yield* createBountyBoard;

        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES ('buyer-1', 'Maya Buyer', 'maya@example.invalid', true, now(), now())`;

        const yards = [
          {
            source: "urgiis" as const,
            code: "tilghmans",
            name: "Tilghman's Auto Parts II",
            city: "Williamstown",
            state: "New Jersey",
            stateAbbr: "NJ",
            lat: 39.686,
            lng: -74.995,
            website: "https://tilghmansautoparts.com/",
            phone: "(856) 629-6100",
          },
          {
            source: "hollanderstores" as const,
            code: "aceautoparts",
            name: "Ace Auto Wreckers",
            city: "Deer Park",
            state: "New York",
            stateAbbr: "NY",
            lat: 40.761,
            lng: -73.329,
            website: "https://aceautoparts.hollanderstores.com/",
            phone: "(631) 586-4500",
          },
          {
            source: "hollanderstores" as const,
            code: "terryvilleauto",
            name: "Terryville Auto",
            city: "Terryville",
            state: "Connecticut",
            stateAbbr: "CT",
            lat: 41.678,
            lng: -73.01,
            website: "https://terryvilleauto.hollanderstores.com/",
            phone: "(860) 589-2122",
          },
          {
            source: "aviation" as const,
            code: "tucson",
            name: "Aviation Auto Salvage",
            city: "Tucson",
            state: "Arizona",
            stateAbbr: "AZ",
            lat: 32.198,
            lng: -110.94,
            website: "https://aviationauto.com/",
            phone: "(520) 622-5694",
          },
          {
            // Full-service Hollander yard with only "In-Store Pickup Available" (must be excluded!)
            source: "hollanderstores" as const,
            code: "branson",
            name: "Branson Salvage",
            city: "Fort Smith",
            state: "Arkansas",
            stateAbbr: "AR",
            lat: 35.385,
            lng: -94.398,
            website: "https://branson.hollanderstores.com/",
            phone: "(479) 555-0100",
          },
        ] as const;

        for (const y of yards) {
          yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, website_url, phone, updated_at)
            VALUES (${y.source}, ${y.code}, ${y.name}, ${y.city}, ${y.state}, ${y.lat}, ${y.lng}, ${y.website}, ${y.phone}, 1000)`;
        }

        const vehicles = [
          {
            vin: "WDBRF52H17A000101",
            yard: yards[0],
            partsUrl: null,
            detailsUrl: "https://tilghmansautoparts.com/parts/MERCEDES/C230/101/2007",
          },
          {
            vin: "WDBRF52H17A000102",
            yard: yards[0],
            partsUrl: null,
            detailsUrl: "https://tilghmansautoparts.com/parts/MERCEDES/C230/102/2007",
          },
          {
            vin: "WDBRF52H17A000103",
            yard: yards[1],
            partsUrl: "https://aceautoparts.hollanderstores.com/VehicleDealerShowParts/3144/103",
            detailsUrl: null,
          },
          {
            vin: "WDBRF52H17A000104",
            yard: yards[2],
            partsUrl: "https://terryvilleauto.hollanderstores.com/VehicleDealerShowParts/2420/104",
            detailsUrl: null,
          },
          {
            vin: "WDBRF52H17A000105",
            yard: yards[3],
            partsUrl: null,
            detailsUrl: null,
          },
          {
            // Excluded pickup-only yard
            vin: "WDBRF52H17A000106",
            yard: yards[4],
            partsUrl: "https://branson.hollanderstores.com/VehicleDealerShowParts/3374/106",
            detailsUrl: null,
          },
        ] as const;

        for (const item of vehicles) {
          const y = item.yard;

          yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model,
            location_code, location_name, location_city, state, state_abbr,
            lat, lng, parts_url, details_url, first_seen_at, last_seen_at
          ) VALUES (
            ${item.vin}, ${y.source}, 2007, 'MERCEDES-BENZ', 'C-Class', 'MERCEDES-BENZ', 'C230',
            ${y.code}, ${y.name}, ${y.city}, ${y.state}, ${y.stateAbbr},
            ${y.lat}, ${y.lng}, ${item.partsUrl}, ${item.detailsUrl}, 1790000000000, 1790000000000
          )`;

          const rec = indexRecord(
            {
              vin: item.vin,
              source: y.source,
              year: 2007,
              make: "MERCEDES-BENZ",
              model: "C-Class",
              source_make: "MERCEDES-BENZ",
              source_model: "C230",
              color: "Black",
              stock_number: null,
              image_url: null,
              available_date: "2026-12-20T00:00:00.000Z",
              location_code: y.code,
              location_name: y.name,
              location_city: y.city,
              state: y.state,
              state_abbr: y.stateAbbr,
              lat: y.lat,
              lng: y.lng,
              section: null,
              row: null,
              space: null,
              details_url: item.detailsUrl,
              parts_url: item.partsUrl,
              prices_url: null,
              engine: null,
              trim: "230",
              transmission: null,
              first_seen_at: 1790000000000,
              first_sighting: "arrival",
              missing_since_at: null,
              missing_run_count: 0,
              observed_arrival_at: null,
            },
            { source: y.source, code: y.code, name: y.name, city: y.city, operator: null },
          );

          yield* sql`INSERT INTO search.vehicle(
            vin, search_vin, source, location_code, service, make, make_aliases, year, color,
            known, arrival_ts, first_seen, alert_eligible, vin_tokens, search_tokens, words, card
          ) VALUES (
            ${rec.vin}, ${rec.search_vin}, ${rec.source}, ${rec.location_code}, ${rec.service},
            ${rec.make}, ${rec.make_aliases}, ${rec.year}, ${rec.color},
            ${rec.known}, ${rec.arrival_ts}, ${rec.first_seen}, ${rec.alert_eligible},
            ${rec.vin_tokens}, ${rec.search_tokens}, to_tsvector('simple', ${rec.words}),
            ${JSON.stringify(rec.card)}::jsonb
          )`;
        }

        // Near Philadelphia (NJ/NY/CT should beat Tucson AZ, and Branson must never appear)
        const nearest = yield* findMatchingShippingYards(
          { make: "Mercedes", model: "C230", yearMin: 2007, yearMax: 2007 },
          { lat: 39.95, lng: -75.16 },
          3,
        );

        expect(nearest).toHaveLength(3);
        expect(nearest.map((y) => y.yardName)).toEqual([
          "Tilghman's Auto Parts II",
          "Ace Auto Wreckers",
          "Terryville Auto",
        ]);

        const expectedTilghmansDest = VehicleDestination.resolve({
          source: "urgiis",
          detailsUrl: "https://tilghmansautoparts.com/parts/MERCEDES/C230/101/2007",
        });

        expect(nearest[0]?.vehicleCount).toBe(2);
        expect(nearest[0]?.partsHref).toBe(
          expectedTilghmansDest.kind === "unavailable" ? null : expectedTilghmansDest.href,
        );
        expect(nearest[0]?.phone).toBe("(856) 629-6100");
        expect(nearest[0]?.distanceMiles).toBeLessThan(30);
        expect(nearest[1]?.partsHref).toBe(
          "https://aceautoparts.hollanderstores.com/VehicleDealerShowParts/3144/103",
        );

        // Near Tucson AZ: Aviation Auto Salvage wins and falls back to website_url
        const response = yield* shippingYardsResponse(
          new URL(
            "https://junkyardindex.com/api/bounties/shipping-yards?make=Mercedes&model=C230&yearMin=2007&yearMax=2007&zip=85701",
          ),
          () => Effect.succeed({ kind: "ok", lat: 32.22, lng: -110.97, label: "Tucson, AZ" }),
        );

        const webRes = HttpServerResponse.toWeb(response);

        expect(webRes.status).toBe(200);
        expect(webRes.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=60");

        const body = Schema.decodeUnknownSync(
          Schema.Struct({ yards: Schema.Array(BountyShippingYard) }),
        )(yield* Effect.promise(() => webRes.json()));

        expect(body.yards[0]?.yardName).toBe("Aviation Auto Salvage");
        expect(body.yards[0]?.partsHref).toBe("https://aviationauto.com/");
        expect(body.yards[0]?.distanceMiles).toBeLessThan(10);

        // Invalid params return 400
        const bad = HttpServerResponse.toWeb(
          yield* shippingYardsResponse(
            new URL("https://junkyardindex.com/api/bounties/shipping-yards?make=Ford"),
            () => Effect.succeed({ kind: "unavailable" as const }),
          ),
        );

        expect(bad.status).toBe(400);

        // Board populates shippingYards on open bounties, using buyer destination only for the buyer
        const created = yield* mutateBounty(
          "buyer-1",
          "Maya Buyer",
          {
            action: "create_bounty",
            partName: "Passenger headlight",
            yearMin: 2007,
            yearMax: 2007,
            make: "Mercedes",
            model: "C230",
            destinationZip: "85701",
            deliveryPreference: "ship_to_me",
            bountyCents: 12_000,
            shippingCents: 3_000,
          },
          () => Effect.succeed({ city: "Tucson", stateAbbr: "AZ", lat: 32.22, lng: -110.97 }),
        );

        const buyerBoard = yield* listBountyBoard(
          { status: "open" },
          { id: "buyer-1", displayName: "Maya Buyer" },
        );

        const buyerBounty = buyerBoard.bounties.find((b) => b.id === created.id);

        expect(buyerBounty?.shippingYards?.[0]?.yardName).toBe("Aviation Auto Salvage");
        expect(buyerBounty?.shippingYards?.[0]?.distanceMiles).not.toBeNull();

        // Guest viewing the same open bounty does not get distances anchored to buyer's exact ZIP
        const guestBoard = yield* listBountyBoard({ status: "open" }, null);
        const guestBounty = guestBoard.bounties.find((b) => b.id === created.id);

        expect(guestBounty?.shippingYards?.[0]?.yardName).toBe("Tilghman's Auto Parts II");
        expect(guestBounty?.shippingYards?.[0]?.distanceMiles).toBeNull();
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });
});
