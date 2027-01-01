import { expect, test } from "bun:test";
import { VehicleDestination } from "@junkyard-index/inventory/vehicle-destination";
import { VehicleResult, type PageBody } from "../engine/public.ts";
import { WANGELINSPARTS_SOURCE } from "./wangelinsparts.ts";

const source = WANGELINSPARTS_SOURCE;
const origin = "https://wangelinsparts.com";
const searchUrl = `${origin}/inventory-search/`;
const ajaxUrl = `${origin}/wp-admin/admin-ajax.php`;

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

test("Wangelin's Auto searches all makes and keeps the Davenport stock number", async () => {
  const yard = source.yards.kind === "static" ? source.yards.yards[0] : undefined;

  if (yard === undefined) throw new Error("Expected Davenport");
  expect(yard).toMatchObject({
    code: "DAVENPORT",
    city: "Davenport",
    state: "IA",
    phone: "563-214-5062",
    service: { kind: "self_service" },
  });

  const { pages, initialState } = source.start();
  expect(pages.map((page) => page.url)).toEqual([searchUrl]);
  const [form] = pages;

  if (form === undefined) throw new Error("Expected a search form");

  const makes = Array.from(
    { length: 16 },
    (_, i) => `<option value="Make${i}">Make${i}</option>`,
  ).join("");

  const bootstrap = html(
    searchUrl,
    `<html><head><script>var yardconnectPublic = {"ajax_url":"${ajaxUrl}","nonce":"abc123"};</script></head>
    <body><select name="make">${makes}</select></body></html>`,
  );

  const { next, state } = await source.read(form, bootstrap, { state: initialState });
  expect(next).toMatchObject([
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
  const page = next?.[0];

  if (page === undefined || state === undefined) throw new Error("Expected a listing request");
  const day = new Date().toISOString().slice(0, 10);

  const body = html(
    ajaxUrl,
    `<table class="yardconnect-vehicles-table">
    <tr><th>Image</th><th>Make</th><th>Model</th><th>Year</th><th>Color</th><th>Body Style</th><th>Engine</th><th>Yard Row</th><th>Date Set</th></tr>
    <tr><td><svg data-stock-number="000000002148"></svg></td><td>Chevrolet</td><td>Equinox</td><td>2015</td><td>White</td><td>SUV</td><td>3.6L 6cyl</td><td>YARD 4</td><td>${day}</td></tr>
    </table>`,
  );

  const listing = await source.read(page, body, { state });
  const car = listing.cars?.[0];

  if (car === undefined) throw new Error("Expected the Equinox");
  expect(car.identityKey).toBe("000000002148");
  const mapped = source.toVehicle(car.row, yard);

  if (VehicleResult.$is("Rejected")(mapped)) throw new Error(mapped.reason);
  expect(mapped.vehicle).toMatchObject({
    vin: "",
    stockNumber: car.identityKey,
    availableDate: day,
    row: "YARD 4",
    partsUrl: "https://www.wangelinsauto.com/car-parts",
    pricesUrl: null,
  });
  expect(VehicleDestination.resolve(mapped.vehicle)).toMatchObject({
    kind: "manual-search",
    href: searchUrl,
  });
});
