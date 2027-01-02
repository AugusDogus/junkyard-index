import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { STANDARD_VEHICLES_DATATABLE_INIT } from "../platforms/html-table.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { IDIPULL_SOURCE } from "./idipull.ts";

const MAP_URL =
  "https://www.google.com/maps/place/3015+N+15th+E,+Idaho+Falls,+ID+83401/@43.5230819,-112.0083947,17z/data=!3m1!4b1!4m5!3m4!1s0x53545c3122d97643:0xc45fa1630189e98c!8m2!3d43.523078!4d-112.006206";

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

const ownerHeader = `<h1>iPull by Intermountain Auto</h1><a href="${MAP_URL}">Map</a><a href="tel:2085244461">Call</a><p>3015 N 15th E Idaho Falls, ID 83401</p>`;

const homeHtml = `<!doctype html><html><body>${ownerHeader}
  <p>Search our in-stock vehicles to ensure you find the part you need. Updated daily.</p>
  <p>Bring your own tools and pull your own parts.</p>
  <a href="https://ifipull.com/inventory/">Inventory</a>
</body></html>`;

function rowHtml(
  year: string,
  make: string,
  model: string,
  vin: string,
  color: string,
  stock: string,
  row: string,
  arrived: string,
) {
  return `<tr><td data-label="Year">${year}</td><td data-label="Make">${make}</td><td data-label="Model">${model}</td><td data-label="Reference">R1</td><td data-label="VIN">${vin}</td><td data-label="Color">${color}</td><td data-label="StockNumber">${stock}</td><td data-label="Row">${row}</td><td data-label="Arrived">${arrived}</td></tr>`;
}

describe("IDIPULL_SOURCE", () => {
  test("parses owner and #vehicles table in 2 requests, rejects conflicting duplicate VINs, and enforces currency", async () => {
    const rows: string[] = [];

    for (let i = 1; i <= 180; i += 1) {
      rows.push(
        rowHtml(
          "2016",
          "Chevrolet",
          "Malibu",
          validVin(i),
          "Silver",
          `STK${String(i).padStart(6, "0")}`,
          "14",
          "12/23/26",
        ),
      );
    }

    const conflictVin = validVin(999);
    rows.push(
      rowHtml("2016", "Ford", "Focus", conflictVin, "Red", "STK000998", "10", "12/23/26"),
      rowHtml("2016", "Ford", "Fusion", conflictVin, "Blue", "STK000999", "11", "12/23/26"),
    );

    const invHtml = `<!doctype html><html><body>${ownerHeader}
      <p>Updated: 12/28/26</p>
      <script>${STANDARD_VEHICLES_DATATABLE_INIT}</script>
      <table id="vehicles">
        <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Reference</th><th>VIN</th><th>Color</th><th>Stock #</th><th>Vehicle Row</th><th>Arrival Date</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </body></html>`;

    const recording: RecordedRun = {
      source: "idipull",
      day: "2026-12-29",
      runId: "idipull-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "idipull",
            day: "2026-12-29",
            runId: "idipull-unit-1",
            request: { method: "GET", url: "https://ifipull.com/" },
            response: {
              status: 200,
              finalUrl: "https://ifipull.com/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: homeHtml,
        },
        {
          envelope: {
            version: 1,
            source: "idipull",
            day: "2026-12-29",
            runId: "idipull-unit-1",
            request: { method: "GET", url: "https://ifipull.com/inventory/" },
            response: {
              status: 200,
              finalUrl: "https://ifipull.com/inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: invHtml,
        },
      ],
    };

    const seenUa = new Set<string | null>();

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: IDIPULL_SOURCE,
        recording,
        wrapFetch: (base) => async (input, init) => {
          seenUa.add(new Headers(init?.headers).get("user-agent"));

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect([...seenUa]).toEqual([
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36",
    ]);
    expect(res.requestsServed).toBe(2);
    expect(res.vehicles).toHaveLength(180);
    expect(res.rejectedDetails).toHaveLength(2);
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-23");
  });
});
