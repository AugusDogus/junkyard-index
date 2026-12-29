import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { PICKAPARTVA_SOURCE } from "./pickapartva.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://pickapartva.com";
const PAGE1 = `${ORIGIN}/inventory/ANY/ANY/?k=1&id=ANY&pagenum=1`;

describe("PICKAPARTVA_SOURCE", () => {
  test("defines TT87 and UU81 yards and maps Pick-A-Part VA card fields", () => {
    expect(PICKAPARTVA_SOURCE.source).toBe("pickapartva");
    expect(PICKAPARTVA_SOURCE.site.limits?.spacingMs?.value).toBe(3_500);
    expect(PICKAPARTVA_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
    expect(PICKAPARTVA_SOURCE.yards.kind).toBe("static");

    if (PICKAPARTVA_SOURCE.yards.kind !== "static") return;
    expect(PICKAPARTVA_SOURCE.yards.yards.map((y) => y.code)).toEqual(["TT87", "UU81"]);
    const fred = PICKAPARTVA_SOURCE.yards.yards[0];

    if (fred === undefined) return;

    const ok = PICKAPARTVA_SOURCE.toVehicle(
      {
        yardCode: "TT87",
        cardId: "PAP166348",
        stock: "PAP166348",
        year: "2009",
        make: "LAND ROVER",
        model: "LR3",
        vin: "2HGFA16869H320430",
        row: "998",
        setDate: "2026-04-09",
        imageUrl:
          "https://da8h1v3w8q6n5.cloudfront.net/tt87/images/PAP166348/PAP166348-1-P3S7PW_1.jpg",
        detailsUrl: `${PAGE1}#PAP166348`,
      },
      fred,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.make).toBe("Land Rover");
      expect(ok.vehicle.availableDate).toBe("2026-04-09T00:00:00.000Z");
      expect(ok.vehicle.detailsUrl).toBe(`${PAGE1}#PAP166348`);
    }

    const undatedProcessing = PICKAPARTVA_SOURCE.toVehicle(
      {
        yardCode: "TT87",
        cardId: "PAP016029",
        stock: "PAP016029",
        year: "2011",
        make: "HONDA",
        model: "CIVIC",
        vin: "1HGCM82633A004352",
        row: "PROCESSING",
        setDate: "",
        imageUrl: null,
        detailsUrl: `${PAGE1}#PAP016029`,
      },
      fred,
    );

    expect(VehicleResult.$is("Accepted")(undatedProcessing)).toBe(true);

    if (VehicleResult.$is("Accepted")(undatedProcessing)) {
      expect(undatedProcessing.vehicle.row).toBe("PROCESSING");
      expect(undatedProcessing.vehicle.availableDate).toBeNull();
    }
  });

  test("fails closed when iisupullurgid or owner footer changes", async () => {
    const recording: RecordedRun = {
      source: "pickapartva",
      day: DAY,
      runId: "papva-scope-fail",
      pages: [
        {
          envelope: {
            version: 1,
            source: "pickapartva",
            day: DAY,
            runId: "papva-scope-fail",
            request: { method: "GET", url: PAGE1, requestBody: null },
            response: {
              status: 200,
              finalUrl: PAGE1,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: `<html><head><script>var iisupullurgid = 'WRONG';</script></head><body>Changed</body></html>`,
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: PICKAPARTVA_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      for (const outcome of res.finalOutcome.outcomes) {
        expect(VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
      }
    }
  });
});
