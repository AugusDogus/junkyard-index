import { gunzipSync } from "node:zlib";
import { PgliteClient } from "@effect/sql-pglite";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { createInventory } from "../migrations/inventory.ts";
import { loadSourceCrawlContextData } from "./source-context.ts";

const isString = Schema.is(Schema.String);

function unpackJson(wire: string): string {
  if (!wire.startsWith("gzip:")) {
    throw new Error("Expected gzip: wire string");
  }

  return gunzipSync(Buffer.from(wire.slice("gzip:".length), "base64")).toString("utf8");
}

describe("loadSourceCrawlContextData streaming pagination", () => {
  test("streams multi-page pullapart and hollanderstores contexts in keyset order with exact JSON parity", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* createInventory;

        for (const [source, code] of [
          ["pullapart", "1"],
          ["pullapart", "2"],
          ["hollanderstores", "yard-a"],
          ["hollanderstores", "yard-b"],
        ] as const) {
          yield* sql`INSERT INTO inventory.yard (
            source, code, name, city, state, updated_at
          ) VALUES (${source}, ${code}, ${`Yard ${code}`}, 'Atlanta', 'GA', 1000)`;
        }

        // Insert 6 pullapart rows across 2 yards (exact multiple of pageSize=3 to test boundary)
        for (let i = 1; i <= 6; i += 1) {
          const yard = i <= 3 ? "1" : "2";
          const vin = `1PAPA00000000000${i}`;

          yield* sql`INSERT INTO inventory.vehicle (
            vin, source, year, make, model, color, stock_number, image_url,
            available_date, location_code, location_name, location_city,
            state, state_abbr, lat, lng, engine, trim, transmission,
            first_seen_at, last_seen_at
          ) VALUES (
            ${vin}, 'pullapart', 2016, 'Honda', 'Civic', ${i % 2 === 0 ? 'Blue "Pearl"' : null},
            ${String(100 + i)}, ${`https://img.example/${i}.jpg`}, '2026-12-20',
            ${yard}, 'Atlanta', 'Atlanta', 'Georgia', 'GA', 33.7, -84.3,
            ${i === 1 ? "2.0L" : null}, 'EX', 'Auto', 1000, 2000
          )`;
        }

        // Insert 5 hollanderstores rows across 2 yards (non-multiple of pageSize=2)
        const hollanderSpecs = [
          { vin: "2HOLL000000000001", make: "Scion", yard: "yard-a" },
          { vin: "2HOLL000000000002", make: "Toyota", yard: "yard-a" },
          { vin: "2HOLL000000000003", make: "Ford", yard: "yard-a" },
          { vin: "2HOLL000000000004", make: "Honda", yard: "yard-b" },
          { vin: "2HOLL000000000005", make: "BMW", yard: "yard-b" },
        ];

        for (const item of hollanderSpecs) {
          yield* sql`INSERT INTO inventory.vehicle (
            vin, source, year, make, model, location_code, location_name,
            location_city, state, state_abbr, lat, lng, first_seen_at, last_seen_at
          ) VALUES (
            ${item.vin}, 'hollanderstores', 2015, ${item.make}, 'Model',
            ${item.yard}, 'Hollander', 'City', 'Ohio', 'OH', 40.0, -83.0, 1000, 2000
          )`;
        }

        const pullapartWire = yield* loadSourceCrawlContextData("pullapart", 3);

        if (!isString(pullapartWire)) throw new Error("Expected packed pullapart context string");

        const pullapartDecoded = JSON.parse(unpackJson(pullapartWire));

        expect(pullapartDecoded).toEqual({
          kind: "pullapart",
          rows: [
            [
              "1PAPA000000000001",
              "101",
              "1",
              null,
              "https://img.example/1.jpg",
              "2.0L",
              "EX",
              "Auto",
            ],
            [
              "1PAPA000000000002",
              "102",
              "1",
              'Blue "Pearl"',
              "https://img.example/2.jpg",
              null,
              "EX",
              "Auto",
            ],
            [
              "1PAPA000000000003",
              "103",
              "1",
              null,
              "https://img.example/3.jpg",
              null,
              "EX",
              "Auto",
            ],
            [
              "1PAPA000000000004",
              "104",
              "2",
              'Blue "Pearl"',
              "https://img.example/4.jpg",
              null,
              "EX",
              "Auto",
            ],
            [
              "1PAPA000000000005",
              "105",
              "2",
              null,
              "https://img.example/5.jpg",
              null,
              "EX",
              "Auto",
            ],
            [
              "1PAPA000000000006",
              "106",
              "2",
              'Blue "Pearl"',
              "https://img.example/6.jpg",
              null,
              "EX",
              "Auto",
            ],
          ],
        });

        const hollanderWire = yield* loadSourceCrawlContextData("hollanderstores", 2);

        if (!isString(hollanderWire))
          throw new Error("Expected packed hollanderstores context string");

        const hollanderDecoded = JSON.parse(unpackJson(hollanderWire));

        expect(hollanderDecoded).toEqual({
          kind: "hollanderstores",
          vinMakes: {
            "2HOLL000000000001": "Scion",
            "2HOLL000000000002": "Toyota",
            "2HOLL000000000003": "Ford",
            "2HOLL000000000004": "Honda",
            "2HOLL000000000005": "BMW",
          },
        });
      }).pipe(Effect.provide(PgliteClient.layer({}))),
    );
  }, 30_000);
});
