import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { PICKNPULLSA_SOURCE } from "./picknpullsa.ts";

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

function makePageHtml(page: number, totalPages: number, count: number, startSeq: number) {
  const rows: string[] = [];

  for (let i = 0; i < count; i += 1) {
    const seq = startSeq + i;
    const engine = i % 2 === 0 ? "2.4L / AT" : "3.5L / MT";
    rows.push(
      `<tr><td data-l="Year">2018</td><td data-l="Make">Honda</td><td data-l="Model">Accord</td><td data-l="Color">BLUE</td><td data-l="Stock #">SA${seq}</td><td data-l="VIN">${validVin(seq)}</td><td data-l="Engine">${engine}</td><td data-l="Row">42</td><td data-l="Arrival">12/23/26</td></tr>`,
    );
  }

  return `<!doctype html><html><body>
    <table class="inv-table">
      <thead><tr><th>Year↕</th><th>Make↑</th><th>Model↓</th><th>Color</th><th>Stock #</th><th>VIN</th><th>Engine</th><th>Row</th><th>Arrival</th></tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table>
    <nav class="pager">Page ${page} of ${totalPages}</nav>
  </body></html>`;
}

describe("PICKNPULLSA_SOURCE", () => {
  test("paginates /inventory?page=N, parses powertrain AT/MT, and keeps cursor bounded", async () => {
    const totalPages = 53; // 52*24 + 12 = 1260 >= 1245 floor
    const pages: RecordedRun["pages"][number][] = [];

    for (let p = 1; p <= totalPages; p += 1) {
      const count = p < totalPages ? 24 : 12;
      pages.push({
        envelope: {
          version: 1,
          source: "picknpullsa",
          day: "2026-12-29",
          runId: "pnp-unit-1",
          request: { method: "GET", url: `https://picknpullsa.com/inventory?page=${p}` },
          response: {
            status: 200,
            finalUrl: `https://picknpullsa.com/inventory?page=${p}`,
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makePageHtml(p, totalPages, count, (p - 1) * 24 + 1),
      });
    }

    const seenUa = new Set<string | null>();
    const seenCc = new Set<string | null>();

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PICKNPULLSA_SOURCE,
        recording: { source: "picknpullsa", day: "2026-12-29", runId: "pnp-unit-1", pages },
        wrapFetch: (base) => async (input, init) => {
          const headers = new Headers(init?.headers);
          seenUa.add(headers.get("user-agent"));
          seenCc.add(headers.get("cache-control"));

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect([...seenUa]).toEqual(["Mozilla/5.0 (compatible; JunkyardIndexBot/1.0)"]);
    expect([...seenCc]).toEqual(["no-cache"]);
    expect(res.requestsServed).toBe(53);
    expect(res.vehicles).toHaveLength(1260);
    expect(res.cursorExceededSoftLimit).toBe(false);
    expect(res.vehicles[0]?.vehicle.engine).toBe("2.4L");
    expect(res.vehicles[0]?.vehicle.transmission).toBe("Automatic");
    expect(res.vehicles[1]?.vehicle.transmission).toBe("Manual");
  });
});
