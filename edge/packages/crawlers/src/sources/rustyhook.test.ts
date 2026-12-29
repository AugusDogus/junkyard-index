import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { RUSTYHOOK_SOURCE } from "./rustyhook.ts";

const HEADER =
  "<div>Rusty Hook Auto Salvage in Pittsburgh 3015 Mt. Troy Rd. Pittsburgh, PA 15212</div><div>Pittsburgh Yard Loose Parts</div>";

function makeDetailHtml(opts: {
  readonly title: string;
  readonly vin: string;
  readonly year: string;
  readonly make: string;
  readonly model: string;
  readonly notes?: string;
}): string {
  const fields: readonly [string, string][] = [
    ["VIN", opts.vin],
    ["Stock Number", "101"],
    ["Year", opts.year],
    ["Make", opts.make],
    ["Model", opts.model],
    ["Exterior Color", "Blue"],
    ["Engine", "2.0L"],
    ["Transmission", "Auto"],
    ["Car Notes", opts.notes ?? "Parting out cleanly."],
  ];

  const rows = fields
    .map(([k, v]) => `<tr><td><h3>${k}</h3></td></tr><tr><td>${v}</td></tr>`)
    .join("");

  return `<html><body>${HEADER}<h2>${opts.title}</h2><table>${rows}</table><img src="Salvage/${opts.vin}/Images/Main.jpg"></body></html>`;
}

describe("rustyhook unified-engine source", () => {
  test("handles legitimate single-page catalog without pagination headers cleanly", async () => {
    const page1 = `<html><body>${HEADER}
<h3><a href="index.php?E=Detail&amp;ID=1">2013 Ford C-Max Hybrid</a></h3>
<h3><a href="index.php?E=Detail&amp;ID=0">2018 Buick Encore</a></h3>
</body></html>`;

    const mk = (url: string, bodyText: string) => ({
      envelope: {
        version: 1 as const,
        source: "rustyhook" as const,
        day: "2026-12-29" as const,
        runId: "test-1page",
        request: { method: "GET", url },
        response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
      },
      bodyText,
    });

    const recording: RecordedRun = {
      source: "rustyhook",
      day: "2026-12-29",
      runId: "test-1page",
      pages: [
        mk("http://salvage.rustyhooktowing.com/", page1),
        mk(
          "http://salvage.rustyhooktowing.com/index.php?E=Detail&ID=1",
          makeDetailHtml({
            title: "2013 Ford C-Max Hybrid",
            vin: "1FADP5AUXDL503914",
            year: "2013",
            make: "Ford",
            model: "C-Max Hybrid",
          }),
        ),
        mk(
          "http://salvage.rustyhooktowing.com/index.php?E=Detail&ID=0",
          makeDetailHtml({
            title: "2018 Buick Encore",
            vin: "KL4CJ2SB5JB574985",
            year: "2018",
            make: "Buick",
            model: "Encore",
          }),
        ),
      ],
    };

    const res = await Effect.runPromise(
      replayRecordedRun({ definition: RUSTYHOOK_SOURCE, recording }),
    );

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(2);
    expect(res.vehicles[0]?.vehicle.imageUrl).toBe(
      "http://salvage.rustyhooktowing.com/Salvage/1FADP5AUXDL503914/Images/Main.jpg",
    );
  });

  test("fails closed on half-pagination (1 bar), stray SPage links, or truncated HTML", () => {
    const start = RUSTYHOOK_SOURCE.start();
    const startPage = start.pages[0];

    if (startPage === undefined) throw new Error("expected start page");

    const mkBody = (body: string) => ({
      finalUrl: startPage.url,
      status: 200,
      fetchedAt: Date.parse("2026-12-29T06:00:00.000Z"),
      cache: { cfCacheStatus: null, ageSeconds: null },
      contentType: "text/html",
      bytes: body.length,
      body,
    });

    const halfPager = `<html><body>${HEADER}<h3>Previous 1 <a href="index.php?SPage=1">2</a> Next</h3><h3><a href="index.php?E=Detail&amp;ID=1">2013 Ford Focus</a></h3></body></html>`;
    expect(() =>
      RUSTYHOOK_SOURCE.read(startPage, mkBody(halfPager), { state: start.initialState }),
    ).toThrow(/pagination/iu);

    const straySpage = `<html><body>${HEADER}<a href="index.php?SPage=1">More</a><h3><a href="index.php?E=Detail&amp;ID=1">2013 Ford Focus</a></h3></body></html>`;
    expect(() =>
      RUSTYHOOK_SOURCE.read(startPage, mkBody(straySpage), { state: start.initialState }),
    ).toThrow(/pagination/iu);

    // Full 12-card page with stripped pagination bars and no ID=0 must fail closed.
    const twelveNoZero = Array.from(
      { length: 12 },
      (_, i) => `<h3><a href="index.php?E=Detail&amp;ID=${25 - i}">2015 Ford Focus</a></h3>`,
    ).join("");

    expect(() =>
      RUSTYHOOK_SOURCE.read(
        startPage,
        mkBody(`<html><body>${HEADER}${twelveNoZero}</body></html>`),
        {
          state: start.initialState,
        },
      ),
    ).toThrow(/pagination/iu);

    // 12-card page reaching terminal ID=0 is accepted as a complete 1-page catalog.
    const twelveWithZero = Array.from(
      { length: 12 },
      (_, i) => `<h3><a href="index.php?E=Detail&amp;ID=${11 - i}">2015 Ford Focus</a></h3>`,
    ).join("");

    const out = RUSTYHOOK_SOURCE.read(
      startPage,
      mkBody(`<html><body>${HEADER}${twelveWithZero}</body></html>`),
      { state: start.initialState },
    );

    if (out instanceof Promise) throw new Error("unexpected async");
    expect(out.next?.length).toBe(12);
  });
});
