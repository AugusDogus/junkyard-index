import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { BUDGET_SOURCE } from "./budget.ts";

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

function makeBudgetPageHtml(rowsHtml: string) {
  return `<!doctype html><html><body>
    <p>881 South 9th Street Winter Garden, Fl. 34787 407-656-4707</p>
    <p>Vehicle Inventory Updated: 12/23/26</p>
    <script>var modelMap = {"FORD":["FOCUS"]};</script>
    <select id="makeSelect"><option value="FORD">FORD</option></select>
    <table class="resultsTable">
      <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Stock#</th><th>Row#</th><th>VIN</th><th>Yard Date</th></tr></thead>
      ${rowsHtml}
    </table>
  </body></html>`;
}

describe("BUDGET_SOURCE", () => {
  test("discovers makes from directory and parses single-tbody-per-donor rows in single-read pass", async () => {
    const tbodies: string[] = [];

    for (let i = 1; i <= 540; i += 1) {
      tbodies.push(
        `<tbody><tr><td data-label="Year">2015</td><td data-label="Make">FORD</td><td data-label="Model">FOCUS</td><td data-label="Stock#">B${i}</td><td data-label="Row">12</td><td data-label="Vin">${validVin(i)}</td><td data-label="Date">12.23.26</td></tr></tbody>`,
      );
    }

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
            request: {
              method: "GET",
              url: "https://budgetupullit.com/current-inventory/?make=&model=",
            },
            response: {
              status: 200,
              finalUrl: "https://budgetupullit.com/current-inventory/?make=&model=",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: makeBudgetPageHtml(""),
        },
        {
          envelope: {
            version: 1,
            source: "budget",
            day: "2026-12-29",
            runId: "budget-unit-1",
            request: {
              method: "GET",
              url: "https://budgetupullit.com/current-inventory/?make=FORD&model=",
            },
            response: {
              status: 200,
              finalUrl: "https://budgetupullit.com/current-inventory/?make=FORD&model=",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: makeBudgetPageHtml(tbodies.join("")),
        },
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: BUDGET_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles).toHaveLength(540);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-23");
    expect(res.vehicles[0]?.vehicle.detailsUrl).toBe(
      "https://budgetupullit.com/current-inventory/?make=FORD&model=",
    );
  });
});
