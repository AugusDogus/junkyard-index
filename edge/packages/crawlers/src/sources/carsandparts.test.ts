import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import {
  CARSANDPARTS_SOURCE,
  parseCarsandpartsInventory,
  parseCarsandpartsOwner,
} from "./carsandparts.ts";

const DAY: IngestionDay = "2026-12-29";
const OWNER_URL = "https://www.carsandpartshub.com/collections/donor-cars";
const CATALOG_URL = `${OWNER_URL}/products.json?limit=250&page=1`;

const OWNER_HTML =
  "<!doctype html><html><body><h1>CarsAndPartsHub</h1><p>Every part we sell came off one of these cars, dismantled by hand in Lumberton, NJ.</p><p>Browse donor cars</p></body></html>";

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix = "WBAJA5C5";
  const suffix = `KB${String(100000 + seq).slice(-6)}`;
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

function makeProduct(i: number, available = true) {
  const hex = String(i).padStart(12, "0");

  return {
    id: 1000 + i,
    handle: `vehicle-11111111-2222-3333-4444-${hex}`,
    tags: [
      "type_VEHICLE",
      `vin_${makeValidVin(i)}`,
      "year_2018",
      "year_2019",
      "year_2020",
      "veh_production_year_2019",
      "make_BMW",
      "veh_make_BMW",
      "model_530i xDrive",
      "veh_model_530i xDrive",
      `stock_id_${5000 + i}`,
      "veh_exterior_color_Black",
    ],
    variants: [{ available }],
    images: [{ src: `https://cdn.shopify.com/s/files/donor-${i}.jpg` }],
  };
}

describe("carsandparts unified-engine source", () => {
  test("parses production year instead of fitment years and filters excluded unavailable donors", () => {
    expect(parseCarsandpartsOwner(OWNER_HTML).ok).toBe(true);
    expect(parseCarsandpartsOwner(OWNER_HTML.replace("Lumberton", "Camden")).ok).toBe(false);

    const parsed = parseCarsandpartsInventory(
      JSON.stringify({ products: [makeProduct(1, true), makeProduct(2, false)] }),
    );

    expect(parsed.donors).toHaveLength(2);
    expect(parsed.donors[0]?.year).toBe("2019");
    expect(parsed.donors[0]?.status).toBe("active");
    expect(parsed.donors[1]?.status).toBe("excluded");
  });

  test("fails closed on full 250-item page, duplicate handles, or missing type_VEHICLE tag", () => {
    const full = Array.from({ length: 250 }, (_, i) => makeProduct(i + 1));
    expect(() => parseCarsandpartsInventory(JSON.stringify({ products: full }))).toThrow();

    const p1 = makeProduct(1);
    expect(() =>
      parseCarsandpartsInventory(JSON.stringify({ products: [p1, { ...p1, id: 9999 }] })),
    ).toThrow();

    const nonVehicle = { ...p1, tags: p1.tags.filter((t) => t !== "type_VEHICLE") };
    expect(() => parseCarsandpartsInventory(JSON.stringify({ products: [nonVehicle] }))).toThrow();
  });

  test("replays end-to-end above minimum floor and publishes exact normalized records", async () => {
    const firstReq = CARSANDPARTS_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("browser");
    expect(firstReq?.extraHeaders?.["Accept-Language"]).toBe("en-US,en;q=0.9");

    const products = Array.from({ length: 26 }, (_, i) => makeProduct(i + 1, true));

    const recording: RecordedRun = {
      source: "carsandparts",
      day: DAY,
      runId: "carsandparts-test",
      pages: [
        {
          envelope: {
            version: 1,
            source: "carsandparts",
            day: DAY,
            runId: "carsandparts-test",
            request: { method: "GET", url: OWNER_URL },
            response: {
              status: 200,
              finalUrl: OWNER_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: OWNER_HTML,
        },
        {
          envelope: {
            version: 1,
            source: "carsandparts",
            day: DAY,
            runId: "carsandparts-test",
            request: { method: "GET", url: CATALOG_URL },
            response: {
              status: 200,
              finalUrl: CATALOG_URL,
              headers: { "content-type": "application/json" },
            },
          },
          bodyText: JSON.stringify({ products }),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: CARSANDPARTS_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(26);
    expect(res.requestsServed).toBe(2);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    expect(res.vehicles[0]?.vehicle).toMatchObject({
      source: "carsandparts",
      locationCode: "lumberton",
      stateAbbr: "NJ",
      year: 2019,
      make: "BMW",
      model: "530i xDrive",
      color: "Black",
      stockNumber: "5001",
    });
  });
});
