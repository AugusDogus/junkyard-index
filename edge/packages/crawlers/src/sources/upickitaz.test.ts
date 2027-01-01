import { describe, expect, test } from "bun:test";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleResult, type PageBody } from "../engine/public.ts";
import { UPICKITAZ_SOURCE } from "./upickitaz.ts";

const origin = "https://upickitaz.com";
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

describe("U-Pick-It Arizona", () => {
  test("each search form posts its own lot, nonce and referer", async () => {
    const { pages, initialState } = UPICKITAZ_SOURCE.start();
    expect(pages.map((page) => page.url)).toEqual([
      `${origin}/search-inventory-flagstaff/`,
      `${origin}/search-inventory-prescott/`,
    ]);

    const makes = Array.from(
      { length: 16 },
      (_, i) => `<option value="Make${i}">Make${i}</option>`,
    ).join("");

    for (const [index, page] of pages.entries()) {
      const lot = index === 0 ? "Flagstaff" : "Prescott Valley";
      const nonce = `abcde${index}`;

      const form = `<html><head><script>var yardconnectPublic = {"ajax_url":"${ajaxUrl}","nonce":"${nonce}"};</script></head>
      <body><input type="hidden" name="lot" value="${lot}"/><select name="make">${makes}</select></body></html>`;

      const result = await UPICKITAZ_SOURCE.read(page, html(page.url, form), {
        state: initialState,
      });

      expect(result.next).toMatchObject([
        {
          method: "POST",
          url: ajaxUrl,
          yardCode: lot.toUpperCase(),
          extraHeaders: { Referer: page.url },
          body: new URLSearchParams({
            action: "yardconnect_search_vehicles",
            nonce,
            lot,
            make: "all",
            model: "all",
            view: "grid",
          }).toString(),
        },
      ]);
    }
  });

  test("a no-photo row uses the grid stock number and links to the correct lot", async () => {
    const { yards } = UPICKITAZ_SOURCE;
    const yard = yards.kind === "static" ? yards.yards[1] : undefined;

    if (yard === undefined) throw new Error("Expected Prescott Valley");
    expect(yard).toMatchObject({
      code: "PRESCOTT VALLEY",
      city: "Prescott Valley",
      state: "AZ",
      phone: "928-443-1765",
      service: { kind: "self_service" },
    });

    const body = html(
      ajaxUrl,
      `<table class="yardconnect-vehicles-table">
      <tr><th>Image</th><th>Make</th><th>Model</th><th>Year</th><th>Yard Row</th><th>Date Set</th></tr>
      <tr><td><span class="yardconnect-no-image-placeholder"></span></td><td>Ford</td><td>Ranger</td><td>1996</td><td>YARD 306</td><td>${day}</td></tr>
      </table><div class="yardconnect-vehicles-grid"><div class="yardconnect-vehicle-card">
      <div class="yardconnect-vehicle-card-img" data-vehicle-id="23" data-stock-number="000000029820"></div>
      <h3 class="yardconnect-card-title">1996 Ford Ranger</h3>
      <p class="yardconnect-card-details"><strong>Yard Row:</strong> YARD 306</p></div></div>`,
    );

    const result = await UPICKITAZ_SOURCE.read(
      {
        key: `upickitaz:yard:${yard.code}:page:1`,
        kind: "listing",
        yardCode: yard.code,
        url: ajaxUrl,
        expectedMime: "text/html",
      },
      body,
      { state: { ...UPICKITAZ_SOURCE.start().initialState, ajaxUrl, nonce: "abc123" } },
    );

    const car = result.cars?.[0];

    if (car === undefined) throw new Error("Expected the no-photo row");
    expect(car.identityKey).toBe("000000029820");
    expect(car.photoMirror).toBeUndefined();
    const mapped = UPICKITAZ_SOURCE.toVehicle(car.row, yard);

    if (VehicleResult.$is("Rejected")(mapped)) throw new Error(mapped.reason);
    expect(mapped.vehicle).toMatchObject({
      vin: "",
      stockNumber: car.identityKey,
      imageUrl: null,
      availableDate: day,
      row: "YARD 306",
      partsUrl: `${origin}/parts-pricelist/`,
      pricesUrl: `${origin}/parts-pricelist/`,
    });
    expect(VehicleDestination.resolve(mapped.vehicle)).toMatchObject({
      kind: "manual-search",
      href: `${origin}/search-inventory-prescott/`,
    });
  });
});
