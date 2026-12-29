import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { URG_INVENTORY_STATEMENT } from "../platforms/urg-self-service.ts";
import { replayRecordedRun, type RecordedPageEntry, type RecordedRun } from "../testing/replay.ts";
import { ALLN1_SOURCE } from "./alln1.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://alln1kc.com";
const VIN_OK = "1HGCM82633A004352";
const VIN_HOLD = "5FNRL5H67CB037475";

function makePage(
  url: string,
  bodyText: string,
  headers?: Readonly<Record<string, string>>,
): RecordedPageEntry {
  return {
    envelope: {
      version: 1,
      source: "alln1",
      day: DAY,
      runId: "alln1-unit",
      request: { method: "GET", url, requestBody: null },
      response: {
        status: 200,
        finalUrl: url,
        headers: { "content-type": "text/html; charset=utf-8", ...headers },
      },
    },
    bodyText,
  };
}

const VALID_OWNER = `<html><head><meta name="description" content="All-N-1 self-service junkyard in Kansas City, MO"></head><body>2408 Blue Ridge Blvd, Kansas City, MO 64129 (816) 252-3930</body></html>`;

describe("ALLN1_SOURCE", () => {
  test("metadata, limits, photo validation, and quarantine rejection", () => {
    expect(ALLN1_SOURCE.source).toBe("alln1");
    expect(ALLN1_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(60_000);
    expect(ALLN1_SOURCE.site.limits?.spacingMs?.value).toBe(3_500);
    expect(ALLN1_SOURCE.yards.kind).toBe("static");

    if (ALLN1_SOURCE.yards.kind !== "static") return;
    const yard = ALLN1_SOURCE.yards.yards[0];
    expect(yard?.code).toBe("MO42");
    expect(yard?.initialMinimumCount).toBe(364);

    if (yard === undefined) return;

    const accepted = ALLN1_SOURCE.toVehicle(
      {
        yardCode: "MO42",
        year: "2012",
        make: "HONDA",
        model: "CIVIC",
        row: "12",
        date: "2026-12-28",
        vin: VIN_OK,
        stock: "262596",
        freshSet: false,
        imageUrl: "https://da8h1v3w8q6n5.cloudfront.net/mo42/images/262596/262596_1.jpg",
        maxYear: 2100,
        detailsUrl: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Accepted")(accepted)).toBe(true);

    if (VehicleResult.$is("Accepted")(accepted)) {
      expect(accepted.vehicle.availableDate).toBe("2026-12-28");
      expect(accepted.vehicle.detailsUrl).toBe(
        `${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&search=${VIN_OK}`,
      );
      expect(accepted.vehicle.imageUrl).toBe(
        "https://da8h1v3w8q6n5.cloudfront.net/mo42/images/262596/262596_1.jpg",
      );
    }

    const quarantined = ALLN1_SOURCE.toVehicle(
      {
        yardCode: "MO42",
        year: "2012",
        make: "HONDA",
        model: "ODYSSEY",
        row: "HOLD",
        date: "2026-12-28",
        vin: VIN_HOLD,
        stock: "262596",
        freshSet: false,
        imageUrl: null,
        maxYear: 2100,
        detailsUrl: null,
      },
      yard,
    );

    expect(VehicleResult.$is("Rejected")(quarantined)).toBe(true);

    if (VehicleResult.$is("Rejected")(quarantined)) {
      expect(quarantined.vin).toBe(VIN_HOLD);
      expect(quarantined.context?.stockNumber).toBe("262596");
    }
  });

  test("holds yard on owner-guard change and rejects cached or cb-mismatched inventory response", async () => {
    const badOwnerRec: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "alln1-owner-drift",
      pages: [makePage(`${ORIGIN}/`, "<html><body>Different business</body></html>")],
    };

    const ownerRes = await Effect.runPromise(
      replayRecordedRun({ definition: ALLN1_SOURCE, recording: badOwnerRec }),
    );

    expect(ChunkRunOutcome.$is("Failed")(ownerRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(ownerRes.finalOutcome)) {
      const outcome = ownerRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);

      if (outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)) {
        expect(outcome.reason).toBe("owner-or-config-changed");
      }
    }

    const cachedRec: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "alln1-cached",
      pages: [makePage(`${ORIGIN}/`, VALID_OWNER)],
    };

    const cachedRes = await Effect.runPromise(
      replayRecordedRun({
        definition: ALLN1_SOURCE,
        recording: cachedRec,
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === `${ORIGIN}/`) return base(u, init);
          const html = `<html><head><script>var iisupullurgid = 'MO42';</script></head><body><p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="view" value="table"><input name="search" value=""><input name="cb" value="wrongnonce"></form></body></html>`;

          return new Response(html, {
            status: 200,
            headers: { "content-type": "text/html", age: "0" },
          });
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(cachedRes.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(cachedRes.finalOutcome)) {
      const outcome = cachedRes.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });
});
