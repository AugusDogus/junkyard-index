import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { UPULLITWA_SOURCE } from "./upullitwa.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://go2upullit.com";
const DIR_URL = `${ORIGIN}/inventory/ANY/ANY/?k=1&id=ANY&view=table&pagenum=1`;

describe("UPULLITWA_SOURCE", () => {
  test("defines JJ65, UU43, UU44 yards and maps vehicle fields accurately", () => {
    expect(UPULLITWA_SOURCE.source).toBe("upullitwa");
    expect(UPULLITWA_SOURCE.yards.kind).toBe("static");

    if (UPULLITWA_SOURCE.yards.kind !== "static") return;
    expect(UPULLITWA_SOURCE.yards.yards.map((y) => y.code)).toEqual(["JJ65", "UU43", "UU44"]);
    const pasco = UPULLITWA_SOURCE.yards.yards[0];

    if (pasco === undefined) return;

    const ok = UPULLITWA_SOURCE.toVehicle(
      {
        yardCode: "JJ65",
        year: "2005",
        make: "CHEVROLET",
        model: "SILVERADO 2500 PICKUP",
        row: "3Y-01",
        date: "2026-10-27",
        vin: "1GCHK23245F831138",
        stock: "3B0925",
        freshSet: false,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/jj65/images/3B0925/3B0925_10.jpg",
        maxYear: 2027,
        detailsUrl: null,
      },
      pasco,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.availableDate).toBe("2026-10-27T00:00:00.000Z");
      expect(ok.vehicle.detailsUrl).toBe(
        `${ORIGIN}/inventory/ANY/ANY/?k=1&id=JJ65&view=table&search=1GCHK23245F831138`,
      );
      expect(ok.vehicle.state).toBe("Washington");
      expect(ok.vehicle.stateAbbr).toBe("WA");
    }

    const pre1900 = UPULLITWA_SOURCE.toVehicle(
      {
        yardCode: "JJ65",
        year: "1899",
        make: "FORD",
        model: "TEST",
        row: "1",
        date: "2026-10-27",
        vin: "1GCHK23245F831138",
        stock: "3B0925",
        freshSet: false,
        imageUrl: null,
        maxYear: 2027,
        detailsUrl: null,
      },
      pasco,
    );

    expect(VehicleResult.$is("Rejected")(pre1900)).toBe(true);
  });

  test("fails closed when a known yard disappears from the directory selector", async () => {
    const html = `<html><body><select class="upullsimpleLocation"><option value="ANY" selected>ANY</option><option value="JJ65">Pasco</option></select></body></html>`;

    const recording: RecordedRun = {
      source: "upullitwa",
      day: DAY,
      runId: "upull-missing-yard",
      pages: [
        {
          envelope: {
            version: 1,
            source: "upullitwa",
            day: DAY,
            runId: "upull-missing-yard",
            request: { method: "GET", url: DIR_URL, requestBody: null },
            response: {
              status: 200,
              finalUrl: DIR_URL,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: UPULLITWA_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });
});
