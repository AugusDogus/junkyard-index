import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import type { IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { JANDJ_SOURCE, finalizeJandjDonors, foldJandjProductsPage } from "./jandj.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://jandjautowrecking.com";

function makeValidVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix = "1FA6P8CF";
  const suffix = `L5${String(100000 + seq).slice(-6)}`;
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

function makePartProduct(
  id: number,
  vin: string,
  overrides?: {
    readonly createdAt?: string;
    readonly stock?: string;
    readonly year?: string;
    readonly make?: string;
    readonly model?: string;
    readonly trim?: string;
    readonly litres?: string;
  },
) {
  return {
    id,
    created_at: overrides?.createdAt ?? "2026-12-20T12:00:00-05:00",
    tags: [
      `donor_vehicle.vin_${vin}`,
      `donor_vehicle.veh_production_year_${overrides?.year ?? "2020"}`,
      `donor_vehicle.veh_make_${overrides?.make ?? "Ford"}`,
      `donor_vehicle.veh_model_${overrides?.model ?? "Mustang"}`,
      `donor_vehicle.veh_submodel_${overrides?.trim ?? "GT"}`,
      `stock_id_${overrides?.stock ?? `JJ${id}`}`,
      "donor_vehicle.veh_exterior_color_Blue",
      `donor_vehicle.veh_engine_size_litres_${overrides?.litres ?? "5"}`,
      "donor_vehicle.veh_transmission_type_Manual",
    ],
  };
}

function pageEntry(page: number, products: readonly unknown[]): RecordedPageEntry {
  const url = `${ORIGIN}/products.json?limit=250&page=${page}`;

  return {
    envelope: {
      version: 1,
      source: "jandj",
      day: DAY,
      runId: "jandj-test",
      request: { method: "GET", url },
      response: { status: 200, finalUrl: url, headers: { "content-type": "application/json" } },
    },
    bodyText: JSON.stringify({ products }),
  };
}

describe("jandj unified-engine source", () => {
  test("aggregates parts across pages by VIN, preserves literal '0' values, and counts missing VINs", () => {
    const vinA = makeValidVin(1);
    const vinConflict = makeValidVin(2);

    const p1 = foldJandjProductsPage(
      {},
      JSON.stringify({
        products: [
          makePartProduct(1, vinA, {
            createdAt: "2026-12-22T00:00:00Z",
            stock: "JJ200",
            trim: "0",
            litres: "5",
          }),
          makePartProduct(2, vinConflict, { year: "2019", model: "Mustang" }),
          { id: 3, created_at: "2026-12-20T00:00:00Z", tags: ["no-vin-here"] },
        ],
      }),
      1,
    );

    expect(p1.productsWithoutVin).toBe(1);

    const p2 = foldJandjProductsPage(
      p1.acc,
      JSON.stringify({
        products: [
          makePartProduct(4, vinA, { createdAt: "2026-12-18T00:00:00Z", stock: "JJ100" }),
          makePartProduct(5, vinConflict, { year: "2021", model: "Mustang" }),
        ],
      }),
      2,
    );

    const donors = finalizeJandjDonors(p2.acc);
    expect(donors).toHaveLength(2);

    const a = donors.find((d) => d.vin === vinA);
    expect(a?.stockNumber).toBe("JJ100");
    expect(a?.availableDate).toBe("2026-12-18");
    expect(a?.engine).toBe("5.0L");
    expect(a?.trim).toBe("0");
    expect(a?.reasons).toHaveLength(0);

    const c = donors.find((d) => d.vin === vinConflict);
    expect(c?.reasons).toContain("conflicting-donor-claim");
  });

  test("sends browser UA profile with Accept-Language and passes normal full-page -> short-page -> empty EOF", async () => {
    const firstReq = JANDJ_SOURCE.start().pages[0];
    expect(firstReq?.userAgentProfile).toBe("browser");
    expect(firstReq?.extraHeaders?.["Accept-Language"]).toBe("en-US,en;q=0.9");

    const page1Products = Array.from({ length: 250 }, (_, i) =>
      makePartProduct(i + 1, makeValidVin(i + 1), { stock: `ST${1000 + i}` }),
    );

    const page2Products = Array.from({ length: 141 }, (_, i) =>
      makePartProduct(251 + i, makeValidVin(251 + i), { stock: `ST${2000 + i}` }),
    );

    const recording: RecordedRun = {
      source: "jandj",
      day: DAY,
      runId: "jandj-test",
      pages: [pageEntry(1, page1Products), pageEntry(2, page2Products), pageEntry(3, [])],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: JANDJ_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(391);
    expect(res.requestsServed).toBe(3);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("AcceptedYard")(outcome)).toBe(true);
    }

    expect(res.vehicles[0]?.vehicle).toMatchObject({
      source: "jandj",
      locationCode: "marshallville",
      stateAbbr: "OH",
      make: "Ford",
      model: "Mustang",
      trim: "GT",
      engine: "5.0L",
      transmission: "Manual",
    });
  });

  test("fails closed on empty page after full 250-product page (transient empty or early truncation), short page before non-empty page, and stripped tags", async () => {
    const fullPage = (pageOffset: number) =>
      Array.from({ length: 250 }, (_, i) =>
        makePartProduct(pageOffset * 250 + i + 1, makeValidVin(pageOffset * 250 + i + 1), {
          stock: `ST${10000 + pageOffset * 250 + i}`,
        }),
      );

    // (a) Single-shot empty page 3 after full 250-product page 2 triggers confirmation re-check
    // and fails closed when page 3 returns products on confirmation.
    const transientEmptyRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JANDJ_SOURCE,
        recording: {
          source: "jandj",
          day: DAY,
          runId: "jandj-transient-empty",
          pages: [
            pageEntry(1, fullPage(0)),
            pageEntry(2, fullPage(1)),
            pageEntry(3, []),
            pageEntry(3, fullPage(2)),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(transientEmptyRes.finalOutcome)).toBe(true);
    expect(transientEmptyRes.requestsServed).toBe(4);

    // (a2) Persistent empty page 3 after full 250-product page 2 with prior live count 1494 fails closed.
    const earlyTruncRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JANDJ_SOURCE,
        priorState: { priorCountsByYard: new Map([["marshallville", 1494]]) },
        recording: {
          source: "jandj",
          day: DAY,
          runId: "jandj-early-empty",
          pages: [
            pageEntry(1, fullPage(0)),
            pageEntry(2, fullPage(1)),
            pageEntry(3, []),
            pageEntry(3, []),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(earlyTruncRes.finalOutcome)).toBe(true);
    expect(earlyTruncRes.requestsServed).toBe(4);

    // (b) Short page 1 (200 < 250) followed by non-empty page 2 fails closed.
    const shortMidRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JANDJ_SOURCE,
        recording: {
          source: "jandj",
          day: DAY,
          runId: "jandj-short-mid",
          pages: [
            pageEntry(1, fullPage(0).slice(0, 200)),
            pageEntry(2, fullPage(1).slice(0, 110)),
            pageEntry(3, []),
          ],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(shortMidRes.finalOutcome)).toBe(true);

    // (c) Stripped tags (>5% products missing parseable VIN across >= 100 products) fails closed.
    const strippedPage2 = Array.from({ length: 141 }, (_, i) =>
      i < 25
        ? { id: 5000 + i, created_at: "2026-12-20T12:00:00-05:00", tags: [] }
        : makePartProduct(5000 + i, makeValidVin(5000 + i), { stock: `ST${5000 + i}` }),
    );

    const strippedTagsRes = await Effect.runPromise(
      replayRecordedRun({
        definition: JANDJ_SOURCE,
        recording: {
          source: "jandj",
          day: DAY,
          runId: "jandj-stripped-tags",
          pages: [pageEntry(1, fullPage(0)), pageEntry(2, strippedPage2), pageEntry(3, [])],
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(strippedTagsRes.finalOutcome)).toBe(true);
  });
});
