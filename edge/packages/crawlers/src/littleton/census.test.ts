import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";
import { replayLittletonCensus, type LittletonDocument } from "./census.ts";

import {
  LITTLETON_EMBED_URL,
  LITTLETON_INVENTORY_URL,
  LITTLETON_ORIGIN,
  LITTLETON_YARD,
} from "./yard.ts";

const embed = '<script>iframe.src = "' + LITTLETON_EMBED_URL + '";</script>';

const owner =
  "<html><body>8571 US Hwy. 85 N Littleton, CO 80125 (303) 791-1380 Our entire inventory is placed on stands for the convenience of our customer, so all you have to do is bring your own tools and pull the parts you need." +
  embed +
  "</body></html>";

const config = JSON.stringify({
  success: true,
  yard_info: {
    yard_id: "littleton_u_pull_it",
    yard_name: LITTLETON_YARD.name,
    business_name: LITTLETON_YARD.name,
    multi_location_enabled: false,
    per_location_mode_enabled: false,
    locations: [],
    photos_enabled: false,
    timezone: "America/Denver",
    features: {
      demo_freshness_enabled: false,
      demo_synthesize_alert_matches: false,
      hide_vehicle_search: false,
      alert_only_mode: false,
      store_phone: "(303) 791-1380",
    },
    url_settings: { custom_slug: "littleton" },
  },
});

function inventory(records: readonly TestRecord[]): string {
  const collection = {
    "@type": "CollectionPage",
    url: LITTLETON_INVENTORY_URL,
    description: "Inventory is updated daily.",
    mainEntity: {
      "@type": "ItemList",
      description: "Used vehicle inventory updated daily.",
    },
    provider: {
      "@type": "AutoPartsStore",
      name: LITTLETON_YARD.name,
      url: LITTLETON_ORIGIN + "/",
      address: {
        streetAddress: LITTLETON_YARD.address,
        addressLocality: "Littleton",
        addressRegion: "CO",
        postalCode: "80125",
        addressCountry: "US",
      },
    },
  };

  return (
    '<html><body><script type="application/ld+json">' +
    JSON.stringify(collection) +
    "</script>" +
    embed +
    '<table class="table table-parts text-center"><thead><tr>' +
    ["Year", "Make", "Model", "Stock#", "Vehicle Row", "Date Set in Yard"]
      .map((v) => "<th>" + v + "</th>")
      .join("") +
    "</tr></thead><tbody>" +
    records
      .map(
        (r) =>
          "<tr>" +
          [r.year, r.make, r.model, r.stock, r.vehicleRow, "11.04.26"]
            .map((v) => "<td>" + String(v) + "</td>")
            .join("") +
          "</tr>",
      )
      .join("") +
    "</tbody></table></body></html>"
  );
}

function record(index: number) {
  return {
    stock: "STK" + String(index).padStart(6, "0"),
    year: 1967,
    make: "Ford",
    model: index === 0 ? "A" : "B",
    vin: "TEST" + String(index).padStart(4, "0"),
    yardLocation: LITTLETON_YARD.name,
    sourceSystem: "crush",
    color: "BLK",
    vehicleRow: "4",
    dateAdded: "2026-11-04T15:22:33",
  };
}

type TestRecord = ReturnType<typeof record>;

const records = Array.from({ length: 360 }, (_, i) => record(i));

const opening = {
  owner,
  config,
  inventory: inventory(records),
  analytics: JSON.stringify({
    success: true,
    data: {
      current_count: 360,
      by_year: [{ year: "1967", count: 360 }],
    },
  }),
};

function response(model: string, matches: readonly TestRecord[]) {
  return JSON.stringify({
    success: true,
    match_count: matches.length,
    matches,
    search_criteria: {
      yard_id: "littleton_u_pull_it",
      year_min: null,
      year_max: null,
      make: "Ford",
      model,
    },
  });
}

const first = response("A", [record(0), record(1)]);
const second = response("B", records.slice(1));
const open = { kind: "opening", controls: opening } as const;
const close = { kind: "closing", controls: opening } as const;
const search = (body: string) => ({ kind: "search" as const, body });

function run(docs: readonly LittletonDocument[]) {
  return Effect.runPromise(replayLittletonCensus(Stream.fromIterable(docs)));
}

test("counts overlapping exact searches once across chunk boundaries", async () => {
  const result = await run([open, search(first), open, search(second), close]);
  expect(result.accounting).toEqual({
    recordsProcessed: 361,
    recordsRejected: 0,
    recordsExcluded: 1,
    duplicateVehicles: 0,
  });
  expect(result.vehicles).toHaveLength(360);
  expect(result.vehicles[0]).toMatchObject({
    vin: "TEST0000",
    availableDate: "2026-11-04",
    color: "Black",
    source: "littleton",
  });
});

test("requires the official stock in its own query even when an earlier query supplied it", async () => {
  await expect(
    run([open, search(first), search(response("B", records.slice(2))), close]),
  ).rejects.toThrow("omitted");
});

test("requires closing controls from the final chunk", async () => {
  await expect(run([open, search(first), search(second)])).rejects.toThrow("closing");
  await expect(run([open, search(first), close])).rejects.toThrow("before the final");
  await expect(run([open, search(first), search(second), open, close])).rejects.toThrow(
    "same chunk",
  );
});

test("rejects drift in year counts, source context, and repeat identities", async () => {
  await expect(
    run([
      open,
      search(first),
      { ...open, controls: { ...opening, analytics: opening.analytics.replaceAll("360", "359") } },
    ]),
  ).rejects.toThrow("year distribution");
  await expect(
    run([
      open,
      search(first),
      search(second),
      {
        ...close,
        controls: { ...opening, inventory: opening.inventory.replace("<td>4</td>", "<td>8</td>") },
      },
    ]),
  ).rejects.toThrow("context changed");
  await expect(
    run([open, search(first), search(second.replace('"BLK"', '"Red"')), close]),
  ).rejects.toThrow("repeated stock changed");
});

test("keeps a rejected but valid serial as presence evidence", async () => {
  const rejected = records
    .slice(1)
    .map((r) => (r.stock === record(2).stock ? { ...r, make: "UNKNOWN" } : r));

  const result = await run([open, search(first), search(response("B", rejected)), close]);
  expect(result.vehicles).toHaveLength(359);
  expect(result.accounting.recordsRejected).toBe(1);
  expect(result.observedVins).toEqual(["TEST0002"]);
});

test("rejects two stocks sharing a serial and search criteria from another pair", async () => {
  const collision = records
    .slice(1)
    .map((r) => (r.stock === record(2).stock ? { ...r, vin: record(0).vin } : r));

  await expect(run([open, search(first), search(response("B", collision)), close])).rejects.toThrow(
    "same VIN or serial",
  );
  await expect(run([open, search(second)])).rejects.toThrow("criteria differ");
});

test("checks response size, strict record fields and the published acceptance floor", async () => {
  await expect(run([open, search(" ".repeat(4 * 1024 * 1024 + 1))])).rejects.toThrow("4 MiB");
  await expect(
    run([open, search(first.replace('"stock":', '"recencyAnchor":null,"stock":'))]),
  ).rejects.toThrow("schema");
  const rejected = records.slice(1).map((r, i) => (i > 0 && i < 3 ? { ...r, make: "UNKNOWN" } : r));
  await expect(run([open, search(first), search(response("B", rejected)), close])).rejects.toThrow(
    "359-vehicle floor",
  );
});

test("requires the sealed request to select the same official pair as its response", async () => {
  await expect(
    run([open, { ...search(first), requestSha256: "0".repeat(64) }, search(second), close]),
  ).rejects.toThrow("request digest");
});
