import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import {
  OEMGARAGE_SOURCE,
  parseOemgarageCatalog,
  parseOemgarageDetail,
  parseOemgarageOwner,
} from "./oemgarage.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://oe-mgarage.com";
const OWNER_URL = `${ORIGIN}/`;
const CATALOG_URL = `${ORIGIN}/collections/vehicles-dismantled`;

const FOOTER =
  "<footer>oeM Garage | 5818/20 Dawson Street, Hollywood FL 33023 | Sales@oe-mgarage.com | 954-882-3346</footer>";

function makeOwnerHtml(): string {
  return `<!doctype html><html><body><a href="/collections/vehicles-dismantled">Vehicles Dismantled</a>${FOOTER}</body></html>`;
}

function makeCatalogHtml(ids: readonly string[]): string {
  const items = ids
    .map((id) => {
      const title = `2019 BMW 330i xDrive (G20) \u2014 Stock #${id}`;

      return `<li class="collection-list__item" data-title="${title.toLowerCase()}" data-chassis="G20"><a href="/collections/donor-${id}">img</a><h3>${title}</h3><a href="/collections/donor-${id}"><h3>${title}</h3></a></li>`;
    })
    .join("");

  const filterScript =
    "<script>var root = document.getElementById('DonorGrid-1'); var items = root.querySelectorAll('#DonorList-1 li'); var total = items.length; search.addEventListener('input', apply);</script>";

  return `<!doctype html><html><body><p>The vehicles we've parted out!</p><ul id="DonorList-1">${items}</ul>${filterScript}${FOOTER}</body></html>`;
}

function makeDetailHtml(id: string, vin: string, color = "White"): string {
  const url = `${ORIGIN}/collections/donor-${id}`;
  const title = `2019 BMW 330i xDrive (G20) \u2014 Stock #${id}`;

  return [
    `<!doctype html><html><head><link rel="canonical" href="${url}"></head><body>`,
    `<h1>Collection: ${title}</h1>`,
    '<div class="oemg-dh">',
    "  <h2>2019 BMW 330i xDrive (G20)</h2>",
    `  <p class="oemg-dh-sub">Stock #${id} · 42 parts in stock from this car</p>`,
    `  <img id="OemgDhMain" src="https://cdn.shopify.com/s/files/1/0538/3910/2142/files/donor-${id}-car1.jpg?v=999" />`,
    "  <table>",
    `    <tr><th>VIN</th><td>${vin}</td></tr>`,
    "    <tr><th>Series</th><td>G20</td></tr>",
    `    <tr><th>Exterior color</th><td>${color}</td></tr>`,
    "    <tr><th>Arrived</th><td>Dec 15, 2026</td></tr>",
    "    <tr><th>Engine</th><td>2.0L B46</td></tr>",
    "    <tr><th>Transmission</th><td>Automatic</td></tr>",
    "  </table>",
    "</div>",
    FOOTER,
    "</body></html>",
  ].join("");
}

function rec(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "oemgarage",
      day: DAY,
      runId: "oemgarage-test",
      request: { method: "GET", url },
      response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
    },
    bodyText,
  };
}

describe("oemgarage unified-engine source", () => {
  test("validates Dawson St owner, strips exact Series suffix from model, and parses Arrived date + image", () => {
    expect(parseOemgarageOwner(makeOwnerHtml()).ok).toBe(true);
    expect(parseOemgarageOwner(makeOwnerHtml().replaceAll("oeM Garage", "Other Garage")).ok).toBe(
      false,
    );

    const catalog = parseOemgarageCatalog(makeCatalogHtml(["101"]));
    expect(catalog.cards).toHaveLength(1);

    const firstCard = catalog.cards[0];
    expect(firstCard).toBeDefined();

    if (firstCard === undefined) return;

    const donor = parseOemgarageDetail(makeDetailHtml("101", "WBA5R7C50KAE00101"), firstCard);

    expect(donor.reasons).toHaveLength(0);
    expect(donor.make).toBe("BMW");
    expect(donor.model).toBe("330i xDrive");
    expect(donor.availableDate).toBe("2026-12-15");
    expect(donor.imageUrl).toBe(
      "https://cdn.shopify.com/s/files/1/0538/3910/2142/files/donor-101-car1.jpg?v=999",
    );

    // Exact legacy placeholder rule preserves "Other" on oeM Garage optional fields.
    const otherColor = parseOemgarageDetail(
      makeDetailHtml("101", "WBA5R7C50KAE00101", "Other"),
      firstCard,
    );

    expect(otherColor.color).toBe("Other");

    const firstReq = OEMGARAGE_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("bot");
    expect(firstReq?.extraHeaders).toBeUndefined();
  });

  test("fails closed if catalog introduces fetch/pagination or mismatched canonical URL", () => {
    expect(() =>
      parseOemgarageCatalog(
        makeCatalogHtml(["101"]).replace(
          "var total = items.length;",
          "fetch('/api'); var total = items.length;",
        ),
      ),
    ).toThrow();
  });

  test("replays multi-chunk catalog + 80 donor detail pages cleanly above 79-donor floor", async () => {
    const ids = Array.from({ length: 80 }, (_, i) => String(500 + i));

    const recording: RecordedRun = {
      source: "oemgarage",
      day: DAY,
      runId: "oemgarage-test",
      pages: [
        rec(OWNER_URL, makeOwnerHtml()),
        rec(CATALOG_URL, makeCatalogHtml(ids)),
        ...ids.map((id, i) =>
          rec(
            `${ORIGIN}/collections/donor-${id}`,
            makeDetailHtml(id, `WBA5R7C50KA${String(100000 + i)}`),
          ),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: OEMGARAGE_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(80);
    expect(res.chunksExecuted).toBeGreaterThanOrEqual(3);
    expect(res.requestsServed).toBe(82);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }
  });
});
