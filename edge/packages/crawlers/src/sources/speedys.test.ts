import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { ChunkRunOutcome } from "../engine/runner.ts";
import { replayRecordedRun, type RecordedRun } from "../testing/replay.ts";
import { SPEEDYS_SOURCE } from "./speedys.ts";

const CATALOG_HTML = `<html><body><header>Speedy's Transmission</header><main>
<h6>MAKES</h6>
<a href="https://parts.speedysgroup.com/partingout/?cat=0&amp;pag=0">ALL</a>
<a href="https://parts.speedysgroup.com/partingout/?cat=478&amp;pag=0">BMW (1)</a>
<a href="https://parts.speedysgroup.com/car/?car=1"><h5 class="card-title">BMW</h5><p class="card-text">328i - 2014</p></a>
<ul class="pagination"></ul>
</main></body></html>`;

const DETAIL_HTML = `<html><body><header>Speedy's Transmission</header><main>
<div class="flex-center borde2"><h5>BMW</h5><p class="text-seconday">328i</p><p class="text-seconday">2014</p><span>5300 Midlothian Turnpike Richmond, VA 23225</span></div><div class="p-2"></div>
<p>Inventory # 1</p>
<p>VIN: WBA3A5C57EF600001</p>
<p>Make: BMW, Model: 328i, Year: 2014</p>
</main></body></html>`;

function recordingOf(detailHtml: string): RecordedRun {
  const mk = (url: string, bodyText: string) => ({
    envelope: {
      version: 1 as const,
      source: "speedys" as const,
      day: "2026-12-29" as const,
      runId: "test-speedys",
      request: { method: "GET", url },
      response: { status: 200, finalUrl: url, headers: { "content-type": "text/html" } },
    },
    bodyText,
  });

  return {
    source: "speedys",
    day: "2026-12-29",
    runId: "test-speedys",
    pages: [
      mk("https://parts.speedysgroup.com/partingout/", CATALOG_HTML),
      mk("https://parts.speedysgroup.com/partingout/?cat=0&pag=0", CATALOG_HTML),
      mk("https://parts.speedysgroup.com/partingout/?cat=478&pag=0", CATALOG_HTML),
      mk("https://parts.speedysgroup.com/car/?car=1", detailHtml),
    ],
  };
}

const replay = (detailHtml: string) =>
  Effect.runPromise(
    replayRecordedRun({ definition: SPEEDYS_SOURCE, recording: recordingOf(detailHtml) }),
  );

describe("speedys unified-engine source", () => {
  test("reconciles default, ALL, and make categories then extracts detail donor", async () => {
    const res = await replay(DETAIL_HTML);

    expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome)).toBe(true);
    expect(res.vehicles.length).toBe(1);
    expect(res.vehicles[0]?.vehicle.vin).toBe("WBA3A5C57EF600001");
    expect(res.vehicles[0]?.vehicle.stockNumber).toBe("1");
  });

  test("a new street in the same town still publishes, and a car listed in another town does not", async () => {
    const moved = await replay(
      DETAIL_HTML.replace(
        "5300 Midlothian Turnpike Richmond, VA 23225",
        "12 New Road Richmond, VA 23299",
      ),
    );

    expect(moved.vehicles).toHaveLength(1);

    for (const foreign of ["12 Other Road Norfolk, VA 23501", "12 Foreign Rd"]) {
      const res = await replay(
        DETAIL_HTML.replace("5300 Midlothian Turnpike Richmond, VA 23225", foreign),
      );

      expect(ChunkRunOutcome.$is("Complete")(res.finalOutcome), foreign).toBe(false);
      expect(res.vehicles, foreign).toHaveLength(0);
    }
  });
});
