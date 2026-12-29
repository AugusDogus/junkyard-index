import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { EWEPULLET_SOURCE } from "./ewepullet.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://ewepullet.com";
const PAGE1 = `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&pagenum=1`;
const PAGE2 = `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&pagenum=2`;

function makePage(url: string, bodyText: string): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "ewepullet",
      day: DAY,
      runId: "ewe-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html" },
      },
    },
    bodyText,
  };
}

describe("EWEPULLET_SOURCE", () => {
  test("maps check-digit VIN, sourceMake, photo, search detailsUrl, and bot UA profile", () => {
    expect(EWEPULLET_SOURCE.source).toBe("ewepullet");
    expect(EWEPULLET_SOURCE.site.userAgentProfile).toBe("bot");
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

  test("sends JunkyardIndex/1.0 and Cache-Control: no-cache, and fails closed on short page 1 without pager, mixed iisupullurgid, or repeated page 2", async () => {
    const oneRow = `<tr><th></th><td>2016</td><td>NISSAN</td><td>PATHFINDER</td><td>UP08D-26</td><td>2026-08-24</td><td>5N1AR2MMXGC629045</td><td>LJ6450</td><td></td></tr>`;

    const tableOf = (rows: string) =>
      `<table class="IISUpullTable"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody>${rows}</tbody></table>`;

    const seenHeaders: { readonly ua: string | null; readonly cc: string | null }[] = [];

    // 1. Short page 1 with missing pager must fail closed, and verify headers on wire!
    const shortNoPager: RecordedRun = {
      source: "ewepullet",
      day: DAY,
      runId: "ewe-no-pager",
      pages: [
        makePage(
          PAGE1,
          `<html><head><script>var iisupullurgid = 'PP93';</script></head><body>${tableOf(oneRow)}</body></html>`,
        ),
      ],
    };

    const noPagerRes = await Effect.runPromise(
      replayRecordedRun({
        definition: EWEPULLET_SOURCE,
        recording: shortNoPager,
        wrapFetch: (base) => async (u, init) => {
          const h = new Headers(init?.headers);
          seenHeaders.push({ ua: h.get("user-agent"), cc: h.get("cache-control") });

          return base(u, init);
        },
      }),
    );

    expect(seenHeaders[0]).toEqual({ ua: "JunkyardIndex/1.0", cc: "no-cache" });
    expect(ChunkRunOutcome.$is("Failed")(noPagerRes.finalOutcome)).toBe(true);

    // 2. Second mismatched iisupullurgid on page must fail closed!
    const nav1 = `<nav class="iis-upull-pagination-wrapper"><ul><li class="active"><a href="${PAGE1}">1</a></li></ul></nav>`;

    const mixedScope: RecordedRun = {
      source: "ewepullet",
      day: DAY,
      runId: "ewe-mixed-scope",
      pages: [
        makePage(
          PAGE1,
          `<html><head><script>var iisupullurgid = 'PP93'; var iisupullurgid = 'XX99';</script></head><body>${nav1}${tableOf(oneRow)}</body></html>`,
        ),
      ],
    };

    const mixedRes = await Effect.runPromise(
      replayRecordedRun({ definition: EWEPULLET_SOURCE, recording: mixedScope }),
    );

    expect(ChunkRunOutcome.$is("Failed")(mixedRes.finalOutcome)).toBe(true);

    // 3. Page 2 repeating page 1's 500 rows must fail closed!
    const rows500 = Array.from(
      { length: 500 },
      (_, i) =>
        `<tr><th></th><td>2016</td><td>NISSAN</td><td>PATHFINDER</td><td>UP08D-26</td><td>2026-08-24</td><td>5N1AR2MMXGC629045</td><td>LJ${6000 + i}</td><td></td></tr>`,
    ).join("");

    const navP1 = `<nav class="iis-upull-pagination-wrapper"><ul><li class="active"><a href="${PAGE1}">1</a></li><li><a href="${PAGE2}">2</a></li><li><a href="${PAGE2}">Next &raquo;</a></li></ul></nav>`;
    const navP2 = `<nav class="iis-upull-pagination-wrapper"><ul><li><a href="${PAGE1}">1</a></li><li class="active"><a href="${PAGE2}">2</a></li></ul></nav>`;

    const repeatRec: RecordedRun = {
      source: "ewepullet",
      day: DAY,
      runId: "ewe-repeat-p2",
      pages: [
        makePage(
          PAGE1,
          `<html><head><script>var iisupullurgid = 'PP93';</script></head><body>${navP1}${tableOf(rows500)}</body></html>`,
        ),
        makePage(
          PAGE2,
          `<html><head><script>var iisupullurgid = 'PP93';</script></head><body>${navP2}${tableOf(rows500)}</body></html>`,
        ),
      ],
    };

    const repeatRes = await Effect.runPromise(
      replayRecordedRun({ definition: EWEPULLET_SOURCE, recording: repeatRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(repeatRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(repeatRes.finalOutcome)) {
      const outcome = repeatRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });
});
