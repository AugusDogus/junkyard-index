import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { CensusVehicle, IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import {
  HAWAIIPARTS_SOURCE,
  parseHawaiipartsInventory,
  parseHawaiipartsOwner,
} from "./hawaiiparts.ts";

const DAY: IngestionDay = "2026-12-29";
const OWNER_URL = "https://aloha.parts/";
const CATALOG_URL = "https://aloha.parts/pages/yard";

const OWNER_JSONLD = [
  '"streetAddress": "91-222 Olai St"',
  '"addressLocality": "Kapolei"',
  '"addressRegion": "HI"',
  '"postalCode": "96707"',
].join(",");

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix = "SALCP2BG";
  const suffix = `GH${String(600000 + seq).slice(-6)}`;
  const draft = `${prefix}0${suffix}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;

  return `${prefix}${rem === 10 ? "X" : String(rem)}${suffix}`;
}

function makeYardHtml(
  count: number,
  opts?: {
    readonly countAttr?: number;
    readonly loc?: string;
    readonly duplicateFirstVinOnLastCard?: boolean;
  },
) {
  const total = opts?.countAttr ?? count;
  const loc = opts?.loc ?? "📍 Kapolei, Oahu";

  const cards = Array.from({ length: count }, (_, idx) => {
    const vinIndex = opts?.duplicateFirstVinOnLastCard === true && idx === count - 1 ? 1 : idx + 1;
    const vin = makeValidVin(vinIndex);
    const encoded = btoa(vin);

    return [
      `<article id="car-${idx + 1}" class="hp-ycar" data-year="2020" data-make="Land Rover" data-model="Discovery Sport" data-v="${encoded}">`,
      '  <h2 class="hp-ycar__t"><a href="#">2020 Land Rover Discovery Sport</a></h2>',
      '  <button class="hp-ycar__vin">Show VIN</button>',
      `  <span class="hp-ycar__loc">${loc}</span>`,
      '  <img src="https://cdn.shopify.com/s/files/car.jpg" />',
      "</article>",
    ].join("\n");
  });

  return [
    "<!doctype html><html><head>",
    `<script type="application/ld+json">{${OWNER_JSONLD}}</script>`,
    "</head><body><p>Hawaii Parts</p>",
    `<span id="hpy-count" data-total="${total}">${total} cars in the yard</span>`,
    `<div id="hpy-grid">${cards.join("\n")}</div>`,
    "</body></html>",
  ].join("\n");
}

describe("hawaiiparts unified-engine source", () => {
  test("validates Kapolei JSON-LD owner and decodes base64 VINs into ?car= URLs", () => {
    const html = makeYardHtml(15);
    expect(parseHawaiipartsOwner(html).ok).toBe(true);
    expect(parseHawaiipartsOwner(html.replace("91-222 Olai St", "Other St")).ok).toBe(true);
    expect(parseHawaiipartsOwner(html.replaceAll("Hawaii Parts", "Other Parts")).ok).toBe(false);

    const parsed = parseHawaiipartsInventory(html);
    expect(parsed.donors).toHaveLength(15);
    expect(parsed.claimedTotal).toBeUndefined();
    expect(parsed.donors[0]?.detailsUrl).toBe(
      `${CATALOG_URL}?car=${makeValidVin(1).toLowerCase()}`,
    );
  });

  test("fails closed on count mismatch, truncated HTML, or injected pagination", () => {
    expect(() => parseHawaiipartsInventory(makeYardHtml(15, { countAttr: 16 }))).toThrow();
    expect(() => parseHawaiipartsInventory(makeYardHtml(15).slice(0, -20))).toThrow();
    expect(() =>
      parseHawaiipartsInventory(
        makeYardHtml(15).replace(
          'id="hpy-grid">',
          'id="hpy-grid"><a rel="next" href="?page=2">Next</a>',
        ),
      ),
    ).toThrow();
  });

  test("rejects non-Kapolei card location and accepts valid yard end-to-end", async () => {
    const tampa = parseHawaiipartsInventory(makeYardHtml(2, { loc: "📍 Tampa, Florida" }));
    expect(tampa.donors[0]?.reasons).toContain("unverified-physical-yard");

    const html = makeYardHtml(16);

    const recording: RecordedRun = {
      source: "hawaiiparts",
      day: DAY,
      runId: "hawaiiparts-test",
      pages: [
        {
          envelope: {
            version: 1,
            source: "hawaiiparts",
            day: DAY,
            runId: "hawaiiparts-test",
            request: { method: "GET", url: OWNER_URL },
            response: {
              status: 200,
              finalUrl: OWNER_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
        {
          envelope: {
            version: 1,
            source: "hawaiiparts",
            day: DAY,
            runId: "hawaiiparts-test",
            request: { method: "GET", url: CATALOG_URL },
            response: {
              status: 200,
              finalUrl: CATALOG_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: HAWAIIPARTS_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(16);
    expect(res.requestsServed).toBe(2);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }
  });

  test("repeated card with duplicate VIN does not keep departed prior cars alive", async () => {
    const firstReq = HAWAIIPARTS_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("browser");
    expect(firstReq?.extraHeaders?.["Accept-Language"]).toBe("en-US,en;q=0.9");

    // 16 cards where card 16 duplicates card 1's VIN -> 15 unique active vehicles.
    const html = makeYardHtml(16, { duplicateFirstVinOnLastCard: true });
    const departedVin = makeValidVin(900);

    const departedPrior: CensusVehicle = {
      source: "hawaiiparts",
      vin: departedVin,
      year: 2019,
      make: "Land Rover",
      model: "Discovery Sport",
      color: null,
      stockNumber: null,
      imageUrl: null,
      availableDate: null,
      locationCode: "kapolei",
      locationName: "Hawaii Parts",
      locationCity: "Kapolei",
      state: "Hawaii",
      stateAbbr: "HI",
      lat: 21.299403051719,
      lng: -158.099812773634,
      section: null,
      row: null,
      space: null,
      detailsUrl: `${CATALOG_URL}?car=${departedVin.toLowerCase()}`,
      partsUrl: null,
      pricesUrl: null,
      engine: null,
      trim: null,
      transmission: null,
    };

    const recording: RecordedRun = {
      source: "hawaiiparts",
      day: DAY,
      runId: "hawaiiparts-dup-card",
      pages: [
        {
          envelope: {
            version: 1,
            source: "hawaiiparts",
            day: DAY,
            runId: "hawaiiparts-dup-card",
            request: { method: "GET", url: OWNER_URL },
            response: {
              status: 200,
              finalUrl: OWNER_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
        {
          envelope: {
            version: 1,
            source: "hawaiiparts",
            day: DAY,
            runId: "hawaiiparts-dup-card",
            request: { method: "GET", url: CATALOG_URL },
            response: {
              status: 200,
              finalUrl: CATALOG_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: HAWAIIPARTS_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([["kapolei", 16]]),
          priorVehiclesByYard: new Map([["kapolei", [departedPrior]]]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(15);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)) {
        expect(outcome.keptVehicles).toHaveLength(0);
      }
    }
  });
});
