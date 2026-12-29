import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { BUDGET_SOURCE } from "./budget.ts";

const BASE_TIME_MS = Date.parse("2026-12-29T06:00:00.000Z");

function validVin(seq: number): string {
  const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2] as const;
  const letters = "ABCDEFGHJKLMNPRSTUVWXYZ";
  const values = "12345678123457923456789";
  const prefix8 = "1G1ZB5ST";
  const suffix8 = `LF${String(100000 + seq).slice(-6)}`;
  const draft = `${prefix8}0${suffix8}`;
  let sum = 0;

  for (let i = 0; i < 17; i += 1) {
    const ch = draft[i] ?? "0";
    const val = /^\d$/u.test(ch) ? Number(ch) : Number(values[letters.indexOf(ch)]);
    sum += val * (weights[i] ?? 0);
  }

  const rem = sum % 11;

  return `${prefix8}${rem === 10 ? "X" : String(rem)}${suffix8}`;
}

function makeBudgetPageHtml(rowsHtml: string, updated = "12/28/26") {
  return `<!doctype html><html><body>
    <p>881 South 9th Street Winter Garden, Fl. 34787 407-656-4707</p>
    <p>Vehicle Inventory Updated: ${updated}</p>
    <script>var modelMap = {"FORD":["FOCUS"]};</script>
    <select id="makeSelect"><option value="FORD">FORD</option></select>
    <table class="resultsTable">
      <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Row#</th><th>VIN</th><th>Yard Date</th></tr></thead>
      ${rowsHtml}
    </table>
  </body></html>`;
}

function makeFordRows(count = 540): string {
  const tbodies: string[] = [];

  for (let i = 1; i <= count; i += 1) {
    tbodies.push(
      `<tbody><tr><td data-label="Year">2015</td><td data-label="Make">FORD</td><td data-label="Model">FOCUS</td><td data-label="Stock#">B${i}</td><td data-label="Row">12</td><td data-label="Vin">${validVin(i)}</td><td data-label="Date">12.23.26</td></tr></tbody>`,
    );
  }

  return tbodies.join("");
}

function budgetReqUrl(make: string): string {
  return `https://budgetupullit.com/current-inventory/?make=${encodeURIComponent(make)}&model=&ji_census=${BASE_TIME_MS}`;
}

describe("BUDGET_SOURCE", () => {
  test("discovers makes with ji_census + Mozilla/5.0 + no-cache headers and preserves clean detailsUrl", async () => {
    const seenHeaders: { readonly ua: string | null; readonly cc: string | null }[] = [];

    const recording: RecordedRun = {
      source: "budget",
      day: "2026-12-29",
      runId: "budget-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-unit-1",
            request: { method: "GET", url: budgetReqUrl("") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl(""),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml("", "12/28/26"),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-unit-1",
            request: { method: "GET", url: budgetReqUrl("FORD") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl("FORD"),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml(makeFordRows(), "12/28/26"),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BUDGET_SOURCE,
        recording,
        baseTimeMs: BASE_TIME_MS,
        wrapFetch: (base) => async (input, init) => {
          const headers = new Headers(init?.headers);
          seenHeaders.push({
            ua: headers.get("user-agent"),
            cc: headers.get("cache-control"),
          });

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles).toHaveLength(540);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-23");
    expect(res.vehicles[0]?.vehicle.detailsUrl).toBe(
      "https://budgetupullit.com/current-inventory/?make=FORD&model=",
    );
    expect(seenHeaders).toEqual([
      { ua: "Mozilla/5.0", cc: "no-cache" },
      { ua: "Mozilla/5.0", cc: "no-cache" },
    ]);
  });

  test("rejects stale Ford make page whose Updated label differs from directory and never publishes stale inventory", async () => {
    const recording: RecordedRun = {
      source: "budget",
      day: "2026-12-29",
      runId: "budget-stale-updated",
      pages: [
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-stale-updated",
            request: { method: "GET", url: budgetReqUrl("") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl(""),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml("", "12/28/26"),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-stale-updated",
            request: { method: "GET", url: budgetReqUrl("FORD") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl("FORD"),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml(makeFordRows(), "12/01/26"),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BUDGET_SOURCE,
        recording,
        baseTimeMs: BASE_TIME_MS,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.detail).toContain("12/01/26");
        expect(held.detail).toContain("12/28/26");
      }
    }
  });

  test("fails closed when SiteGround reports x-proxy-cache: HIT", async () => {
    const recording: RecordedRun = {
      source: "budget",
      day: "2026-12-29",
      runId: "budget-proxy-hit",
      pages: [
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-proxy-hit",
            request: { method: "GET", url: budgetReqUrl("") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl(""),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml("", "12/28/26"),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-proxy-hit",
            request: { method: "GET", url: budgetReqUrl("FORD") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl("FORD"),
              headers: { "content-type": "text/html", "x-proxy-cache": "HIT" },
            },
          },
          bodyText: makeBudgetPageHtml(makeFordRows(), "12/28/26"),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BUDGET_SOURCE,
        recording,
        baseTimeMs: BASE_TIME_MS,
      }),
    );

    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(0);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const held = res.finalOutcome.outcomes[0];
      expect(held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)).toBe(true);

      if (held !== undefined && VerifiedYardOutcomes.$is("KeptYard")(held)) {
        expect(held.detail).toContain("x-proxy-cache: HIT");
      }
    }
  });

  test("recovers cleanly from a single transient HTTP 500 on a make page", async () => {
    const recording: RecordedRun = {
      source: "budget",
      day: "2026-12-29",
      runId: "budget-500-recover",
      pages: [
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-500-recover",
            request: { method: "GET", url: budgetReqUrl("") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl(""),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml("", "12/28/26"),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-500-recover",
            request: { method: "GET", url: budgetReqUrl("FORD") },
            response: {
              status: 500,
              finalUrl: budgetReqUrl("FORD"),
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: "<html><body>Internal Server Error</body></html>",
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-500-recover",
            request: { method: "GET", url: budgetReqUrl("FORD") },
            response: {
              status: 200,
              finalUrl: budgetReqUrl("FORD"),
              headers: { "content-type": "text/html", "x-proxy-cache": "MISS" },
            },
          },
          bodyText: makeBudgetPageHtml(makeFordRows(), "12/28/26"),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: BUDGET_SOURCE,
        recording,
        baseTimeMs: BASE_TIME_MS,
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles).toHaveLength(540);
  });
});
