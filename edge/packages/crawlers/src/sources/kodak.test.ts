import { describe, expect, test } from "bun:test";
import { Predicate } from "effect";
import { KODAK_SOURCE } from "./kodak.ts";

const HOME_HTML = `<html><head><link rel="canonical" href="https://kodakauto.co/"></head><body>
Kodak Auto Inc <a href="tel:8654012898">Call</a>
647 Asheville Hwy Strawberry Plains 37871 parts stripped from our Salvage lot. full service salvage yard Pick and Pay here.
<a href="/pull-a-part">Inventory</a></body></html>`;

const INV_HTML = `<html><head><link rel="canonical" href="https://kodakauto.co/pull-a-part"></head><body>
Kodak Auto Inc <a href="tel:8654012898">Call</a>
<h2 data-aid="MENU_SECTION_TITLE_RENDERED">Inventory List</h2>
<h4 data-aid="MENU_SECTION0_ITEM0_TITLE">2016 Ford Escape</h4>
<div data-aid="MENU_SECTION0_ITEM0_DESC"><p>VIN: 1FMCU0GX0GUA00001</p><p>Color: Blue</p><p>Engine: 1.6L</p></div>
<img data-aid="MENU_SECTION0_ITEM0_IMAGE" data-srclazy="https://img1.wsimg.com/isteam/ip/874ec5a1-37b8-4882-b105-804723817fcf/escape.jpg">
</body></html>`;

describe("kodak unified-engine source", () => {
  test("verifies home ownership and parses GoDaddy MENU_SECTION cards with img1.wsimg.com photos", () => {
    const start = KODAK_SOURCE.start();
    const startPage = start.pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const out1 = KODAK_SOURCE.read(
      startPage,
      {
        finalUrl: startPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: HOME_HTML.length,
        body: HOME_HTML,
      },
      { state: undefined },
    );

    if (out1 instanceof Promise) throw new Error("unexpected async");
    const invPage = out1.next?.[0];

    if (invPage === undefined) throw new Error("expected inventory page");
    expect(invPage.url).toBe("https://kodakauto.co/pull-a-part");

    const out2 = KODAK_SOURCE.read(
      invPage,
      {
        finalUrl: invPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: INV_HTML.length,
        body: INV_HTML,
      },
      { state: undefined },
    );

    if (out2 instanceof Promise) throw new Error("unexpected async");
    expect(out2.cars?.length).toBe(1);
    const yard = KODAK_SOURCE.yards.kind === "static" ? KODAK_SOURCE.yards.yards[0] : undefined;
    const firstCar = out2.cars?.[0];

    if (yard === undefined || firstCar === undefined) throw new Error("expected yard and car");
    const veh = KODAK_SOURCE.toVehicle(firstCar.row, yard);
    expect(Predicate.isTagged("Accepted")(veh)).toBe(true);

    if (Predicate.isTagged("Accepted")(veh)) {
      expect(veh.vehicle.imageUrl).toBe(
        "https://img1.wsimg.com/isteam/ip/874ec5a1-37b8-4882-b105-804723817fcf/escape.jpg",
      );
      expect(veh.vehicle.color).toBe("Blue");
      expect(veh.vehicle.engine).toBe("1.6L");
    }
  });
});
