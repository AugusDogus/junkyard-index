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

const VALID_OWNER = `<html><head><meta name="description" content="All-N-1 self-service junkyard in Kansas City, MO"></head><body>All-N-1 Auto Parts 2408 Blue Ridge Blvd, Kansas City, MO 64129 (816) 252-3930</body></html>`;

const makeSinglePage = (cb: string, rowHtml: string) => {
  const nav = `<nav class="iis-upull-pagination-wrapper"><ul><li class="active"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}">1</a></li></ul></nav>`;

  return `<html><head><script>var iisupullurgid = 'MO42';</script></head><body><p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="view" value="table"><input name="search" value=""><input name="cb" value="${cb}"></form>${nav}${nav}<table class="IISUpullTable" data-toggle="table" data-pagination="true" data-side-pagination="client"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody>${rowHtml}</tbody></table></body></html>`;
};

describe("ALLN1_SOURCE", () => {
  test("metadata, limits, photo validation, and quarantine rejection", () => {
    expect(ALLN1_SOURCE.source).toBe("alln1");
    expect(ALLN1_SOURCE.site.limits?.requestTimeoutMs?.value).toBe(60_000);
    expect(ALLN1_SOURCE.site.limits?.spacingMs?.value).toBe(3_500);
    expect(ALLN1_SOURCE.site.limits?.notReadMaxRatio?.value).toBe(0.1);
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

  test("holds yard on owner-guard change, rejects x-cache HIT without Age, and rotates cb nonce on retry", async () => {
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

    // Retry after HTTP 503 must generate a fresh cb token (never reused), and x-cache: HIT without Age fails closed!
    const seenCbTokens: string[] = [];

    const xCacheHitRec: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "alln1-xcache-hit",
      pages: [makePage(`${ORIGIN}/`, VALID_OWNER)],
    };

    const xCacheRes = await Effect.runPromise(
      replayRecordedRun({
        definition: ALLN1_SOURCE,
        recording: xCacheHitRec,
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === `${ORIGIN}/`) return base(u, init);
          const cb = new URL(url).searchParams.get("cb") ?? "";
          seenCbTokens.push(cb);

          if (seenCbTokens.length === 1) {
            return new Response("Service Unavailable", { status: 503 });
          }

          const html = `<html><head><script>var iisupullurgid = 'MO42';</script></head><body><p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="view" value="table"><input name="search" value=""><input name="cb" value="${cb}"></form></body></html>`;

          // x-cache: TCP_HIT with NO Age header must fail closed!
          const res = new Response(html, {
            status: 200,
            headers: { "content-type": "text/html", "x-cache": "TCP_HIT" },
          });

          Object.defineProperty(res, "url", { value: url });

          return res;
        },
      }),
    );

    expect(seenCbTokens.length).toBe(2);
    expect(seenCbTokens[0]?.length).toBeGreaterThan(0);
    expect(seenCbTokens[1]).not.toBe(seenCbTokens[0]);
    expect(ChunkRunOutcome.$is("Failed")(xCacheRes.finalOutcome)).toBe(true);
  });

  test("rejects page 2 repeating page 1 rows", async () => {
    const makeAlln1Rows = (count: number) =>
      Array.from({ length: count }, (_, i) => {
        const stock = `26${String(1000 + i).padStart(4, "0")}`;

        return `<tr><th></th><td>2012</td><td>HONDA</td><td>CIVIC</td><td>10</td><td>2026-12-20</td><td>1HGCM82633A${String(i).padStart(6, "0")}</td><td>${stock}</td><td></td></tr>`;
      }).join("");

    const page1Rows = makeAlln1Rows(500);

    const makeAlln1PageHtml = (page: number, cb: string) => {
      const nav = `<nav class="iis-upull-pagination-wrapper"><ul>${page === 2 ? `<li><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}">&laquo; Previous</a></li>` : ""}<li class="${page === 1 ? "active" : ""}"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}">1</a></li><li class="${page === 2 ? "active" : ""}"><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}&pagenum=2">2</a></li>${page === 1 ? `<li><a href="${ORIGIN}/inventory/ANY/ANY/?k=1&view=table&cb=${cb}&pagenum=2">Next &raquo;</a></li>` : ""}</ul></nav>`;

      return `<html><head><script>var iisupullurgid = 'MO42';</script></head><body><p>${URG_INVENTORY_STATEMENT}</p><form class="iis-upull-search-form" method="get" action="/inventory/ANY/ANY/"><input name="k" value="1"><input name="view" value="table"><input name="search" value=""><input name="cb" value="${cb}"></form>${nav}${nav}<table class="IISUpullTable" data-toggle="table" data-pagination="true" data-side-pagination="client"><thead><tr><th>Image</th><th>Year</th><th>Make</th><th>Model</th><th>Row</th><th>Date</th><th>Vin</th><th>Stock #</th><th>Fresh Set</th></tr></thead><tbody>${page1Rows}</tbody></table></body></html>`;
    };

    const recording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "alln1-repeat-page",
      pages: [makePage(`${ORIGIN}/`, VALID_OWNER)],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ALLN1_SOURCE,
        recording,
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === `${ORIGIN}/`) return base(u, init);
          const parsed = new URL(url);
          const cb = parsed.searchParams.get("cb") ?? "";
          const page = Number(parsed.searchParams.get("pagenum") ?? "1");

          const response = new Response(makeAlln1PageHtml(page, cb), {
            status: 200,
            headers: { "content-type": "text/html", age: "0", "x-cache": "MISS" },
          });

          Object.defineProperty(response, "url", { value: url });

          return response;
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });

  test("fails closed when closing page 1 anchor drifts after terminal page", async () => {
    const makeRow = (vin: string, stock: string) =>
      `<tr><th></th><td>2012</td><td>HONDA</td><td>CIVIC</td><td>10</td><td>2026-12-20</td><td>${vin}</td><td>${stock}</td><td></td></tr>`;

    let page1Reads = 0;

    const recording: RecordedRun = {
      source: "alln1",
      day: DAY,
      runId: "alln1-closing-drift",
      pages: [makePage(`${ORIGIN}/`, VALID_OWNER), makePage(`${ORIGIN}/`, VALID_OWNER)],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ALLN1_SOURCE,
        recording,
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === `${ORIGIN}/`) return base(u, init);
          const cb = new URL(url).searchParams.get("cb") ?? "";
          page1Reads += 1;

          const rowHtml =
            page1Reads === 1 ? makeRow(VIN_OK, "262596") : makeRow("5FNRL5H67CB037475", "262597");

          const response = new Response(makeSinglePage(cb, rowHtml), {
            status: 200,
            headers: { "content-type": "text/html", age: "0", "x-cache": "MISS" },
          });

          Object.defineProperty(response, "url", { value: url });

          return response;
        },
      }),
    );

    expect(page1Reads).toBe(2);
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
  });

  test("accepts the yard when one held car is listed under two stock numbers", async () => {
    const held = (stock: string) =>
      `<tr><th></th><td>2010</td><td>CHEVROLET</td><td>COBALT</td><td>HOLD</td><td>2026-12-30</td><td>1G1AB1F56A7177211</td><td>${stock}</td><td>Fresh Set</td></tr>`;

    const floor = Array.from(
      { length: 400 },
      (_, i) =>
        `<tr><th></th><td>2012</td><td>HONDA</td><td>CIVIC</td><td>10</td><td>2026-12-30</td><td>1HGCM82633A${String(i).padStart(6, "0")}</td><td>${270000 + i}</td><td></td></tr>`,
    );

    const rowsHtml = [held("262694"), held("262693"), ...floor].join("");

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: ALLN1_SOURCE,
        recording: {
          source: "alln1",
          day: DAY,
          runId: "alln1-held-twice",
          pages: [makePage(`${ORIGIN}/`, VALID_OWNER), makePage(`${ORIGIN}/`, VALID_OWNER)],
        },
        wrapFetch: (base) => async (u, init) => {
          const url = u instanceof URL ? u.href : u;

          if (url === `${ORIGIN}/`) return base(u, init);
          const cb = new URL(url).searchParams.get("cb") ?? "";

          const response = new Response(makeSinglePage(cb, rowsHtml), {
            status: 200,
            headers: { "content-type": "text/html", age: "0", "x-cache": "MISS" },
          });

          Object.defineProperty(response, "url", { value: url });

          return response;
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(400);
    expect(res.rejectedDetails.map((r) => r.context?.stockNumber)).toEqual(["262694", "262693"]);
  });
});
