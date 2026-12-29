import { describe, expect, test } from "bun:test";
import { COUTU_SOURCE } from "./coutu.ts";

const FOOTER =
  '<footer>Truck Country 1535 W Main St Willimantic, CT 06226 <a href="tel:860-423-6004">Call</a></footer>';

describe("coutu unified-engine source", () => {
  test("traverses home -> makes -> models -> model page and quarantines same-page VIN conflicts", () => {
    const start = COUTU_SOURCE.start();

    const mkBody = (body: string, url: string) => ({
      finalUrl: url,
      status: 200,
      fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: body.length,
      body,
    });

    const startPage = start.pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const homeHtml = `<html><body><main><section id="about">About Our Work Truck Parts Yard at our Willimantic, Connecticut warehouse</section></main>${FOOTER}</body></html>`;

    const o1 = COUTU_SOURCE.read(startPage, mkBody(homeHtml, startPage.url), {
      state: start.initialState,
    });

    if (o1 instanceof Promise) throw new Error("unexpected async");
    expect(o1.next?.[0]?.url).toBe("https://www.truckcountry.us/browse");

    const modelHtml = `<html><body><main>
<nav><a href="/">Home</a><a href="/browse">Browse</a><a href="/browse/ford">FORD</a><a href="/browse/ford/f350">F350</a></nav>
<h1>Browse FORD F350</h1>
<button id="tab-vehicles">Browse by Vehicles (3)</button>
<div id="view-vehicles"><div>
  <div><span>Stock #S1</span><span>2018</span><h3>2018 FORD F350</h3><span>VIN</span><span>1FT8W3BT1JEB00001</span><img src="https://truckcountry.s3.amazonaws.com/vehicle/1_01.jpg"><a href="/browse/vehicle/S1">See Parts</a></div>
  <div><span>Stock #S2</span><span>2016</span><h3>2016 FORD F350</h3><span>VIN</span><span>1FT8W3BT9GEB00002</span><a href="/browse/vehicle/S2">See Parts</a></div>
  <div><span>Stock #S2</span><span>2014</span><h3>2014 FORD F350</h3><span>VIN</span><span>1FT8W3BT9GEB00002</span><a href="/browse/vehicle/S2">See Parts</a></div>
</div></div>
</main>${FOOTER}</body></html>`;

    const modelOut = COUTU_SOURCE.read(
      {
        key: "coutu:model:/browse/ford/f350",
        kind: "listing",
        url: "https://www.truckcountry.us/browse/ford/f350",
        expectedMime: "text/html",
        yardCode: "willimantic",
      },
      mkBody(modelHtml, "https://www.truckcountry.us/browse/ford/f350"),
      {
        state: {
          makeLabels: ["FORD"],
          makeByPath: { "/browse/ford": "FORD" },
          pendingMakePaths: [],
          modelByPath: { "/browse/ford/f350": { make: "FORD", model: "F350" } },
          pendingModelPaths: ["/browse/ford/f350"],
          vinClaims: {},
          destToVin: {},
        },
      },
    );

    if (modelOut instanceof Promise) throw new Error("unexpected async");
    expect(modelOut.cars?.length).toBe(1);
    expect(modelOut.rejected?.length).toBe(1);
    expect(modelOut.rejected?.[0]?.vin).toBe("1FT8W3BT9GEB00002");
    expect(modelOut.rejected?.[0]?.context?.stockNumber).toBe("S2");
    expect(modelOut.cars?.[0]?.row.imageUrl).toBe(
      "https://truckcountry.s3.amazonaws.com/vehicle/1_01.jpg",
    );
  });

  test("quarantines cross-page year/make conflicts and rejected-on-page-A VINs with stockNumber attached", () => {
    const mkBody = (body: string, url: string) => ({
      finalUrl: url,
      status: 200,
      fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: body.length,
      body,
    });

    const pageAHtml = `<html><body><main>
<nav><a href="/">Home</a><a href="/browse">Browse</a><a href="/browse/chevrolet">CHEVROLET</a><a href="/browse/chevrolet/c30">C30</a></nav>
<h1>Browse CHEVROLET C30</h1>
<button id="tab-vehicles">Browse by Vehicles (2)</button>
<div id="view-vehicles"><div>
  <div><span>Stock #STK-CONFLICT</span><span>1984</span><h3>1984 CHEVROLET C30</h3><span>VIN</span><span>1GBJR34K7KJ100699</span><a href="/browse/vehicle/235750">See Parts</a></div>
  <div><span>Stock #STK-REJ</span><span>2013</span><h3>2013 FORD F450</h3><span>VIN</span><span>1FT8W4DT6DEB83720</span><a href="/browse/vehicle/240001">See Parts</a></div>
</div></div>
</main>${FOOTER}</body></html>`;

    const pageBHtml = `<html><body><main>
<nav><a href="/">Home</a><a href="/browse">Browse</a><a href="/browse/ford">FORD</a><a href="/browse/ford/f450">F450</a></nav>
<h1>Browse FORD F450</h1>
<button id="tab-vehicles">Browse by Vehicles (3)</button>
<div id="view-vehicles"><div>
  <div><span>Stock #STK-CONFLICT</span><span>1989</span><h3>1989 FORD F450</h3><span>VIN</span><span>1GBJR34K7KJ100699</span><a href="/browse/vehicle/235750">See Parts</a></div>
  <div><span>Stock #STK-REJ</span><span>2013</span><h3>2013 FORD F450</h3><span>VIN</span><span>1FT8W4DT6DEB83720</span><a href="/browse/vehicle/240001">See Parts</a></div>
  <div><span>Stock #STK-CLEAN</span><span>2018</span><h3>2018 FORD F450</h3><span>VIN</span><span>1FT8W3BT1JEB00001</span><a href="/browse/vehicle/240002">See Parts</a></div>
</div></div>
</main>${FOOTER}</body></html>`;

    const initState = {
      makeLabels: ["CHEVROLET", "FORD"],
      makeByPath: { "/browse/chevrolet": "CHEVROLET", "/browse/ford": "FORD" },
      pendingMakePaths: [],
      modelByPath: {
        "/browse/chevrolet/c30": { make: "CHEVROLET", model: "C30" },
        "/browse/ford/f450": { make: "FORD", model: "F450" },
      },
      pendingModelPaths: ["/browse/chevrolet/c30", "/browse/ford/f450"],
      vinClaims: {},
      destToVin: {},
    };

    const outA = COUTU_SOURCE.read(
      {
        key: "coutu:model:/browse/chevrolet/c30",
        kind: "listing",
        url: "https://www.truckcountry.us/browse/chevrolet/c30",
        expectedMime: "text/html",
        yardCode: "willimantic",
      },
      mkBody(pageAHtml, "https://www.truckcountry.us/browse/chevrolet/c30"),
      { state: initState },
    );

    if (outA instanceof Promise || outA.state === undefined) throw new Error("expected state");
    expect(outA.cars).toBeUndefined();

    const outB = COUTU_SOURCE.read(
      {
        key: "coutu:model:/browse/ford/f450",
        kind: "listing",
        url: "https://www.truckcountry.us/browse/ford/f450",
        expectedMime: "text/html",
        yardCode: "willimantic",
      },
      mkBody(pageBHtml, "https://www.truckcountry.us/browse/ford/f450"),
      { state: outA.state },
    );

    if (outB instanceof Promise) throw new Error("unexpected async");
    expect(outB.cars?.map((c) => c.row.rawVin)).toEqual(["1FT8W3BT1JEB00001"]);
    const rejByVin = new Map((outB.rejected ?? []).map((r) => [r.vin, r]));
    expect(rejByVin.get("1GBJR34K7KJ100699")?.context?.stockNumber).toBe("STK-CONFLICT");
    expect(rejByVin.get("1FT8W4DT6DEB83720")?.context?.stockNumber).toBe("STK-REJ");
  });
});
