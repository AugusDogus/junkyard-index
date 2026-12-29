import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { EWEPULLET_SOURCE } from "./ewepullet.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://ewepullet.com";
const PAGE1 = `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&pagenum=1`;

describe("EWEPULLET_SOURCE", () => {
  test("maps check-digit VIN, sourceMake, photo, and search detailsUrl", () => {
    expect(EWEPULLET_SOURCE.source).toBe("ewepullet");
    expect(EWEPULLET_SOURCE.yards.kind).toBe("static");

    if (EWEPULLET_SOURCE.yards.kind !== "static") return;
    const yard = EWEPULLET_SOURCE.yards.yards[0];
    expect(yard?.code).toBe("garretson");
    expect(yard?.initialMinimumCount).toBe(359);

    if (yard === undefined) return;

    const ok = EWEPULLET_SOURCE.toVehicle(
      {
        yardCode: "garretson",
        year: "2016",
        make: "NISSAN",
        model: "PATHFINDER",
        row: "UP08D-26",
        date: "2026-08-24",
        vin: "5N1AR2MMXGC629045",
        stock: "LJ6450",
        freshSet: false,
        imageUrl: "https://www.nordstromsauto.com/carphotos/202L/LJ6450-202L.jpg",
        maxYear: 2027,
        detailsUrl: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.sourceMake).toBe("NISSAN");
      expect(ok.vehicle.availableDate).toBe("2026-08-24");
      expect(ok.vehicle.detailsUrl).toBe(
        `${ORIGIN}/inventory/ANY/ANY/?k=1&search=5N1AR2MMXGC629045`,
      );
    }
  });

  test("fails closed when iisupullurgid PP93 is missing or page 1 returns No Results Found", async () => {
    for (const html of [
      `<html><head><script>var iisupullurgid = 'WRONG';</script></head><body>No Results Found</body></html>`,
      `<html><head><script>var iisupullurgid = 'PP93';</script></head><body>No Results Found</body></html>`,
    ]) {
      const recording: RecordedRun = {
        source: "ewepullet",
        day: DAY,
        runId: "ewe-fail-closed",
        pages: [
          {
            envelope: {
              version: 1,
              source: "ewepullet",
              day: DAY,
              runId: "ewe-fail-closed",
              request: { method: "GET", url: PAGE1, requestBody: null },
              response: {
                status: 200,
                finalUrl: PAGE1,
                headers: { "content-type": "text/html" },
              },
            },
            bodyText: html,
          },
        ],
      };

      const res = await Effect.runPromise(
        replayRecordedRun({ definition: EWEPULLET_SOURCE, recording }),
      );

      expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

      if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
        const outcome = res.finalOutcome.outcomes[0];
        expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
      }
    }
  });
});
