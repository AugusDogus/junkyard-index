import { expect, test } from "bun:test";
import { z } from "zod";
import { beaversText } from "./beavers-html";
import { stripInventoryRawText } from "./inventory-html";
import { hollanderstoresSeed } from "./hollanderstores-client";
import { parseHollanderstoresRoster } from "./hollanderstores-parser";
import { hollanderstoresSnapshot } from "./hollanderstores-snapshot";
import {
  hollanderstoresFixtureBody as body,
  hollanderstoresFixturePages as pages,
} from "./hollanderstores-test-fixtures";
import { hollanderstoresVin } from "./hollanderstores-vin";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";

const yard = HOLLANDERSTORES_YARDS.find(
  (item) => item.code === "paradiseautopar",
);
if (!yard) throw new Error("Missing Paradise Auto Parts qualification");
const text = (file: string) => beaversText(stripInventoryRawText(body(file)));

test("Paradise's complete census passes the source guards as dateless Maryland donors", () => {
  const snapshot = hollanderstoresSnapshot(pages(), hollanderstoresSeed);
  expect(snapshot.errors).toEqual([]);
  expect(snapshot.perYard.find((item) => item.code === yard.code)).toEqual({
    code: yard.code,
    accepted: 488,
    rejected: 0,
    duplicates: 0,
    total: 488,
  });
  const vehicles = snapshot.vehicles.filter(
    (vehicle) => vehicle.locationCode === yard.code,
  );
  expect(vehicles).toHaveLength(488);
  expect(
    vehicles.every(
      (vehicle) => vehicle.stateAbbr === "MD" && vehicle.availableDate === null,
    ),
  ).toBe(true);
}, 30000);

test("Paradise's current native part and business marker agree on the physical yard and recent stock", () => {
  const part = text("paradise/paradise-part.html.gz");
  expect(part).toContain(
    `${yard.name} ${yard.address} ${yard.city}, ${yard.state} ${yard.postalCode}`,
  );
  expect(part).toContain(yard.phone);
  expect(part).toContain("Stock # L73713");
  expect(part).toContain("2021 RAM15NEW");
  expect(part).toContain("Date Acquired 11/17/2026 5:00:00 AM");
  const opening = parseHollanderstoresRoster(
    body(yard.code + ".html.gz"),
    yard,
  );
  expect(opening.rows.find((row) => row.stock === "L73713")).toMatchObject({
    vin: "1C6SRFJTXMN677003",
    model: "RAM15NEW",
    displayYear: "'21",
    url: yard.websiteUrl + "VehicleDealerShowParts/439/72826125",
  });
  const map = z
    .object({
      tasks: z.array(
        z.object({
          result: z.array(
            z.object({
              items: z.array(
                z.object({
                  title: z.string(),
                  address: z.string(),
                  latitude: z.number(),
                  longitude: z.number(),
                }),
              ),
            }),
          ),
        }),
      ),
    })
    .parse(JSON.parse(body("paradise/paradise-map.json.gz")));
  const markers = map.tasks.flatMap((task) =>
    task.result.flatMap((result) => result.items),
  );
  expect(markers).toHaveLength(1);
  expect(markers[0]).toMatchObject({
    title: "Paradise Auto Parts Inc",
    address: "929 W Pulaski Hwy B, Elkton, MD 21921",
    latitude: yard.lat,
    longitude: yard.lng,
  });
});

test("Paradise's four vPIC batches decode exactly its 182 missing native makes", () => {
  const opening = parseHollanderstoresRoster(
    body(yard.code + ".html.gz"),
    yard,
  );
  const missing = opening.rows
    .filter((row) => row.make === null)
    .map((row) => row.vin)
    .sort();
  expect(missing).toHaveLength(182);
  const decoded: string[] = [];
  for (let batch = 0; batch < 4; batch++) {
    const response = z
      .object({
        Count: z.number(),
        Results: z
          .array(
            z.object({
              VIN: z.string(),
              Make: z.string().min(1),
              ErrorCode: z.literal("0"),
            }),
          )
          .min(1)
          .max(50),
      })
      .parse(JSON.parse(body(`paradise/paradise-vpic-${batch}.json.gz`)));
    expect(response.Results).toHaveLength(response.Count);
    for (const row of response.Results) {
      expect(hollanderstoresVin(row.VIN)).toBe(row.VIN);
      expect(hollanderstoresSeed[row.VIN]).toBe(row.Make);
      decoded.push(row.VIN);
    }
  }
  expect(decoded.sort()).toEqual(missing);
  expect(new Set(decoded).size).toBe(182);
});
