import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { GRANDPAJOHNS_SOURCE } from "./grandpajohns.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://grandpajohnsautoparts.com";

describe("GRANDPAJOHNS_SOURCE", () => {
  test("enforces check-digit VIN validation and WI25 yard metadata", () => {
    expect(GRANDPAJOHNS_SOURCE.source).toBe("grandpajohns");
    expect(GRANDPAJOHNS_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(60_000);
    expect(GRANDPAJOHNS_SOURCE.yards.kind).toBe("static");

    if (GRANDPAJOHNS_SOURCE.yards.kind !== "static") return;
    const yard = GRANDPAJOHNS_SOURCE.yards.yards[0];
    expect(yard?.code).toBe("WI25");
    expect(yard?.phone).toBeNull();
    expect(yard?.initialMinimumCount).toBe(212);

    if (yard === undefined) return;

    const valid = GRANDPAJOHNS_SOURCE.toVehicle(
      {
        yardCode: "WI25",
        year: "2012",
        make: "HONDA",
        model: "CIVIC",
        row: "04",
        date: "2026-12-28",
        vin: "1HGCM82633A004352",
        stock: "260123",
        freshSet: false,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/wi25/images/260123/260123-1-ABC12_1.jpg",
        maxYear: 2100,
        detailsUrl: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(valid)).toBe(true);

    const badCheckDigit = GRANDPAJOHNS_SOURCE.toVehicle(
      {
        yardCode: "WI25",
        year: "2012",
        make: "HONDA",
        model: "CIVIC",
        row: "04",
        date: "2026-12-28",
        vin: "1HGCM82643A004352",
        stock: "260123",
        freshSet: false,
        imageUrl: null,
        maxYear: 2100,
        detailsUrl: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Rejected")(badCheckDigit)).toBe(true);
  });

  test("holds yard when owner page changes", async () => {
    const recording: RecordedRun = {
      source: "grandpajohns",
      day: DAY,
      runId: "gj-owner-fail",
      pages: [
        {
          envelope: {
            version: 1,
            source: "grandpajohns",
            day: DAY,
            runId: "gj-owner-fail",
            request: { method: "GET", url: `${ORIGIN}/`, requestBody: null },
            response: {
              status: 200,
              finalUrl: `${ORIGIN}/`,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: "<html><body>Moved away</body></html>",
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: GRANDPAJOHNS_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("owner-or-config-changed");
      }
    }
  });
});
