import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry } from "../testing/replay.ts";
import { WHITEBRADSTREET_SOURCE } from "./whitebradstreet.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://white-bradstreet.com";

const OWNER_FOOTER = [
  "<p>White &amp; Bradstreet</p>",
  '<a href="https://maps.app.goo.gl/Ufxo1ycqWZjpHmtX8">1020 Weeks Mills Rd, Augusta, ME 04330, United States</a>',
  '<a href="tel:207-622-2622">207-622-2622</a>',
].join("");

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "whitebradstreet",
      day: DAY,
      runId: "wb-source-test",
      request: { method: "GET", url },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8" },
      },
    },
    bodyText,
  };
}

describe("White & Bradstreet source module", () => {
  test("configures 4s pacing and verifies Augusta ownership plus Now Wrecking detail control across 127+ trucks", async () => {
    expect(WHITEBRADSTREET_SOURCE.site.pacing).toBe("end-to-start");
    expect(WHITEBRADSTREET_SOURCE.site.limits?.spacingMs?.value).toBe(4_000);
    expect(WHITEBRADSTREET_SOURCE.yards.kind).toBe("static");

    const total = 127;
    const lastPage = Math.ceil(total / 25);
    const pages: RecordedPageEntry[] = [];

    for (let p = 1; p <= lastPage; p += 1) {
      const start = (p - 1) * 25 + 1;
      const end = Math.min(p * 25, total);
      const cards: string[] = [];

      for (let idx = start; idx <= end; idx += 1) {
        const id = String(197000 + idx);
        const vin = `1FVACWDT9GH${String(100000 + idx).slice(-6)}`;

        cards.push(
          [
            '<div class="list-item">',
            `<a href="/truck-description/?truck=${id}"><img data-src="https://images.truckpartsinventory.com/trucks/28272/${id}.jpg" /></a>`,
            `<h2><a href="/truck-description/?truck=${id}">2016 Freightliner M2 106</a></h2>`,
            "<div><h6>Truck Make:</h6></div><div><p>Freightliner</p></div>",
            "<div><h6>Truck Model:</h6></div><div><p>M2 106</p></div>",
            `<div><h6>Vin Number:</h6></div><div><p>${vin}</p></div>`,
            `<div><h6>Lot Number:</h6></div><div><p>WB-${idx}</p></div>`,
            "<div><h6>Condition:</h6></div><div><p>Salvage</p></div>",
            "<div><h6>Engine Model:</h6></div><div><p>ISB6.7</p></div>",
            `<a href="/truck-description/?truck=${id}">Details</a>`,
            "</div>",
          ].join(""),
        );
      }

      const nav =
        p < lastPage
          ? `<a href="${ORIGIN}/trucks/?f-condition=nw&page_number=${p + 1}">Next Page</a>` +
            `<a href="${ORIGIN}/trucks/?f-condition=nw&page_number=${lastPage}">Last Page</a>`
          : "";

      const pager = `<ul class="pagination"><span class="pagination-info">${start}-${end} of ${total}</span><li class="active">${p}</li>${nav}</ul>`;

      const url =
        p === 1
          ? `${ORIGIN}/trucks/?f-condition=nw`
          : `${ORIGIN}/trucks/?f-condition=nw&page_number=${p}`;

      pages.push(
        rec(
          url,
          `<!doctype html><html><body>${OWNER_FOOTER}<div class="filter-title">Current Filters</div><div class="filter-list">Condition: Salvage</div><div class="well"></div>${pager}${cards.join("")}${pager}</body></html>`,
        ),
      );

      if (p === 1) {
        pages.push(
          rec(
            `${ORIGIN}/truck-description/?truck=197001`,
            [
              `<!doctype html><html><body>${OWNER_FOOTER}`,
              "<h1>Lot #WB-1 - Now Wrecking</h1>",
              '<div class="detail-title">VIN</div><div class="detail-description">1FVACWDT9GH100001</div>',
              '<div class="detail-title">Year</div><div class="detail-description">2016</div>',
              '<div class="detail-title">Make</div><div class="detail-description">Freightliner</div>',
              '<div class="detail-title">Model</div><div class="detail-description">M2 106</div>',
              '<div class="detail-title">Lot Number</div><div class="detail-description">WB-1</div>',
              "</body></html>",
            ].join(""),
          ),
        );
      }
    }

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: WHITEBRADSTREET_SOURCE,
        recording: {
          source: "whitebradstreet",
          day: DAY,
          runId: "wb-test",
          pages,
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(127);
    expect(res.vehicles[0]?.vehicle.vin).toBe("1FVACWDT9GH100001");
    expect(res.vehicles[0]?.vehicle.engine).toBe("ISB6.7");
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("WB-1");
  });

  test("holds yard when the page no longer names White & Bradstreet", async () => {
    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: WHITEBRADSTREET_SOURCE,
        recording: {
          source: "whitebradstreet",
          day: DAY,
          runId: "wb-owner-fail",
          pages: [
            rec(
              `${ORIGIN}/trucks/?f-condition=nw`,
              "<!doctype html><html><body>Moved</body></html>",
            ),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (!ChunkRunOutcome.$is("Failed")(res.finalOutcome)) return;

    const out = res.finalOutcome.outcomes?.[0];
    expect(out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)).toBe(true);

    if (out !== undefined && VerifiedYardOutcomes.$is("KeptYard")(out)) {
      expect(out.reason).toBe("owner-or-config-changed");
    }
  });
});
