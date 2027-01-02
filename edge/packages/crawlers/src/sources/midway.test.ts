import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { MIDWAY_SOURCE } from "./midway.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://midwayupull.com";

describe("MIDWAY_SOURCE", () => {
  test("defines all 3 yards and maps Midway vehicle fields accurately", () => {
    expect(MIDWAY_SOURCE.source).toBe("midway");
    expect(MIDWAY_SOURCE.site.limits?.spacingMs?.value).toBe(3_500);
    expect(MIDWAY_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
    expect(MIDWAY_SOURCE.yards.kind).toBe("static");

    if (MIDWAY_SOURCE.yards.kind !== "static") return;
    expect(MIDWAY_SOURCE.yards.yards.map((y) => y.code)).toEqual(["MO38", "MO09", "OO95"]);
    const tulsa = MIDWAY_SOURCE.yards.yards[2];

    if (tulsa === undefined) return;

    const ok = MIDWAY_SOURCE.toVehicle(
      {
        yardCode: "OO95",
        year: "2014",
        make: "HONDA",
        model: "ACCORD",
        row: "18",
        date: "2026-12-20",
        vin: "1HGCM82633A004352",
        stock: "T12345",
        freshSet: false,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/oo95/images/T12345/T12345_1.jpg",
        maxYear: 2100,
        detailsUrl: `${ORIGIN}/inventory/ANY/ANY/?k=1&id=OO95&view=table`,
      },
      tulsa,
    );

    expect(VehicleResult.$is("Accepted")(ok)).toBe(true);

    if (VehicleResult.$is("Accepted")(ok)) {
      expect(ok.vehicle.availableDate).toBe("2026-12-20T00:00:00.000Z");
      expect(ok.vehicle.state).toBe("Oklahoma");
      expect(ok.vehicle.stateAbbr).toBe("OK");
      expect(ok.vehicle.detailsUrl).toBe(`${ORIGIN}/inventory/ANY/ANY/?k=1&id=OO95&view=table`);
    }
  });

  test("holds all 3 yards with owner-or-config-changed when home identity check fails", async () => {
    const recording: RecordedRun = {
      source: "midway",
      day: DAY,
      runId: "midway-owner-fail",
      pages: [
        {
          envelope: {
            version: 1,
            source: "midway",
            day: DAY,
            runId: "midway-owner-fail",
            request: { method: "GET", url: `${ORIGIN}/`, requestBody: null },
            response: {
              status: 200,
              finalUrl: `${ORIGIN}/`,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: "<html><body>Parked domain</body></html>",
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: MIDWAY_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      expect(res.finalOutcome.outcomes.length).toBe(3);

      for (const outcome of res.finalOutcome.outcomes) {
        expect(VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

        if (VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
          expect(outcome.reason).toBe("owner-or-config-changed");
        }
      }
    }
  });

  test.each(["1.21.4", "1.25.0"])(
    "enqueues make slices depth-first with table %s",
    async (release) => {
      const dirUrl = `${ORIGIN}/inventory/ANY/ANY/?k=1&id=MO38&view=table`;

      const html =
        `<html><head><script src="https://unpkg.com/bootstrap-table@${release}/dist/bootstrap-table.min.js"></script></head><body>` +
        `<p>Some vehicles may not show parts available if we haven't parted them out yet.</p>` +
        `<select class="upullsimpleLocation"><option value="MO38" selected>Muncie U-Pull</option></select>` +
        `<select class="upullsimpleMake"><option value="ANY" selected>ANY</option><option value="HONDA">HONDA</option></select>` +
        `<form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="id" value="MO38"><input name="view" value="table"><input name="search" value=""></form>` +
        `<table class="IISUpullTable" data-toggle="table" data-pagination="true" data-side-pagination="client"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody><tr><th></th><td>2014</td><td>HONDA</td><td>ACCORD</td><td>18</td><td>2026-12-20</td><td>1HGCM82633A004352</td><td>T12345</td><td></td></tr></tbody></table></body></html>`;

      const read = async (body: string) =>
        MIDWAY_SOURCE.read(
          {
            key: "midway:yard:MO38:directory",
            kind: "directory",
            url: dirUrl,
            expectedMime: "text/html",
            yardCode: "MO38",
          },
          {
            finalUrl: dirUrl,
            status: 200,
            fetchedAt: Date.parse(`${DAY}T06:00:00.000Z`),
            cache: { cfCacheStatus: null, ageSeconds: null },
            contentType: "text/html",
            bytes: body.length,
            body,
          },
          { state: MIDWAY_SOURCE.start().initialState },
        );

      const outcome = await read(html);

      await expect(read(html.replace("bootstrap-table.min.js", "other.min.js"))).rejects.toThrow(
        "inline bootstrap-table contract changed",
      );

      expect(outcome.nextPlacement).toBe("front");
      expect(outcome.next?.length).toBe(1);
      expect(outcome.next?.[0]?.slice?.make).toBe("HONDA");
    },
  );
});
