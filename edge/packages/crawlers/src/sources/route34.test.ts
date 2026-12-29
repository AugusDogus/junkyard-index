import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { ROUTE34_SOURCE } from "./route34.ts";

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

describe("ROUTE34_SOURCE", () => {
  test("parses #crush-inventory table and rejects bad check-digit VINs", async () => {
    const rows: string[] = [];

    for (let i = 1; i <= 112; i += 1) {
      rows.push(
        `<tr><td>2016</td><td>Subaru</td><td>Outback</td><td>${validVin(i)}</td><td>GREEN</td><td>4</td><td>12/28/26</td></tr>`,
      );
    }

    rows.push(
      "<tr><td>2016</td><td>Subaru</td><td>Outback</td><td>11111111111111111</td><td>GREEN</td><td>4</td><td>12/28/26</td></tr>",
    );

    const html = `<!doctype html><html><body><table id="crush-inventory">
      <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>VIN</th><th>Color</th><th>Row</th><th>Arrival Date</th></tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table></body></html>`;

    const recording: RecordedRun = {
      source: "route34",
      day: "2026-12-29",
      runId: "route34-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "route34",
            day: "2026-12-29",
            runId: "route34-unit-1",
            request: { method: "GET", url: "https://route34upullm.com/inventory/" },
            response: {
              status: 200,
              finalUrl: "https://route34upullm.com/inventory/",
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
        definition: ROUTE34_SOURCE,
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
    expect(res.vehicles).toHaveLength(112);
    expect(res.rejectedDetails).toHaveLength(1);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28");
  });
});
