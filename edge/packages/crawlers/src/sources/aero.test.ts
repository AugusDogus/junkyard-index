import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { VerifiedYardOutcomes } from "../engine/brand.ts";
import { STANDARD_VEHICLES_DATATABLE_INIT } from "../platforms/html-table.ts";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { AERO_SOURCE } from "./aero.ts";

const makeHomeHtml = (controls: readonly string[]) => `<!doctype html><html><body>
  <p>Aero Auto Parts LLC is not affiliated with UAPI. We are a standalone location. 318-227-1010</p>
  <table id="vehicles">
    <thead><tr><th>Year</th><th>Make</th><th>Model</th><th>Engine</th><th>Color</th><th>Stock #</th><th>Row</th></tr></thead>
    <tbody>${controls.join("")}</tbody>
  </table>
</body></html>`;

const makeDirectionsHtml = () => `<!doctype html><html><body>
  <p>Aero Auto Salvage is located at 707 Aero Drive, Shreveport LA 71107</p>
  <a href="https://maps.app.goo.gl/6znwuqWSmu21Fy1YA">Directions</a>
</body></html>`;

const makeInventoryHtml = (rows: readonly string[]) => `<!doctype html><html><body>
  <script>${STANDARD_VEHICLES_DATATABLE_INIT}</script>
  <table id="vehicles">
    <thead><tr>
      <th>Year</th><th>Make</th><th>Model</th><th>Engine</th><th>Color</th><th>VIN</th><th>Stock#</th><th>Row#</th><th>Arrival Date</th>
      <th>Img</th><th>Img</th><th>Img</th><th>Img</th><th>Img</th>
    </tr></thead>
    <tbody>${rows.join("")}</tbody>
  </table>
</body></html>`;

function controlRow(year: string, make: string, model: string, stock: string, row: string) {
  return `<tr><td data-label="Year">${year}</td><td data-label="Make">${make}</td><td data-label="Model">${model}</td><td data-label="Engine">2.4L</td><td data-label="Color">Blue</td><td data-label="StockNumber">${stock}</td><td data-label="Row">${row}</td></tr>`;
}

function inventoryRow(
  year: string,
  make: string,
  model: string,
  vin: string,
  stock: string,
  row: string,
  arrived: string,
  photo?: string,
) {
  const imgCell = photo ? `<a href="${photo}">img</a>` : "";

  return `<tr><td data-label="Year">${year}</td><td data-label="Make">${make}</td><td data-label="Model">${model}</td><td data-label="Engine">2.4L</td><td data-label="Color">Blue</td><td data-label="VIN">${vin}</td><td data-label="StockNumber">${stock}</td><td data-label="Row">${row}</td><td data-label="Arrived">${arrived}</td><td data-label="Img">${imgCell}<td data-label="Img"><td data-label="Img"><td data-label="Img"><td data-label="Img"></tr>`;
}

function makeVin(seq: number): string {
  return `1HGCM82633A${String(100000 + seq).slice(-6)}`;
}

describe("AERO_SOURCE", () => {
  test("parses owner, directions, and #vehicles inventory, verifies homepage controls, and rejects BMW BEL AIR and shared VINs", async () => {
    const controls = [controlRow("2015", "Honda", "Accord", "STK000001", "12")];
    const invRows: string[] = [];

    for (let i = 1; i <= 45; i += 1) {
      const stock = `STK${String(i).padStart(6, "0")}`;
      invRows.push(
        inventoryRow(
          "2015",
          "Honda",
          "Accord",
          makeVin(i),
          stock,
          String(i === 1 ? 12 : i),
          "12/20/26",
          i === 1 ? `/inventoryphotos/${stock}-A.jpg` : undefined,
        ),
      );
    }

    // Add inconsistent BMW BEL AIR (rejected) and shared VIN across 2 stocks (both rejected)
    invRows.push(
      inventoryRow("2015", "BMW", "BEL AIR", makeVin(90), "STK000090", "5", "12/20/26"),
      inventoryRow("2016", "Ford", "Fusion", makeVin(91), "STK000091", "6", "12/20/26"),
      inventoryRow("2016", "Ford", "Fusion", makeVin(91), "STK000092", "7", "12/20/26"),
    );

    const recording: RecordedRun = {
      source: "aero",
      day: "2026-12-29",
      runId: "aero-unit-1",
      pages: [
        {
          envelope: {
            version: 1,
            source: "aero",
            day: "2026-12-29",
            runId: "aero-unit-1",
            request: { method: "GET", url: "https://aeroautosalvage.com/" },
            response: {
              status: 200,
              finalUrl: "https://aeroautosalvage.com/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: makeHomeHtml(controls),
        },
        {
          envelope: {
            version: 1,
            source: "aero",
            day: "2026-12-29",
            runId: "aero-unit-1",
            request: { method: "GET", url: "https://aeroautosalvage.com/directions/" },
            response: {
              status: 200,
              finalUrl: "https://aeroautosalvage.com/directions/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: makeDirectionsHtml(),
        },
        {
          envelope: {
            version: 1,
            source: "aero",
            day: "2026-12-29",
            runId: "aero-unit-1",
            request: { method: "GET", url: "https://aeroautosalvage.com/vehicle-inventory/" },
            response: {
              status: 200,
              finalUrl: "https://aeroautosalvage.com/vehicle-inventory/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: makeInventoryHtml(invRows),
        },
      ],
    };

    const seenUa = new Set<string | null>();

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: AERO_SOURCE,
        recording,
        wrapFetch: (base) => async (input, init) => {
          seenUa.add(new Headers(init?.headers).get("user-agent"));

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect([...seenUa]).toEqual(["JunkyardIndex/1.0"]);
    expect(res.requestsServed).toBe(3);
    expect(res.vehicles).toHaveLength(45);
    expect(res.rejectedDetails).toHaveLength(3);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://aeroautosalvage.com/inventoryphotos/STK000001-A.jpg",
    );
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-20T00:00:00.000Z");
  });

  test("holds yard when owner guard fails", async () => {
    const recording: RecordedRun = {
      source: "aero",
      day: "2026-12-29",
      runId: "aero-guard-fail",
      pages: [
        {
          envelope: {
            version: 1,
            source: "aero",
            day: "2026-12-29",
            runId: "aero-guard-fail",
            request: { method: "GET", url: "https://aeroautosalvage.com/" },
            response: {
              status: 200,
              finalUrl: "https://aeroautosalvage.com/",
              headers: { "content-type": "text/html" },
            },
          },
          bodyText: "<html><body>Wrong business</body></html>",
        },
      ],
    };

    const res = await Effect.runPromise(replayRecordedRun({ definition: AERO_SOURCE, recording }));
    expect(ChunkRunOutcome.$is("Failed")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Failed")(res.finalOutcome)) {
      const outcome = res.finalOutcome.outcomes[0];
      expect(outcome !== undefined && VerifiedYardOutcomes.$is("KeptYard")(outcome)).toBe(true);
    }
  });
});
