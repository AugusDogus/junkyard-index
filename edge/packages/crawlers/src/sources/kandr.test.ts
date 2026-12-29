import { describe, expect, test } from "bun:test";
import { KANDR_SOURCE } from "./kandr.ts";

describe("kandr unified-engine source", () => {
  test("validates search form defaults, extracts heavy-truck HTP image URL, and quarantines refrigerator cabinet", () => {
    const controlsHtml = `<html><head><title>Search - K&amp;R Truck Parts</title></head><body>
<form class="heavysearch-form" method="get" action="/results-page/">
  <input name="page_number" value="1">
  <input name="keywords" value="">
  <select name="part_type"><option value="99994">Vehicles For Parts</option><option value="99992">Dismantled Vehicles</option></select>
  <input name="manufacturer" value="">
  <input name="model" value="">
  <input name="category" value="">
  <input name="year_start" value="0">
  <input name="year_end" value="0">
  <input name="sortby" value="price">
  <input name="sortorder" value="DESC">
  <input name="zip" value="">
  <input name="distance" value="">
  <input name="result_size" value="25">
</form></body></html>`;

    const start = KANDR_SOURCE.start();
    const startPage = start.pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const out = KANDR_SOURCE.read(
      startPage,
      {
        finalUrl: startPage.url,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: controlsHtml.length,
        body: controlsHtml,
      },
      { state: start.initialState },
    );

    if (out instanceof Promise) throw new Error("unexpected async");
    expect(out.next?.length).toBe(2);

    const yard = KANDR_SOURCE.yards.kind === "static" ? KANDR_SOURCE.yards.yards[0] : undefined;

    if (yard === undefined) throw new Error("expected yard");

    const good = KANDR_SOURCE.toVehicle(
      {
        id: "6483483/1/90001",
        url: "https://kandrtruckparts.com/results-page/?page_number=1&part_type=99994&more=6483483%2F1%2F90001",
        category: "99994",
        cardTitles: [
          "2018 FREIGHTLINER CASCADIA Vehicles For Parts",
          "2018 FREIGHTLINER CASCADIA Vehicles For Parts",
        ],
        cardYear: ["2018"],
        cardMake: ["FREIGHTLINER"],
        cardModel: ["CASCADIA"],
        cardTags: ["KR-901"],
        detailTitle: "2018 FREIGHTLINER CASCADIA Vehicles For Parts",
        detailFields: {
          Year: ["2018"],
          "Vehicle Make": ["FREIGHTLINER"],
          "Vehicle Model": ["CASCADIA"],
          "Part Manufacturer": ["FREIGHTLINER"],
          "Part Model": ["CASCADIA"],
          VIN: ["3AKJHHDR8JSJW0001"],
          "Tag #": ["KR-901"],
          "Available Quantity": ["1"],
        },
        descriptions: ["Good donor truck."],
        imageUrl: "https://imagehost.heavytruckparts.net/p_6483483_1_90001_1.jpg",
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
      },
      yard,
    );

    expect(good._tag).toBe("Accepted");

    const fridge = KANDR_SOURCE.toVehicle(
      {
        id: "6483483/1/81643",
        url: "https://kandrtruckparts.com/results-page/?page_number=1&part_type=99994&more=6483483%2F1%2F81643",
        category: "99994",
        cardTitles: [
          "2018 FREIGHTLINER CASCADIA Vehicles For Parts",
          "2018 FREIGHTLINER CASCADIA Vehicles For Parts",
        ],
        cardYear: ["2018"],
        cardMake: ["FREIGHTLINER"],
        cardModel: ["CASCADIA"],
        cardTags: [],
        detailTitle: "2018 FREIGHTLINER CASCADIA Vehicles For Parts",
        detailFields: {
          Year: ["2018"],
          "Vehicle Make": ["FREIGHTLINER"],
          "Vehicle Model": ["CASCADIA"],
          VIN: ["3AKJHHDR8JSJW0002"],
        },
        descriptions: ["Used refrigerator cabinet."],
        imageUrl: null,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
      },
      yard,
    );

    expect(fridge._tag).toBe("Rejected");
  });
});
