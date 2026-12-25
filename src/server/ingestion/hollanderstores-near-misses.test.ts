import { expect, spyOn, test } from "bun:test";
import { Effect } from "effect";
import { hollanderstoresFixtureBody as body } from "./hollanderstores-test-fixtures";
import { HOLLANDERSTORES_YARDS } from "./hollanderstores-yard-metadata";
import { parseHollanderstoresRoster } from "./hollanderstores-parser";
import { hollanderstoresMissing } from "./hollanderstores-cursor";
import {
  hollanderstoresSeed,
  decodeHollanderstoresBatch,
} from "./hollanderstores-client";
import { beaversText } from "./beavers-html";
import { stripInventoryRawText } from "./inventory-html";
import { z } from "zod";

const yard = HOLLANDERSTORES_YARDS.find((yard) => yard.code === "waugh");
if (!yard) throw new Error("Waugh must be configured");

test("Waugh's actual newest-donor part supplies recent acquisition evidence", () => {
  const roster = parseHollanderstoresRoster(body("waugh.html.gz"), yard);
  const newest = [...roster.rows].sort(
    (a, b) => Number(b.url.split("/").at(-1)) - Number(a.url.split("/").at(-1)),
  )[0];
  expect(newest).toMatchObject({
    vin: "3GNEC12018G104236",
    stock: "264382",
    displayYear: "'08",
  });
  expect(newest?.url).toEndWith("/4000/72794631");
  const part = beaversText(
    stripInventoryRawText(body("waugh-newest-part.html.gz")),
  );
  expect(part).toContain("Year Model 2008 AVALNCH15");
  expect(part).toContain("VIN 3GNEC12018G104236");
  expect(part).toContain("Stock # 264382");
  expect(part).toContain("Date Acquired 11/11/2026 6:00:00 AM");
});

test("Waugh decodes only valid VINs with missing native makes in one batch", async () => {
  const page = parseHollanderstoresRoster(body("waugh.html.gz"), yard);
  const missing = hollanderstoresMissing({ pages: [page] });
  expect(missing).toHaveLength(24);
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(body("waugh-vpic.json.gz"), {
      headers: { "content-type": "application/json" },
    }),
  );
  try {
    const decoded = await Effect.runPromise(
      decodeHollanderstoresBatch(missing, (request) => request),
    );
    for (const vin of missing)
      expect(decoded[vin]).toBe(hollanderstoresSeed[vin]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    fetchMock.mockRestore();
  }
});

test("Waugh's published physical location matches the Census address", () => {
  const about = beaversText(stripInventoryRawText(body("waugh-about.html.gz")));
  expect(about).toContain(
    `${yard.address} ${yard.city}, ${yard.state} ${yard.postalCode}`,
  );
  expect(about).toContain(yard.phone ?? "missing phone");
  const geocode = z
    .object({
      result: z.object({
        addressMatches: z.array(
          z.object({
            matchedAddress: z.string(),
            coordinates: z.object({ x: z.number(), y: z.number() }),
          }),
        ),
      }),
    })
    .parse(JSON.parse(body("waugh-geocode.json.gz")));
  expect(geocode.result.addressMatches).toContainEqual(
    expect.objectContaining({
      matchedAddress: "2315 MORRISVILLE RD, ANNISTON, AL, 36201",
      coordinates: { x: yard.lng, y: yard.lat },
    }),
  );
});
