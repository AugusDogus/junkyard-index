import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { PULLSAVEWA_SOURCE } from "./pullsavewa.ts";

const DISCLAIMER =
  "Since we are continuously updating our inventory, the information you are viewing is approximately 90% accurate. Pull & Save Auto Parts cannot confirm or deny locations or parts availability.";

function makeVin(seq: number): string {
  return `1HGCM82633A${String(100000 + seq).slice(-6)}`;
}

function makeHome(code: "mead" | "spokane") {
  const addr = code === "mead" ? "11125 N Market St Mead 99021" : "10414 E Knox Spokane 99206";
  const phone = code === "mead" ? "509-928-4000" : "509-921-8000";
  const invUrl = `https://newautopart.net/includes/pullandsave/${code}/yard_locationslist.php`;

  return `<!doctype html><html><body>
    <p>Pull &amp; Save ${addr} ${phone} Completely self-service vehicles to pull parts from new vehicles every week.</p>
    <a href="${invUrl}">Inventory</a>
  </body></html>`;
}

function makePhpTable(
  code: "mead" | "spokane",
  count: number,
  startSeq: number,
  kind: "first" | "all",
) {
  const shown = kind === "first" ? Math.min(20, count) : count;
  const rows: string[] = [];

  for (let i = 0; i < shown; i += 1) {
    const idx = i + 1;
    const seq = startSeq + i;
    const stock = `S${seq}`;
    const viewHref = `yard_locationsview.php?showdetail=&Stock_Ticket=${stock}`;
    const imgSrc = `https://newautopart.net/includes/pullandsave/${code}_photos/${seq}_01.jpg`;
    rows.push(
      `<tr data-rowindex="${idx}" id="r${idx}_yard_locations" data-rowtype="1">` +
        `<td data-name="view"><a href="${viewHref}">View</a></td>` +
        `<td data-name="Image"><a href="${viewHref}"><img src="${imgSrc}"></a></td>` +
        `<td data-name="Stock_Ticket">${stock}</td>` +
        `<td data-name="Row">R5</td>` +
        `<td data-name="Date_Set">12/28/2026</td>` +
        `<td data-name="Vin">${makeVin(seq)}</td>` +
        `<td data-name="Year">2016</td>` +
        `<td data-name="Make">Toyota</td>` +
        `<td data-name="Model">Corolla</td>` +
        `</tr>`,
    );
  }

  const pagerInner =
    kind === "all"
      ? ""
      : `Records 1 to ${shown} of ${count} <select name="recperpage" onchange="this.form.submit();"><option value="ALL">All</option></select>`;

  return `<!doctype html><html><body>
    <p>${DISCLAIMER}</p>
    <script>fyard_locationslistsrch.filterList = null;</script>
    <form name="fyard_locationslistsrch" action="yard_locationslist.php">
      <input name="cmd" value="search"><input name="t" value="yard_locations"><input name="psearch" value=""><input name="psearchtype" value="">
    </form>
    <form name="ew-pager-form" action="yard_locationslist.php" method="get">${pagerInner}</form>
    <table id="tbl_yard_locationslist">
      <thead><tr>
        <th data-name="view"></th><th data-name="Image">Image</th><th data-name="Stock_Ticket">Stock Ticket</th>
        <th data-name="Row">Row</th><th data-name="Date_Set">Date Set</th><th data-name="Vin">Vin</th>
        <th data-name="Year">Year</th><th data-name="Make">Make</th><th data-name="Model">Model</th>
      </tr></thead>
      <tbody>${rows.join("")}</tbody>
    </table>
    <form name="ew-pager-form" action="yard_locationslist.php" method="get">${pagerInner}</form>
  </body></html>`;
}

describe("PULLSAVEWA_SOURCE", () => {
  test("crawls both Mead and Spokane PHP tables in 6 requests (dropping last-page bookends)", async () => {
    const pages: RecordedRun["pages"][number][] = [
      {
        envelope: {
          version: 1,
          source: "pullsavewa",
          day: "2026-12-29",
          runId: "pswa-unit-1",
          request: { method: "GET", url: "http://www.pullandsave.com/north/home.htm" },
          response: {
            status: 200,
            finalUrl: "http://www.pullandsave.com/north/home.htm",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeHome("mead"),
      },
      {
        envelope: {
          version: 1,
          source: "pullsavewa",
          day: "2026-12-29",
          runId: "pswa-unit-1",
          request: { method: "GET", url: "http://www.pullandsave.com/home.htm" },
          response: {
            status: 200,
            finalUrl: "http://www.pullandsave.com/home.htm",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makeHome("spokane"),
      },
      {
        envelope: {
          version: 1,
          source: "pullsavewa",
          day: "2026-12-29",
          runId: "pswa-unit-1",
          request: {
            method: "GET",
            url: "https://newautopart.net/includes/pullandsave/mead/yard_locationslist.php",
          },
          response: {
            status: 200,
            finalUrl: "https://newautopart.net/includes/pullandsave/mead/yard_locationslist.php",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makePhpTable("mead", 350, 1, "first"),
      },
      {
        envelope: {
          version: 1,
          source: "pullsavewa",
          day: "2026-12-29",
          runId: "pswa-unit-1",
          request: {
            method: "GET",
            url: "https://newautopart.net/includes/pullandsave/spokane/yard_locationslist.php",
          },
          response: {
            status: 200,
            finalUrl: "https://newautopart.net/includes/pullandsave/spokane/yard_locationslist.php",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makePhpTable("spokane", 350, 1000, "first"),
      },
      {
        envelope: {
          version: 1,
          source: "pullsavewa",
          day: "2026-12-29",
          runId: "pswa-unit-1",
          request: {
            method: "GET",
            url: "https://newautopart.net/includes/pullandsave/mead/yard_locationslist.php?recperpage=ALL",
          },
          response: {
            status: 200,
            finalUrl:
              "https://newautopart.net/includes/pullandsave/mead/yard_locationslist.php?recperpage=ALL",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makePhpTable("mead", 350, 1, "all"),
      },
      {
        envelope: {
          version: 1,
          source: "pullsavewa",
          day: "2026-12-29",
          runId: "pswa-unit-1",
          request: {
            method: "GET",
            url: "https://newautopart.net/includes/pullandsave/spokane/yard_locationslist.php?recperpage=ALL",
          },
          response: {
            status: 200,
            finalUrl:
              "https://newautopart.net/includes/pullandsave/spokane/yard_locationslist.php?recperpage=ALL",
            headers: { "content-type": "text/html" },
          },
        },
        bodyText: makePhpTable("spokane", 350, 1000, "all"),
      },
    ];

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: PULLSAVEWA_SOURCE,
        recording: { source: "pullsavewa", day: "2026-12-29", runId: "pswa-unit-1", pages },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.requestsServed).toBe(6);
    expect(res.vehicles).toHaveLength(700);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "https://newautopart.net/includes/pullandsave/mead_photos/1_01.jpg",
    );
    expect(res.vehicles[0]?.vehicle.availableDate).toBe("2026-12-28T00:00:00.000Z");
  });
});
