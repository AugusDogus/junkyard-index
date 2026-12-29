import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { VehicleResult, type IngestionDay } from "../engine/public.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { URG_INVENTORY_STATEMENT } from "../platforms/urg-self-service.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { GRANDPAJOHNS_SOURCE } from "./grandpajohns.ts";

const DAY: IngestionDay = "2026-12-29";
const ORIGIN = "https://grandpajohnsautoparts.com";

const VALID_OWNER = `<html><head><meta name="description" content="With Grandpa John's you are able to offset the cost of making a repair to your auto by pulling your needed parts in our yard using your tools."></head><body>Grandpa John\u2019s 1746 Velp Avenue Green Bay, WI 54303</body></html>`;

describe("GRANDPAJOHNS_SOURCE", () => {
  test("enforces check-digit VIN validation and WI25 yard metadata", () => {
    expect(GRANDPAJOHNS_SOURCE.source).toBe("grandpajohns");
    expect(GRANDPAJOHNS_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(60_000);
    expect(GRANDPAJOHNS_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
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

  test("holds yard when owner page changes and rejects page 2 repeating page 1 rows", async () => {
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

    const page1Rows = Array.from(
      { length: 500 },
      (_, i) =>
        `<tr><th></th><td>2012</td><td>HONDA</td><td>CIVIC</td><td>04</td><td>2026-12-20</td><td>1HGCM82633A004352</td><td>WI${String(1000 + i)}</td><td></td></tr>`,
    ).join("");

    const repeatRec: RecordedRun = {
      source: "grandpajohns",
      day: DAY,
      runId: "gj-repeat-page",
      pages: [
        {
          envelope: {
            version: 1,
            source: "grandpajohns",
            day: DAY,
            runId: "gj-repeat-page",
            request: { method: "GET", url: `${ORIGIN}/`, requestBody: null },
            response: {
              status: 200,
              finalUrl: `${ORIGIN}/`,
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: VALID_OWNER,
        },
      ],
    };

    const repeatRes = await Effect.runPromise(
      replayRecordedRun({
        definition: GRANDPAJOHNS_SOURCE,
        recording: repeatRec,
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === `${ORIGIN}/`) return base(u, init);
          const parsed = new URL(url);
          const cb = parsed.searchParams.get("cb") ?? "";
          const page = Number(parsed.searchParams.get("pagenum") ?? "1");

          const nav = `<nav class="iis-upull-pagination-wrapper"><ul>${page === 2 ? `<li><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}">&laquo; Previous</a></li>` : ""}<li class="${page === 1 ? "active" : ""}"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}">1</a></li><li class="${page === 2 ? "active" : ""}"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}&pagenum=2">2</a></li>${page === 1 ? `<li><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}&pagenum=2">Next &raquo;</a></li>` : ""}</ul></nav>`;

          const html = `<html><head><script>var iisupullurgid = 'WI25';</script></head><body><p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="view" value="table"><input name="search" value=""><input name="cb" value="${cb}"></form>${nav}${nav}<table class="IISUpullTable" data-toggle="table" data-pagination="true" data-side-pagination="client"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody>${page1Rows}</tbody></table></body></html>`;

          const response = new Response(html, {
            status: 200,
            headers: { "content-type": "text/html", age: "0", "x-cache": "MISS" },
          });

          Object.defineProperty(response, "url", { value: url });

          return response;
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(repeatRes.finalOutcome)).toBe(true);
  });
});
