import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { HAGERMAN_SOURCE } from "./hagerman.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://hagermanparts.com";

function htmlPage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "hagerman",
      day: DAY,
      runId: "hagerman-test",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=UTF-8" },
      },
    },
    bodyText,
  };
}

describe("hagerman unified-engine source", () => {
  test("verifies profile, single-page catalog, heavy truck detail, and HTP imagehost URL", async () => {
    const profileHtml = [
      '<!doctype html><html><body><article id="post-21">',
      "Contact Hagerman, Inc. Umatilla Office 82891 Bud Draper Rd Umatilla, OR 97882 Phone: 541-922-6455 Toll-Free: 866-922-6455 Email: office@hagermanparts.com Salem Office 11000 Portland Road NE Salem, OR 97305 Phone: 503-289-0637 We are a family owned and operated business.",
      "</article></body></html>",
    ].join("");

    const detailUrl = `${ORIGIN}/item/international/9200/dismantled-vehicles/1125862/1/8012/`;

    const catalogHtml = [
      '<!doctype html><html><body><article id="post-64">',
      '<form method="get">',
      '<select name="part_type"><option value="99000" selected>Dismantled Vehicles</option></select>',
      '<select name="make_manufacturer"><option value="">All</option></select>',
      '<select name="model"><option value="">All</option></select>',
      '<select name="year_start"><option value="0">All</option></select>',
      '<select name="year_end"><option value="0">All</option></select>',
      '<select name="orderby"><option value="">Default</option></select>',
      '<input name="keywords" value="" /><input name="vendor" value="" /><input name="store" value="" />',
      "</form>",
      "<p>Showing all 1 results</p>",
      '<span aria-current="page">1</span>',
      '<div id="column-item">',
      `<a href="/item/international/9200/dismantled-vehicles/1125862/1/8012">img</a>`,
      `<h3><a href="/item/international/9200/dismantled-vehicles/1125862/1/8012">2007 INTERNATIONAL 9200 Dismantled Vehicles</a></h3>`,
      `<a href="${detailUrl}">View Details</a>`,
      '<div class="e64-e62">#T8012</div>',
      '<div class="e64-e71">Make</div><div class="e64-e73">INTERNATIONAL</div>',
      '<div class="e64-e71">Model</div><div class="e64-e73">9200</div>',
      '<div class="e64-e71">Year</div><div class="e64-e73">2007</div>',
      "</div></article></body></html>",
    ].join("");

    const photo = "https://imagehost.heavytruckparts.net/full_image/TRUCK_1125862_1_8012_1.jpg";

    const detailHtml = [
      `<!doctype html><html><head><link rel="canonical" href="${detailUrl.slice(0, -1)}" /></head><body>`,
      '<article id="post-72"><div class="e72-e18">',
      '<div class="e72-e21">INTERNATIONAL 9200 2007 Dismantled Vehicles</div>',
      '<div class="e72-e20">Tag #: T8012</div>',
      '<div class="e72-e34">82891 Bud Draper Rd UMATILLA, OR</div>',
      '<div class="e72-e43">Vehicle Make</div><div class="e72-e45">INTERNATIONAL</div>',
      '<div class="e72-e43">Vehicle Model</div><div class="e72-e45">9200</div>',
      '<div class="e72-e43">Year</div><div class="e72-e45">2007</div>',
      '<div class="e72-e43">VIN</div><div class="e72-e45">2HSCEAPR97C400001</div>',
      `</div><img class="htp_img" src="${photo}" /></article></body></html>`,
    ].join("");

    const recording: RecordedRun = {
      source: "hagerman",
      day: DAY,
      runId: "hagerman-test",
      pages: [
        htmlPage(`${ORIGIN}/contact-hagerman/`, profileHtml),
        htmlPage(`${ORIGIN}/shop/?part_type=99000`, catalogHtml),
        htmlPage(detailUrl, detailHtml),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: HAGERMAN_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe("2HSCEAPR97C400001");
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(photo);
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("T8012");

    expect(HAGERMAN_SOURCE.site.userAgentProfile).toBe("bot");

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes.some(VerifiedYardOutcomes.$is("AcceptedYard"))).toBe(true);
    }
  });

  test("attaches stockNumber on rejected detail observations", async () => {
    const detailUrl = `${ORIGIN}/item/international/9200/dismantled-vehicles/1125862/1/8012/`;

    const badDetailHtml = [
      `<!doctype html><html><head><link rel="canonical" href="${detailUrl.slice(0, -1)}" /></head><body>`,
      '<article id="post-72"><div class="e72-e18">',
      '<div class="e72-e21">INTERNATIONAL 9200 2007 Dismantled Vehicles</div>',
      '<div class="e72-e20">Tag #: T8012</div>',
      '<div class="e72-e34">82891 Bud Draper Rd UMATILLA, OR</div>',
      '<div class="e72-e43">Vehicle Make</div><div class="e72-e45">INTERNATIONAL</div>',
      '<div class="e72-e43">Vehicle Model</div><div class="e72-e45">9200</div>',
      '<div class="e72-e43">Year</div><div class="e72-e45">2007</div>',
      '<div class="e72-e43">VIN</div><div class="e72-e45">SHORT</div>',
      "</div></article></body></html>",
    ].join("");

    const outcome = await HAGERMAN_SOURCE.read(
      {
        key: "hagerman:detail:8012",
        kind: "detail",
        url: detailUrl,
        expectedMime: "text/html",
        yardCode: "umatilla",
      },
      {
        finalUrl: detailUrl,
        status: 200,
        fetchedAt: Date.now(),
        cache: { cfCacheStatus: null, ageSeconds: null },
        contentType: "text/html",
        bytes: badDetailHtml.length,
        body: badDetailHtml,
      },
      {
        state: {
          membersByUrl: {
            [detailUrl]: {
              id: "8012",
              url: detailUrl,
              stock: "T8012",
              title: "2007 INTERNATIONAL 9200 Dismantled Vehicles",
              year: "2007",
              make: "INTERNATIONAL",
              model: "9200",
            },
          },
        },
      },
    );

    expect(outcome.rejected?.length).toBe(1);
    expect(outcome.rejected?.[0]?.context?.stockNumber).toBe("T8012");
  });
});
