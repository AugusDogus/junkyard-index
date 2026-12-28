import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { createAuth } from "../migrations/auth.ts";
import { createBountyBoard } from "../migrations/bounty-board.ts";
import { createInventory } from "../migrations/inventory.ts";
import { createSearch } from "../migrations/search.ts";
import { indexRecord } from "../search/index-record.ts";
import { readNearbyOpenBounties } from "./nearby.ts";
import { notifyMatchingPullersForNewBounty } from "./puller-alerts.ts";
import { listBountyBoard, mutateBounty, type ZipGeoLookup } from "./store.ts";
import {
  bountyMakeCandidates,
  bountyMatchesVehicle,
  bountyVehicleWhere,
  queryWithVehicleIndex,
  type BountyVehicleTarget,
  type YardVehicleLike,
} from "./vehicle-match.ts";
import { matchOpenBountiesForYard } from "./yard-match.ts";

const stubZip: ZipGeoLookup = () =>
  Effect.succeed({ city: "Austin", stateAbbr: "TX", lat: 30.2672, lng: -97.7431 });

function target(make: string, model: string, yearMin = 2000, yearMax = 2020): BountyVehicleTarget {
  return { make, model, yearMin, yearMax };
}

function vehicle(
  make: string,
  model: string,
  options?: { year?: number; sourceModel?: string | null; trim?: string | null },
): YardVehicleLike {
  return {
    year: options?.year ?? 2007,
    make,
    model,
    sourceModel: options?.sourceModel ?? null,
    trim: options?.trim ?? null,
  };
}

describe("bountyMakeCandidates", () => {
  test("resolves common make abbreviations and aliases via inventory VehicleName", () => {
    expect(bountyMakeCandidates("Mercedes")).toContain("mercedes-benz");
    expect(bountyMakeCandidates("MB")).toContain("mercedes-benz");
    expect(bountyMakeCandidates("Benz")).toContain("mercedes-benz");
    expect(bountyMakeCandidates("Chevy")).toContain("chevrolet");
    expect(bountyMakeCandidates("VW")).toContain("volkswagen");
    expect(bountyMakeCandidates("LandRover")).toContain("land rover");
    expect(bountyMakeCandidates("Infinity")).toContain("infiniti");
    expect(bountyMakeCandidates("Ram Trucks")).toContain("ram");
  });
});

describe("bountyMatchesVehicle", () => {
  test.each([
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "C-Class")],
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "C-Class", { sourceModel: "C230" })],
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "C-Class", { sourceModel: "C", trim: "230" })],
    ["Mercedes", "C230 Sport", vehicle("Mercedes-Benz", "C-Class")],
    ["MB", "E350", vehicle("Mercedes-Benz", "E-Class", { sourceModel: "E350" })],
    ["Benz", "ML350", vehicle("Mercedes-Benz", "M-Class")],
    ["Mercedes", "C-Class", vehicle("Mercedes-Benz", "C230")],
    ["Chevy", "Silverado 1500", vehicle("Chevrolet", "Silverado 1500")],
    ["Chevy", "Silverado1500", vehicle("Chevrolet", "Silverado 1500")],
    ["Chevy", "Silverado 1500 Crew Cab", vehicle("Chevrolet", "Silverado")],
    ["GMC", "Sierra 1500", vehicle("GMC", "SIERRA350")],
    ["Chevy", "S10 Pickup", vehicle("Chevrolet", "S-10")],
    ["Chevy", "K1500", vehicle("Chevrolet", "C/K 1500")],
    ["VW", "GTI", vehicle("Volkswagen", "GTI")],
    ["Ford", "F150", vehicle("Ford", "F-150")],
    ["Ford", "F-150 XLT", vehicle("Ford", "F-150")],
    ["Honda", "CRV", vehicle("Honda", "CR-V")],
    ["Honda", "Civic EX-L", vehicle("Honda", "Civic")],
    ["BMW", "328i", vehicle("BMW", "3 Series")],
    ["BMW", "330i xDrive", vehicle("BMW", "3 Series")],
    ["BMW", "3 Series", vehicle("BMW", "328i")],
    ["BMW", "3 Series", vehicle("BMW", "330i")],
    ["Toyota", "4Runner", vehicle("Toyota", "4Runner")],
    ["Toyota", "4Runner", vehicle("Toyota", "4 Runner")],
    ["Toyota", "tundra double cab", vehicle("Toyota", "Tundra")],
    ["Jeep", "Grand Cherokee", vehicle("Jeep", "Grand Cherokee")],
    ["Chevy", "El Camino", vehicle("Chevrolet", "El Camino")],
    ["LandRover", "Range Rover", vehicle("Land Rover", "Range Rover")],
    ["Infinity", "G37", vehicle("Infiniti", "G37")],
    ["Ram Trucks", "1500", vehicle("Ram", "1500")],
    ["Audi", "TT", vehicle("Audi", "TT Quattro")],
  ])("matches %s %s against %o", (make, model, candidate) => {
    expect(bountyMatchesVehicle(target(make, model), candidate)).toBe(true);
  });

  test.each([
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "E-Class")],
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "GL-Class")],
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "CLK-Class")],
    ["Mercedes", "C-Class", vehicle("Mercedes-Benz", "GLC300")],
    ["BMW", "328i", vehicle("BMW", "5 Series")],
    ["BMW", "328i", vehicle("BMW", "535i")],
    ["BMW", "3 Series", vehicle("BMW", "530i")],
    ["BMW", "3 Series", vehicle("BMW", "X3")],
    ["Chevy", "Silverado 1500", vehicle("Chevrolet", "Tahoe")],
    ["Ford", "F150", vehicle("Ford", "F-250")],
    ["Chevy", "K1500", vehicle("Chevrolet", "C1500")],
    ["Chevy", "K1500", vehicle("Chevrolet", "K2500")],
    ["Jeep", "Grand Cherokee", vehicle("Jeep", "Grand Wagoneer")],
    ["Chevy", "El Camino", vehicle("Chevrolet", "Chevelle")],
    ["Chevy", "El Camino", vehicle("Chevrolet", "Bel Air")],
    ["Audi", "TT", vehicle("Audi", "A4 Quattro")],
    ["Mercedes", "C230", vehicle("Mercedes-Benz", "C-Class", { year: 2022 })],
  ])("does not false-match %s %s against %o", (make, model, candidate) => {
    expect(bountyMatchesVehicle(target(make, model), candidate)).toBe(false);
  });
});

describe("bountyVehicleWhere and end-to-end bounty wiring", () => {
  test("matches real projected search.vehicle rows across store, nearby, puller alerts, and yard-match", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;
        yield* createSearch;
        yield* createAuth;
        yield* createBountyBoard;

        yield* sql`INSERT INTO auth."user"(id, name, email, email_verified, created_at, updated_at)
          VALUES
            ('buyer-1', 'Maya Buyer', 'maya@example.invalid', true, now(), now()),
            ('puller-1', 'Sam Puller', 'sam@example.invalid', true, now(), now())`;

        const yard = {
          source: "wrenchapart" as const,
          code: "austin",
          name: "Wrench-A-Part Austin",
          city: "Austin",
          operator: null,
        };

        yield* sql`INSERT INTO inventory.yard(source, code, name, city, state, lat, lng, updated_at)
          VALUES ('wrenchapart', 'austin', 'Wrench-A-Part Austin', 'Austin', 'Texas', 30.35, -97.70, 1000)`;

        const seedRows = [
          {
            vin: "WDBRF52H17A000001",
            year: 2007,
            make: "MERCEDES-BENZ",
            model: "C-Class",
            source_make: "MERCEDES-BENZ",
            source_model: "C230",
            trim: "230 Sport",
          },
          {
            vin: "WDBRF52H17A000002",
            year: 2007,
            make: "MERCEDES-BENZ",
            model: "C-Class",
            source_make: "MERCEDES-BENZ",
            source_model: "C-CLASS",
            trim: null,
          },
          {
            vin: "WDBUF56X27A000003",
            year: 2007,
            make: "MERCEDES-BENZ",
            model: "E-Class",
            source_make: "MERCEDES-BENZ",
            source_model: "E350",
            trim: "350",
          },
          {
            vin: "WBAVA33597A000004",
            year: 2007,
            make: "BMW",
            model: "328i",
            source_make: "BMW",
            source_model: "328I",
            trim: null,
          },
          {
            vin: "1GCEK19V07E000005",
            year: 2007,
            make: "CHEVROLET",
            model: "Silverado 1500",
            source_make: "CHEVROLET",
            source_model: "SILVERADO 1500",
            trim: "LT",
          },
          {
            vin: "1GCEK14K1SZ000006",
            year: 1995,
            make: "CHEVROLET",
            model: "C/K 1500",
            source_make: "CHEVROLET",
            source_model: "K1500",
            trim: null,
          },
          {
            vin: "1FTPW14557F000007",
            year: 2007,
            make: "FORD",
            model: "F-150",
            source_make: "FORD",
            source_model: "F150",
            trim: "XLT",
          },
          {
            vin: "JHLRE48507C000008",
            year: 2007,
            make: "HONDA",
            model: "CR-V",
            source_make: "HONDA",
            source_model: "CR-V",
            trim: "EX-L",
          },
        ] as const;

        for (const seed of seedRows) {
          yield* sql`INSERT INTO inventory.vehicle(
            vin, source, year, make, model, source_make, source_model, trim,
            location_code, location_name, location_city, state, state_abbr,
            lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${seed.vin}, 'wrenchapart', ${seed.year}, ${seed.make}, ${seed.model},
            ${seed.source_make}, ${seed.source_model}, ${seed.trim},
            'austin', 'Wrench-A-Part Austin', 'Austin', 'Texas', 'TX',
            30.35, -97.70, 1790000000000, 1790000000000
          )`;

          const rec = indexRecord(
            {
              vin: seed.vin,
              source: "wrenchapart",
              year: seed.year,
              make: seed.make,
              model: seed.model,
              source_make: seed.source_make,
              source_model: seed.source_model,
              color: "Silver",
              stock_number: null,
              image_url: null,
              available_date: "2026-12-20T00:00:00.000Z",
              location_code: "austin",
              location_name: "Wrench-A-Part Austin",
              location_city: "Austin",
              state: "Texas",
              state_abbr: "TX",
              lat: 30.35,
              lng: -97.7,
              section: "Euro",
              row: "10",
              space: null,
              details_url: null,
              parts_url: null,
              prices_url: null,
              engine: null,
              trim: seed.trim,
              transmission: null,
              first_seen_at: 1790000000000,
              first_sighting: "arrival",
              missing_since_at: null,
              missing_run_count: 0,
              observed_arrival_at: null,
            },
            yard,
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

        const queryVins = (q: BountyVehicleTarget) =>
          queryWithVehicleIndex(
            sql,
            q,
            (where) =>
              sql<{ vin: string }>`SELECT vin FROM search.vehicle
              WHERE ${where}
              ORDER BY vin`,
          ).pipe(Effect.map((rows) => rows.map((r) => r.vin)));

        // Also assert the indexed fast path directly hits Mercedes C-Class, BMW 328i, Silverado, K1500, F-150 without needing fallback
        const indexedVins = (q: BountyVehicleTarget) =>
          sql<{ vin: string }>`SELECT vin FROM search.vehicle
            WHERE ${bountyVehicleWhere(sql, q, { useIndex: true })}
            ORDER BY vin`.pipe(Effect.map((rows) => rows.map((r) => r.vin)));

        expect(yield* indexedVins(target("Mercedes", "C230", 2007, 2007))).toEqual([
          "WDBRF52H17A000001",
          "WDBRF52H17A000002",
        ]);
        expect(yield* indexedVins(target("MB", "E350", 2007, 2007))).toEqual(["WDBUF56X27A000003"]);
        expect(yield* indexedVins(target("BMW", "3 Series", 2007, 2007))).toEqual([
          "WBAVA33597A000004",
        ]);
        expect(yield* indexedVins(target("Chevy", "Silverado1500", 2007, 2007))).toEqual([
          "1GCEK19V07E000005",
        ]);
        expect(yield* indexedVins(target("Chevy", "K1500", 1995, 1995))).toEqual([
          "1GCEK14K1SZ000006",
        ]);
        expect(yield* indexedVins(target("Ford", "F150 XLT", 2007, 2007))).toEqual([
          "1FTPW14557F000007",
        ]);
        expect(yield* queryVins(target("Honda", "CRV", 2007, 2007))).toEqual(["JHLRE48507C000008"]);

        // Create a real "Mercedes / C230" bounty and verify store, nearby, puller-alerts, and yard-match all match it.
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
          },
          stubZip,
        );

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
            destinationZip: "90210",
            deliveryPreference: "ship_to_me",
            bountyCents: 12_000,
            shippingCents: 3_000,
          },
          () => Effect.succeed({ city: "Beverly Hills", stateAbbr: "CA", lat: 34.09, lng: -118.4 }),
        );

        const board = yield* listBountyBoard({ status: "open" }, null, false);
        const bounty = board.bounties.find((b) => b.id === created.id);

        expect(bounty?.matchingDonorCount).toBe(2);
        expect(bounty?.matchingDonors.map((d) => d.vin).sort()).toEqual([
          "WDBRF52H17A000001",
          "WDBRF52H17A000002",
        ]);

        // Nearby search in Austin (far from buyer's 90210 destination) still finds it via the Austin C-Class donors.
        const nearby = yield* readNearbyOpenBounties({ lat: 30.35, lng: -97.7 }, "78701", 25);

        expect(nearby.count).toBe(1);
        expect(nearby.topBounty?.id).toBe(created.id);

        // Puller alert finds the Austin puller via the C-Class donor yard.
        const sent: { to: string; text: string }[] = [];

        const alertResult = yield* notifyMatchingPullersForNewBounty(created.id, (msg) =>
          Effect.sync(() => {
            sent.push({ to: msg.to, text: msg.text });
          }),
        );

        expect(alertResult.sent).toBe(1);
        expect(sent[0]?.to).toBe("sam@example.invalid");
        expect(sent[0]?.text).toContain("Wrench-A-Part Austin");

        // Yard-match finds the C-Class cars on-lot for the "Mercedes / C230" bounty.
        const onLot = matchOpenBountiesForYard(
          { lat: 30.35, lng: -97.7 },
          seedRows.map((s) => ({
            year: s.year,
            make: s.make,
            model: s.model,
            sourceModel: s.source_model,
            trim: s.trim,
          })),
          [
            {
              id: created.id,
              partName: "Passenger headlight",
              yearMin: 2007,
              yearMax: 2007,
              make: "Mercedes",
              model: "C230",
              destinationLat: 34.09,
              destinationLng: -118.4,
              bountyCents: 12_000,
              platformFeeCents: 1_800,
              pullerPayoutCents: 10_200,
              shippingCents: 3_000,
            },
          ],
        );

        expect(onLot).toHaveLength(1);
        expect(onLot[0]?.matchKind).toBe("on_lot");
        expect(onLot[0]?.matchingVehiclesCount).toBe(2);
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  });
});
