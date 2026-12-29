import { describe, expect, test } from "bun:test";
import { Predicate } from "effect";
import { MCCAULEY_SOURCE } from "./mccauley.ts";

const OWNER_FOOTER = "5156 Rt 66 New Bethlehem, PA 16242, US 814-297-0163 Junkyard, Salvage Yard";

describe("mccauley unified-engine source", () => {
  test("queues cross-origin fatcow detail pages before current-list page and rejects unnamed two-MDX donor", () => {
    const start = MCCAULEY_SOURCE.start();
    const startPage = start.pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const indexHtml = `<html><head><title>Parts Vehicles - Mccauleys Auto Llc</title></head><body>${OWNER_FOOTER}
<a href="http://mccauleysautocom.fatcow.com/mccauleysauto/parts-03-acura-mdx.html">2003 Acura MDX</a></body></html>`;

    const out1 = MCCAULEY_SOURCE.read(
      startPage,
      {
        finalUrl: startPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: indexHtml.length,
        body: indexHtml,
      },
      { state: start.initialState },
    );

    if (out1 instanceof Promise) throw new Error("unexpected async");
    expect(out1.next?.map((p) => p.key)).toEqual(["mccauley:detail:0", "mccauley:current"]);

    const detailPage = out1.next?.[0];

    if (detailPage === undefined || out1.state === undefined)
      throw new Error("expected detail page");

    const detailHtml = `<html><body><p>MCCAULEY'S AUTO parts</p><h2>2003 ACURA MDX</h2>
<div class="paragraph">2003 ACURA MDX AWD (SILVER)<br>Transmission: Automatic<br>VIN: 2HNYD18823H500001<br>We have two of these 03' MDX's</div></body></html>`;

    const out2 = MCCAULEY_SOURCE.read(
      detailPage,
      {
        finalUrl: detailPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: detailHtml.length,
        body: detailHtml,
      },
      { state: out1.state },
    );

    if (out2 instanceof Promise) throw new Error("unexpected async");
    expect(out2.cars?.length).toBe(1);
    expect(out2.rejected?.length).toBe(1);

    const yard =
      MCCAULEY_SOURCE.yards.kind === "static" ? MCCAULEY_SOURCE.yards.yards[0] : undefined;

    const firstCar = out2.cars?.[0];

    if (yard === undefined || firstCar === undefined) throw new Error("expected yard and car");

    const veh = MCCAULEY_SOURCE.toVehicle(firstCar.row, yard);
    expect(Predicate.isTagged("Accepted")(veh)).toBe(true);

    if (Predicate.isTagged("Accepted")(veh)) {
      expect(veh.vehicle.make).toBe("Acura");
      expect(veh.vehicle.model).toBe("MDX");
      expect(veh.vehicle.color).toBe("Silver");
      expect(veh.vehicle.transmission).toBe("Automatic");
    }
  });
});
