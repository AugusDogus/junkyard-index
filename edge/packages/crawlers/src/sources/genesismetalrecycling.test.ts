import { describe, expect, test } from "bun:test";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleResult, type PageBody } from "../engine/public.ts";
import { GENESISMETALRECYCLING_SOURCE } from "./genesismetalrecycling.ts";

const source = GENESISMETALRECYCLING_SOURCE;
const origin = "https://genesismetalrecycling.com";
const searchUrl = `${origin}/inventory-search/`;
const ajaxUrl = `${origin}/wp-admin/admin-ajax.php`;
const day = new Date().toISOString().slice(0, 10);

function html(finalUrl: string, body: string): PageBody {
  return {
    finalUrl,
    status: 200,
    fetchedAt: Date.now(),
    cache: { cfCacheStatus: null, ageSeconds: null },
    contentType: "text/html",
    bytes: body.length,
    body,
  };
}

function bootstrap(extraField = "") {
  const { pages, initialState } = source.start();
  expect(pages.map((page) => page.url)).toEqual([searchUrl]);
  const page = pages[0];

  if (page === undefined) throw new Error("Expected Genesis search page");

  const makes = Array.from(
    { length: 16 },
    (_, i) => `<option value="Make${i}">Make${i}</option>`,
  ).join("");

  const form = `<html><head><script>var yardconnectPublic = {"ajax_url":"${ajaxUrl}","nonce":"abc123"};</script></head>
    <body><form id="yardconnect-search-form">${extraField}<select name="make">${makes}</select></form></body></html>`;

  return source.read(page, html(searchUrl, form), { state: initialState });
}

describe("Genesis Metal Recycling", () => {
  test("refuses to attribute a new location selector or pinned lot to Madison", async () => {
    await expect(bootstrap('<select name="location"></select>')).rejects.toThrow("location");
    await expect(bootstrap('<input type="hidden" name="lot" value="East">')).rejects.toThrow(
      "location",
    );
  });

  test("posts without a lot and recovers a no-photo vehicle's stock number from its card", async () => {
    const yard = source.yards.kind === "static" ? source.yards.yards[0] : undefined;

    if (yard === undefined) throw new Error("Expected Madison");
    expect(yard).toMatchObject({
      code: "MADISON",
      city: "Madison",
      state: "NC",
      phone: "336-548-0007",
      service: { kind: "both" },
    });

    const result = await bootstrap();
    expect(result.next).toMatchObject([
      {
        method: "POST",
        url: ajaxUrl,
        yardCode: yard.code,
        extraHeaders: { Referer: searchUrl },
        body: new URLSearchParams({
          action: "yardconnect_search_vehicles",
          nonce: "abc123",
          make: "all",
          model: "all",
          view: "grid",
        }).toString(),
      },
    ]);
    const page = result.next?.[0];

    if (page === undefined || result.state === undefined)
      throw new Error("Expected Madison listing");

    const body = html(
      ajaxUrl,
      `<table class="yardconnect-vehicles-table">
      <tr><th>Image</th><th>Make</th><th>Model</th><th>Year</th><th>Engine</th><th>Yard Row</th><th>Date Set</th><th>Stock Number</th></tr>
      <tr><td><span class="yardconnect-no-image-placeholder"></span></td><td>Dodge</td><td>Charger</td><td>2009</td><td></td><td>ROW UNPROCESSED SECTION</td><td>${day}</td><td>290</td></tr>
      </table><div class="yardconnect-vehicles-grid"><div class="yardconnect-vehicle-card">
      <div class="yardconnect-vehicle-card-img" data-vehicle-id="290" data-stock-number="000000000801"></div>
      <h3 class="yardconnect-card-title">2009 Dodge Charger</h3>
      <p class="yardconnect-card-details"><strong>Yard Row:</strong> ROW UNPROCESSED SECTION</p></div></div>`,
    );

    const listing = await source.read(page, body, { state: result.state });
    const car = listing.cars?.[0];

    if (car === undefined) throw new Error("Expected the no-photo row");
    expect(car.identityKey).toBe("000000000801");
    expect(car.photoMirror).toBeUndefined();
    const mapped = source.toVehicle(car.row, yard);

    if (VehicleResult.$is("Rejected")(mapped)) throw new Error(mapped.reason);
    expect(mapped.vehicle).toMatchObject({
      vin: "",
      stockNumber: car.identityKey,
      availableDate: day,
      row: "ROW UNPROCESSED SECTION",
      partsUrl: `${origin}/parts-list/`,
      pricesUrl: `${origin}/parts-list/`,
    });
    expect(VehicleDestination.resolve(mapped.vehicle)).toMatchObject({
      kind: "manual-search",
      href: searchUrl,
    });
  });
});
