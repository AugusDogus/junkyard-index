import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import {
  MODERNMUSCLE_SOURCE,
  parseModernmuscleInventory,
  parseModernmuscleOwner,
} from "./modernmuscle.ts";

const DAY: IngestionDay = "2026-12-29";
const OWNER_URL = "https://modernmusclesalvage.com/policies/contact-information";
const FEED_URL = "https://hooks.modernmusclesalvage.com/api/storefront/vehicles";

const CONTACT_HTML =
  "<!doctype html><html><body><h1>Contact Modern Muscle Salvage</h1><p>15980 32 Mile Rd Ray, MI 48096</p></body></html>";

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix = "2C3CDZBT";
  const suffix = `LH${String(100000 + seq).slice(-6)}`;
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

function makeFeed(activeCount: number, excludedCount = 2) {
  const vehicles = [
    ...Array.from({ length: activeCount }, (_, i) => ({
      stock_number: String(2000 + i),
      year: 2020,
      make: "Dodge",
      model: "Challenger R/T",
      vin: makeValidVin(i + 1),
      color: "Red",
      image_urls: [`https://hooks.modernmusclesalvage.com/photos/${2000 + i}.jpg`],
      availability_state: i % 2 === 0 ? "available" : "new_arrival",
      list_visible: true,
      vehicle_cost: 9999,
    })),
    ...Array.from({ length: excludedCount }, (_, i) => ({
      stock_number: `EX-${i + 1}`,
      year: 2019,
      make: "Dodge",
      model: "Charger",
      vin: makeValidVin(500 + i),
      color: "Black",
      image_urls: [],
      availability_state: "sold_out",
      list_visible: false,
    })),
  ];

  return {
    schema_version: 1,
    vehicle_count: vehicles.length,
    listed_vehicle_count: vehicles.filter((v) => v.list_visible).length,
    vehicles,
  };
}

describe("modernmuscle unified-engine source", () => {
  test("validates Ray owner contact, excludes sold_out/unlisted rows, and rejects pagination or count drift", () => {
    expect(parseModernmuscleOwner(CONTACT_HTML).ok).toBe(true);
    expect(parseModernmuscleOwner(CONTACT_HTML.replace("Ray, MI 48096", "Other")).ok).toBe(true);
    expect(parseModernmuscleOwner(CONTACT_HTML.replace("Modern Muscle", "Other")).ok).toBe(false);

    const feed = makeFeed(4, 2);
    const parsed = parseModernmuscleInventory(JSON.stringify(feed));
    expect(parsed.donors).toHaveLength(6);
    expect(parsed.donors.filter((d) => d.status === "active")).toHaveLength(4);
    expect(parsed.donors.filter((d) => d.status === "excluded")).toHaveLength(2);
    expect(JSON.stringify(parsed.donors)).not.toContain("vehicle_cost");

    expect(() => parseModernmuscleInventory(JSON.stringify({ ...feed, next_page: 2 }))).toThrow();
    expect(() =>
      parseModernmuscleInventory(JSON.stringify({ ...feed, vehicle_count: 999 })),
    ).toThrow();
  });

  test("replays end-to-end above minimum floor and skips excluded donors cleanly", async () => {
    const firstReq = MODERNMUSCLE_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("browser");
    expect(firstReq?.extraHeaders?.["Accept-Language"]).toBe("en-US,en;q=0.9");

    const feed = makeFeed(116, 3);

    const recording: RecordedRun = {
      source: "modernmuscle",
      day: DAY,
      runId: "modernmuscle-test",
      pages: [
        {
          envelope: {
            version: 1,
            source: "modernmuscle",
            day: DAY,
            runId: "modernmuscle-test",
            request: { method: "GET", url: OWNER_URL },
            response: {
              status: 200,
              finalUrl: OWNER_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: CONTACT_HTML,
        },
        {
          envelope: {
            version: 1,
            source: "modernmuscle",
            day: DAY,
            runId: "modernmuscle-test",
            request: { method: "GET", url: FEED_URL },
            response: {
              status: 200,
              finalUrl: FEED_URL,
              headers: { "content-type": "application/json" },
            },
          },
          bodyText: JSON.stringify(feed),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: MODERNMUSCLE_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(116);
    expect(res.requestsServed).toBe(2);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }
  });
});
