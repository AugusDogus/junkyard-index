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

  test("fails closed when stated category match total changes mid-crawl", () => {
    const buildListPage = (pageNum: number, total: number, startIdx: number, count: number) => {
      const endIdx = startIdx + count - 1;

      const rows = Array.from({ length: count }, (_, i) => {
        const id = `6483483/1/${90000 + startIdx + i}`;
        const href = `/results-page/?page_number=${pageNum}&amp;keywords=&amp;part_type=99994&amp;manufacturer=&amp;model=&amp;category=&amp;year_start=0&amp;year_end=0&amp;sortby=price&amp;sortorder=DESC&amp;zip=&amp;distance=&amp;result_size=25&amp;more=${encodeURIComponent(id)}`;

        return `<tr class="header" id="${encodeURIComponent(id)}"><td><h2>2018 FREIGHTLINER CASCADIA Vehicles For Parts</h2><a href="${href}">More</a></td></tr><tr class="bodyTop"><td>840 Interchange Drive Holland, MI 49423 616-392-8377 <h2>2018 FREIGHTLINER CASCADIA Vehicles For Parts</h2><a href="${href}">Info</a><a href="${href}">View</a></td></tr><tr class="bodyBottom"><td></td></tr>`;
      }).join("");

      const nextLink =
        pageNum === 1
          ? `<a href="/results-page/?page_number=2&amp;keywords=&amp;part_type=99994&amp;manufacturer=&amp;model=&amp;category=&amp;year_start=0&amp;year_end=0&amp;sortby=price&amp;sortorder=DESC&amp;zip=&amp;distance=&amp;result_size=25">Next &raquo;</a>`
          : "";

      const pager = `<p class="heavysearch-results-pagination">${nextLink}</p>`;

      return `<html><head><title>Search - K&amp;R Truck Parts</title></head><body><section class="heavysearch-results"><h1 class="heavysearch-results-heading">Vehicles For Parts</h1><p class="heavysearch-results-summary">Your search has ${total} matches. Now showing results ${startIdx} through ${endIdx}.</p>${pager}<table class="heavysearch-results-table">${rows}</table>${pager}</section></body></html>`;
    };

    const url1 =
      "https://kandrtruckparts.com/results-page/?page_number=1&keywords=&part_type=99994&manufacturer=&model=&category=&year_start=0&year_end=0&sortby=price&sortorder=DESC&zip=&distance=&result_size=25";

    const page1Html = buildListPage(1, 37, 1, 25);

    const out1 = KANDR_SOURCE.read(
      {
        key: "kandr:list:0:1",
        kind: "directory",
        url: url1,
        expectedMime: "text/html",
        yardCode: "holland",
      },
      {
        finalUrl: url1,
        status: 200,
        fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: page1Html.length,
        body: page1Html,
      },
      { state: { cardsByUrl: {}, totalsByCategory: {} } },
    );

    if (out1 instanceof Promise || out1.state === undefined) throw new Error("expected state");
    const state1 = out1.state;
    const page2Req = out1.next?.find((p) => p.key === "kandr:list:99994:2");

    if (page2Req === undefined) throw new Error("expected page 2 request");

    const driftedPage2Html = buildListPage(2, 36, 26, 11);
    expect(() =>
      KANDR_SOURCE.read(
        page2Req,
        {
          finalUrl: page2Req.url,
          status: 200,
          fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
          cache: { cfCacheStatus: null, ageSeconds: null },
          contentType: "text/html",
          bytes: driftedPage2Html.length,
          body: driftedPage2Html,
        },
        { state: state1 },
      ),
    ).toThrow(/stated total changed mid-crawl/iu);
  });

  test("a new street in Holland still reads, and a card or detail page in another town stops the yard", () => {
    const id = "6483483/1/90001";

    const url =
      "https://kandrtruckparts.com/results-page/?page_number=1&keywords=&part_type=99994&manufacturer=&model=&category=&year_start=0&year_end=0&sortby=price&sortorder=DESC&zip=&distance=&result_size=25";

    const detailUrl = `${url}&more=${encodeURIComponent(id)}`;
    const title = "2018 FREIGHTLINER CASCADIA Vehicles For Parts";

    const page = (body: string) =>
      `<html><head><title>Search - K&amp;R Truck Parts</title></head><body>${body}</body></html>`;

    const listHtml = (place: string) => {
      const link = `<a href="${detailUrl.replaceAll("&", "&amp;")}">More</a>`;
      const pager = '<p class="heavysearch-results-pagination"></p>';

      return page(
        `<section class="heavysearch-results"><h1 class="heavysearch-results-heading">Vehicles For Parts</h1><p class="heavysearch-results-summary">Your search has 1 matches. Now showing results 1 through 1.</p>${pager}<table class="heavysearch-results-table"><tr class="header" id="${encodeURIComponent(id)}"><td><h2>${title}</h2>${link}</td></tr><tr class="bodyTop"><td>${place} <h2>${title}</h2>${link}${link}</td></tr><tr class="bodyBottom"><td></td></tr></table>${pager}</section>`,
      );
    };

    const detailHtml = (place: string) =>
      page(
        `<h1 class="heavysearch-results-heading">${title}</h1><div class="heavysearch-results-moredetails-cnt"><p>Good donor truck.</p>${place}</div>`,
      );

    const read = (pageUrl: string, key: string, body: string) => {
      const out = KANDR_SOURCE.read(
        { key, kind: "directory", url: pageUrl, expectedMime: "text/html", yardCode: "holland" },
        {
          finalUrl: pageUrl,
          status: 200,
          fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
          cache: { cfCacheStatus: null, ageSeconds: null },
          contentType: "text/html",
          bytes: body.length,
          body,
        },
        {
          state: {
            cardsByUrl: {
              [detailUrl]: {
                id,
                category: "99994",
                titles: [title, title],
                year: ["2018"],
                make: ["FREIGHTLINER"],
                model: ["CASCADIA"],
                tags: [],
              },
            },
            totalsByCategory: {},
          },
        },
      );

      if (out instanceof Promise) throw new Error("unexpected async");

      return out;
    };

    const moved = "12 New Road, Holland, MI 49499";

    expect(read(url, "kandr:list:0:1", listHtml(moved)).next).toHaveLength(1);
    expect(read(detailUrl, "kandr:detail", detailHtml(moved)).cars).toHaveLength(1);

    for (const foreign of ["12 Other Road, Lansing, MI 48901", "12 Foreign Rd"]) {
      expect(() => read(url, "kandr:list:0:1", listHtml(foreign))).toThrow(/Holland, MI yard/u);
      expect(() => read(detailUrl, "kandr:detail", detailHtml(foreign))).toThrow(
        /Holland, MI yard/u,
      );
    }
  });
});
