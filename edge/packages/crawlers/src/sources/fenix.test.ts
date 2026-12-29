import { describe, expect, test } from "bun:test";
import { Effect, Predicate } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { FENIX_SOURCE } from "./fenix.ts";

function buildYardCards(): string {
  const yards = [
    [
      "Elmira",
      "1592 Sears Road",
      "Elmira, NY 14903",
      "ll=42.15589,-76.86269",
      "6077393851",
      "/elmira-ny?setLocation=elmira-ny",
    ],
    [
      "Binghamton",
      "230 Colesville Rd",
      "Binghamton, NY 13904",
      "ll=42.108492,-75.820253",
      "6077751900",
      "/binghamton-ny?setLocation=binghamton-ny",
    ],
    [
      "East Syracuse",
      "7030 Myers Road",
      "East Syracuse, NY 13057",
      "!3d43.094055!4d-76.037907",
      "3156567533",
      "/east-syracuse-ny?setLocation=east-syracuse-ny",
    ],
    [
      "Moultrie",
      "232 Industrial Road",
      "Moultrie, GA 31768",
      "ll=31.18786,-83.735001",
      "2299851052",
      "/moultrie-ga?setLocation=moultrie-ga",
    ],
  ];

  return yards
    .map(
      ([city, addr, csz, pin, tel, link]) =>
        `<div class="fnx-ls-location-card"><div>${city}</div><div>${addr}</div><div>${csz}</div><a href="https://maps.google.com/?${pin}">Map</a><a href="tel:${tel}">Call</a><a href="${link}">Loc</a></div>`,
    )
    .join("");
}

function buildFenixHtml(opts: {
  readonly bodyClass: string;
  readonly locationLabel: string;
  readonly sortCol: "date_placed" | "model";
  readonly order: "DESC" | "ASC";
  readonly page: number;
  readonly lastPage: number;
  readonly rows: readonly { readonly id: string; readonly vin: string; readonly model: string }[];
}): string {
  const opp = opts.order === "DESC" ? "ASC" : "DESC";
  const oppHref = `/recent-inventory/?sort_column=${opts.sortCol}&amp;sort_direction=${opp}&amp;pg=${opts.page}`;

  const thDate =
    opts.sortCol === "date_placed"
      ? `<th onclick="window.location.href='${oppHref}'">Date Placed In Yard</th>`
      : `<th>Date Placed In Yard</th>`;

  const thModel =
    opts.sortCol === "model"
      ? `<th onclick="window.location.href='${oppHref}'">Model</th>`
      : `<th>Model</th>`;

  const trs = opts.rows
    .map(
      (r) =>
        `<tr><td>12/28/26</td><td>Honda</td><td>${r.model}</td><td>2014</td><td>12</td><td>${r.vin}</td><td>${r.id}</td><td>${opts.locationLabel}</td><td></td><td><a href="/inventory/${r.id}/">View</a></td></tr>`,
    )
    .join("");

  const base = `/recent-inventory/?sort_column=${opts.sortCol}&amp;sort_direction=${opts.order}`;

  return `<html><body class="${opts.bodyClass}">${buildYardCards()}<p>View the full inventory of cars placed in our yard. Our inventory is always being updated.</p>
<table id="inv-table"><thead><tr>${thDate}<th>Make</th>${thModel}<th>Year</th><th>Row</th><th>VIN</th><th>Stock Number</th><th>Location</th><th>Image</th><th></th></tr></thead><tbody>${trs}</tbody></table>
<div class="fnx-pagination"><span>${opts.page} of ${opts.lastPage}</span><a href="${base}&amp;pg=${opts.page + 1}">&gt;</a><a href="${base}&amp;pg=${opts.lastPage}">&gt;&gt;</a></div></body></html>`;
}

describe("fenix unified-engine source", () => {
  test("triggers native model-sort fallback when date_placed DESC+ASC miss a date-tie car", () => {
    const start = FENIX_SOURCE.start();
    const fetchedAt = Date.parse("2026-12-29T06:00:00.000Z");

    const mkBody = (html: string, url: string) => ({
      finalUrl: url,
      status: 200,
      fetchedAt,
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: html.length,
      body: html,
    });

    // Simulate 2 rows on DESC page 1 (same ID repeated due to date tie -> descTotal=2, seenIds=1)
    const descHtml = buildFenixHtml({
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "date_placed",
      order: "DESC",
      page: 1,
      lastPage: 1,
      rows: [
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
      ],
    });

    const page1 = start.pages[0];

    if (page1 === undefined) throw new Error("expected start page");

    const out1 = FENIX_SOURCE.read(page1, mkBody(descHtml, page1.url), {
      state: start.initialState,
    });

    if (out1 instanceof Promise) throw new Error("unexpected async");
    const page2 = out1.next?.[0];

    if (page2 === undefined || out1.state === undefined) throw new Error("expected ASC page");
    expect(page2.key).toBe("fenix:elmira:date_placed:ASC:1");

    // ASC still sees only id 100000001 -> seenIds.length (1) < descTotal (2) -> triggers model ASC!
    const ascHtml = buildFenixHtml({
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "date_placed",
      order: "ASC",
      page: 1,
      lastPage: 1,
      rows: [
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
      ],
    });

    const out2 = FENIX_SOURCE.read(page2, mkBody(ascHtml, page2.url), {
      state: out1.state,
    });

    if (out2 instanceof Promise) throw new Error("unexpected async");
    const page3 = out2.next?.[0];

    if (page3 === undefined || out2.state === undefined) throw new Error("expected model ASC page");
    expect(out2.empty).toEqual({ kind: "confirmed-empty" });
    expect(page3.key).toBe("fenix:elmira:model:ASC:1");

    // model ASC recovers the missing car 100000002 -> moves on to binghamton!
    const modelAscHtml = buildFenixHtml({
      bodyClass: "elmira-ny",
      locationLabel: "Elmira, NY",
      sortCol: "model",
      order: "ASC",
      page: 1,
      lastPage: 1,
      rows: [
        { id: "100000001", vin: "1HGCM82633A004352", model: "Accord" },
        { id: "100000002", vin: "2HGFA16588H300001", model: "Civic" },
      ],
    });

    const out3 = FENIX_SOURCE.read(page3, mkBody(modelAscHtml, page3.url), {
      state: out2.state,
    });

    if (out3 instanceof Promise) throw new Error("unexpected async");
    expect(out3.cars?.length).toBe(1);
    expect(out3.claimedTotal).toEqual({ scope: "yard", count: 2 });
    expect(out3.next).toBeUndefined();
    expect(start.pages.map((p) => p.yardCode)).toEqual([
      "elmira",
      "binghamton",
      "east-syracuse",
      "moultrie",
    ]);
  });

  test("isolates a truncated Elmira page while Binghamton, East Syracuse, and Moultrie still publish", async () => {
    const mk = (url: string, bodyText: string): RecordedRun["pages"][number] => ({
      envelope: {
        version: 1,
        source: "fenix",
        day: "2026-12-29",
        runId: "test-isolation",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    });

    const mkValid = (
      bodyClass: string,
      locationLabel: string,
      order: "DESC" | "ASC",
      id: string,
      vin: string,
    ) =>
      buildFenixHtml({
        bodyClass,
        locationLabel,
        sortCol: "date_placed",
        order,
        page: 1,
        lastPage: 1,
        rows: [{ id, vin, model: "Accord" }],
      });

    const descUrl = "https://fenixupull.com/recent-inventory/";

    const ascUrl =
      "https://fenixupull.com/recent-inventory/?sort_column=date_placed&sort_direction=ASC&pg=1";

    const recording: RecordedRun = {
      source: "fenix",
      day: "2026-12-29",
      runId: "test-isolation",
      pages: [
        mk(descUrl, "<html><body>truncated without closing tags"),
        mk(
          descUrl,
          mkValid("binghamton-ny", "Binghamton, NY", "DESC", "200000001", "1HGCM82633A004352"),
        ),
        mk(
          ascUrl,
          mkValid("binghamton-ny", "Binghamton, NY", "ASC", "200000001", "1HGCM82633A004352"),
        ),
        mk(
          descUrl,
          mkValid(
            "east-syracuse-ny",
            "East Syracuse, NY",
            "DESC",
            "300000001",
            "2HGFA16588H300001",
          ),
        ),
        mk(
          ascUrl,
          mkValid("east-syracuse-ny", "East Syracuse, NY", "ASC", "300000001", "2HGFA16588H300001"),
        ),
        mk(
          descUrl,
          mkValid("moultrie-ga", "Moultrie, GA", "DESC", "400000001", "1FAHP3FN0AW123456"),
        ),
        mk(ascUrl, mkValid("moultrie-ga", "Moultrie, GA", "ASC", "400000001", "1FAHP3FN0AW123456")),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({
        definition: FENIX_SOURCE,
        recording,
        priorState: {
          priorCountsByYard: new Map([
            ["elmira", 1],
            ["binghamton", 1],
            ["east-syracuse", 1],
            ["moultrie", 1],
          ]),
        },
      }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);

    if (ChunkRunOutcome.$is("Complete")(res.finalOutcome)) {
      const tagByYard = new Map(
        res.finalOutcome.outcomes.map((o) => [
          Predicate.isTagged("AcceptedYard")(o) ? o.yard.code : o.code,
          o._tag,
        ]),
      );

      expect(tagByYard.get("elmira")).toBe("KeptYard");
      expect(tagByYard.get("binghamton")).toBe("AcceptedYard");
      expect(tagByYard.get("east-syracuse")).toBe("AcceptedYard");
      expect(tagByYard.get("moultrie")).toBe("AcceptedYard");
    }
  });
});
