import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { HARRYS_SOURCE } from "./harrys.ts";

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

const contactHtml = `<!doctype html><html><body>
  <div class="awb-tab-pane-inner">Our Allentown Yard 1510 East Jonathan Street Allentown, PA 610-433-9901</div>
  <div class="awb-tab-pane-inner">Our Hazle Township Yard 1010 Winters Avenue Hazle Township, PA 570-459-9901</div>
  <div class="awb-tab-pane-inner">Our Pennsburg Yard 2557 Geryville Pike Pennsburg, PA 215-541-9950</div>
</body></html>`;

const sucuriChallengeHtml = (() => {
  const inner =
    "a='0123456789abcdef' + '0123456789abcdef';document.cookie='sucuri_cloudproxy_uuid_123456789' + String.fromCharCode(61) + a + ';path=/;max-age=86400;SameSite=Lax;Secure'; location.reload();";

  return `<html><script>S='${btoa(inner)}';</script></html>`;
})();

function harrysUrl(index: number) {
  return `https://wegotused.com/our-inventory/?inv[yard]=all&inv[make]=&inv[model]=&inv[manufacturer]=&inv[year]=&inv[part]=&inv[page]=${index}&inv[sort][yard_date]=0&inv[sort][yard_city]=1`;
}

function makeListingPage(
  index: number,
  total: number,
  rows: readonly {
    readonly id: number;
    readonly yard: string;
    readonly year: string;
    readonly vin: string;
  }[],
) {
  const start = index * 15 + 1;
  const end = Math.min((index + 1) * 15, total);
  const prevLink = index > 0 ? `<a id="_prev" href="${harrysUrl(index - 1)}">&laquo;</a>` : "";

  const nextLink =
    (index + 1) * 15 < total ? `<a id="_next" href="${harrysUrl(index + 1)}">&raquo;</a>` : "";

  const trs = rows
    .map(
      (r) =>
        `<tr><td>${r.yard}</td><td>${r.year}</td><td>FORD</td><td>FOCUS</td><td>FORD</td><td>RED</td><td>12/23/2026</td><td>12</td><td>${r.vin}</td><td><a href="/inventory-item/item-${r.id}">Info</a></td></tr>`,
    )
    .join("");

  return `<!doctype html><html><body>
    <div ng-repeat="row in ['ALL', 'ALLENTOWN', 'PENNSBURG', 'HAZLE TOWNSHIP'] track by $index"></div>
    <div id="_results">
      <p>Showing ${start} to ${end} of ${total} records</p>
      <table>
        <thead><tr><th>Yard City</th><th>Year</th><th>Make</th><th>Model</th><th>Manufacturer</th><th>Color</th><th>Yard Date</th><th>Row</th><th>VIN</th><th></th></tr></thead>
        <tbody>${trs}</tbody>
      </table>
      ${prevLink}${nextLink}
    </div>
  </body></html>`;
}

describe("HARRYS_SOURCE", () => {
  test("solves Sucuri HTTP 307 challenge, sends cookie across all 3 PA yards, and rejects 1901 and N33DV1N placeholders", async () => {
    // 180 Allentown + 912 Hazle Township + 283 Pennsburg + 2 rejected (1901, N33DV1N) = 1377 rows (92 pages)
    const allRows: { id: number; yard: string; year: string; vin: string }[] = [];
    let seq = 1;

    for (let i = 0; i < 180; i += 1) {
      allRows.push({ id: seq, yard: "ALLENTOWN", year: "2016", vin: validVin(seq) });
      seq += 1;
    }

    for (let i = 0; i < 912; i += 1) {
      allRows.push({ id: seq, yard: "HAZLE TOWNSHIP", year: "2016", vin: validVin(seq) });
      seq += 1;
    }

    for (let i = 0; i < 283; i += 1) {
      allRows.push({ id: seq, yard: "PENNSBURG", year: "2016", vin: validVin(seq) });
      seq += 1;
    }

    allRows.push(
      { id: seq++, yard: "HAZLE TOWNSHIP", year: "1901", vin: validVin(9990) },
      { id: seq++, yard: "HAZLE TOWNSHIP", year: "1975", vin: "N33DV1N" },
    );

    const total = allRows.length;
    const totalPages = Math.ceil(total / 15);

    const pages: RecordedRun["pages"][number][] = [
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-unit-1",
          request: { method: "GET", url: "https://wegotused.com/contact/" },
          response: {
            status: 307,
            finalUrl: "https://wegotused.com/contact/",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: sucuriChallengeHtml,
      },
      {
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-unit-1",
          request: { method: "GET", url: "https://wegotused.com/contact/" },
          response: {
            status: 200,
            finalUrl: "https://wegotused.com/contact/",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: contactHtml,
      },
    ];

    for (let p = 0; p < totalPages; p += 1) {
      pages.push({
        envelope: {
          version: 1,
          source: "harrys",
          day: "2026-12-29",
          runId: "harrys-unit-1",
          request: { method: "GET", url: harrysUrl(p) },
          response: {
            status: 200,
            finalUrl: harrysUrl(p),
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeListingPage(p, total, allRows.slice(p * 15, (p + 1) * 15)),
      });
    }

    const seenCookies: (string | null)[] = [];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: HARRYS_SOURCE,
        recording: { source: "harrys", day: "2026-12-29", runId: "harrys-unit-1", pages },
        wrapFetch: (base) => async (input, init) => {
          seenCookies.push(new Headers(init?.headers).get("cookie"));

          return base(input, init);
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles).toHaveLength(1375);
    expect(res.rejectedDetails).toHaveLength(2);
    expect(seenCookies[0]).toBeNull();
    expect(seenCookies[1]).toBe(
      "sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    );
    expect(seenCookies[2]).toBe(
      "sucuri_cloudproxy_uuid_123456789=0123456789abcdef0123456789abcdef",
    );
  });
});
