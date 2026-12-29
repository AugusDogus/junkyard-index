import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { CFPICKANDPAY_SOURCE } from "./cfpickandpay.ts";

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

describe("CFPICKANDPAY_SOURCE", () => {
  test("parses #vehicles table, preserves raw usable color, and picks newest arrival on duplicate VINs", async () => {
    const rows: string[] = [];

    for (let i = 1; i <= 430; i += 1) {
      rows.push(
        `<tr><td>2017</td><td>Ford</td><td>Escape</td><td>SILVER</td><td>2.0L</td><td>15</td><td>12/20/26</td><td>${validVin(i)}</td></tr>`,
      );
    }

    rows.push(
      `<tr><td>2017</td><td>Ford</td><td>Escape</td><td>BLUE</td><td>2.0L</td><td>99</td><td>12/24/26</td><td>${validVin(1)}</td></tr>`,
    );

    const html = `<!doctype html><html><body><table id="vehicles">
      <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Color</th><th>Engine</th><th>Row</th><th>Arrival Date</th><th>VIN</th></tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table></body></html>`;

    const recording: RecordedRun = {
      source: "cfpickandpay",
      day: "2026-12-29",
      runId: "cf-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "cfpickandpay",
            day: "2026-12-29",
            runId: "cf-unit-1",
            request: {
              method: "GET",
              url: "https://centralfloridapickandpay.com/vehicle-inventory/",
            },
            response: {
              status: 200,
              finalUrl: "https://centralfloridapickandpay.com/vehicle-inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: html,
        },
      ],
    };

    const seen: { readonly ua: string | null; readonly cc: string | null }[] = [];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: CFPICKANDPAY_SOURCE,
        recording,
        wrapFetch: (base) => async (input, init) => {
          const headers = new Headers(init?.headers);
          seen.push({
            ua: headers.get("user-agent"),
            cc: headers.get("cache-control"),
          });

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(seen).toEqual([{ ua: "Mozilla/5.0", cc: "no-cache" }]);
    expect(res.vehicles).toHaveLength(430);
    const first = res.vehicles.find((v) => v.vehicle.vin === validVin(1));
    expect(first?.vehicle.availableDate).toBe("2026-12-24");
    expect(first?.vehicle.color).toBe("BLUE");
    expect(first?.vehicle.row).toBe("99");
  });
});
