import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Effect } from "effect";
import { z } from "zod";
import { streamCstruckInventory } from "./cstruck-connector";
import { CstruckCursor } from "./cstruck-cursor";
import { streamDutchersInventoryWithRequestGate } from "./dutchers-connector";
import { DutchersCursor } from "./dutchers-cursor";
import { DUTCHERS_SCOPE } from "./dutchers-yard-metadata";
import { HTP_TEXT_DECODING } from "./heavytruckparts-client";
import { streamHeavytruckpartsInventory } from "./heavytruckparts-connector";
import { HeavytruckpartsCursor } from "./heavytruckparts-cursor";
import {
  decodeResponseText,
  type ResponseTextDecoding,
} from "./ipullupull-response-text";

// Live GETs of 2026-12-09 (see heavytruckparts-test-site.ts). Since
// 2026-12-05 every listing request with SortBy returns HTTP 200 with a body
// that stops after the top pagination: no rows and no </html>. This replay
// serves that truncated page for every SortBy URL, as the site does, and the
// saved page for every other URL it read.
const dec9 = z
  .object({
    capturedAt: z.string(),
    pages: z.record(z.object({ url: z.string(), latin1: z.string() }).strict()),
  })
  .strict()
  .parse(
    JSON.parse(
      gunzipSync(
        readFileSync(
          new URL(
            "./heavytruckparts-test-fixtures/unsorted-2026-12-09.json.gz",
            import.meta.url,
          ),
        ),
      ).toString(),
    ),
  );
const truncated = new Map([
  ["4594927", "rydemore-sortby-year"],
  ["3987345", "dutchers-sortby-year"],
  ["7131988", "cstruck-sortby-year-asc"],
]);
function site(decoding: ResponseTextDecoding) {
  const requested: string[] = [];
  const text = (key: string) => {
    const entry = dec9.pages[key];
    if (!entry) throw new Error("Missing 2026-12-09 page " + key);
    return decodeResponseText(Buffer.from(entry.latin1, "latin1"), decoding);
  };
  return {
    requested,
    read(url: string) {
      requested.push(url);
      if (url.includes("SortBy=")) {
        const key = truncated.get(/fltpc=(\d+)/.exec(url)?.[1] ?? "");
        if (key) return text(key);
      }
      const key = Object.keys(dec9.pages).find(
        (k) => dec9.pages[k]?.url === url,
      );
      if (key === undefined) throw new Error("No 2026-12-09 page for " + url);
      return text(key);
    },
  };
}

describe("2026-12-09 heavytruckparts.net census without SortBy", () => {
  test("the saved SortBy pages stop after the top pagination, while the unsorted listing is complete", () => {
    for (const key of truncated.values()) {
      const raw = site("utf-8-replace").read(dec9.pages[key]?.url ?? "");
      expect(raw).not.toContain("</html>");
      expect(raw).toContain(">Next</a>");
      expect(raw).not.toContain("/item/");
    }
    const listing = site(HTP_TEXT_DECODING).read(
      "https://www.heavytruckparts.net/search/Any/Any/Complete-Vehicle?fltpc=4594927&store=1",
    );
    expect(listing.trimEnd().endsWith("</html>")).toBe(true);
    expect(listing.match(/\/item\/[^']*\/4594927\/1\/\d+'/g)?.length).toBe(50);
  });

  test("HTP completes Rydemore's census from its unsorted listing and year slices", async () => {
    const live = site(HTP_TEXT_DECODING);
    // Store, opening census, closing census, store: ten GETs over two chunks.
    let cursor = HeavytruckpartsCursor.initial();
    for (const maxPages of [8, 2]) {
      const result = await Effect.runPromise(
        streamHeavytruckpartsInventory({
          startCursor: cursor,
          maxPages,
          readPage: (url) => Effect.sync(() => live.read(url)),
          onBatch: () => Effect.void,
        }),
      );
      expect(result.status).toBe("paused");
      cursor = result.cursor;
    }
    expect(live.requested.filter((url) => url.includes("SortBy"))).toEqual([]);
    expect(
      cursor.completed.map((c) => [
        c.code,
        c.total,
        c.opening.length,
        c.closing.length,
      ]),
    ).toEqual([["rydemore", 39, 4, 4]]);
    expect(
      new Set(
        cursor.completed.flatMap((c) =>
          c.opening.flatMap((p) => p.records.map((r) => r.id)),
        ),
      ).size,
    ).toBe(39);
  });

  test("Dutcher reads its unsorted listing, not a truncated SortBy order", async () => {
    const scope = z
      .array(z.string())
      .parse(
        JSON.parse(
          gunzipSync(
            readFileSync(
              new URL(
                "./dutchers-test-fixtures/native.json.gz",
                import.meta.url,
              ),
            ),
          ).toString(),
        ),
      )[0];
    if (scope === undefined) throw new Error("Dutcher scope missing");
    const live = site("utf-8-fatal");
    const result = await Effect.runPromise(
      streamDutchersInventoryWithRequestGate(
        {
          startCursor: DutchersCursor.initial(),
          maxPages: 3,
          readPage: (url) =>
            Effect.sync(() =>
              url === DUTCHERS_SCOPE ? scope : live.read(url),
            ),
          onBatch: () => Effect.void,
        },
        (request) => request,
      ),
    );
    expect(live.requested.filter((url) => url.includes("SortBy"))).toEqual([]);
    expect(result.status).toBe("paused");
    expect(result.cursor).toMatchObject({ phase: "opening", total: 598 });
  });

  test("C&S completes opening and closing censuses whose 64-row listing holds only 57 distinct items", async () => {
    const live = site("utf-8-fatal");
    let cursor = CstruckCursor.initial();
    for (let chunk = 0; chunk < 10; chunk++) {
      const result = await Effect.runPromise(
        streamCstruckInventory({
          startCursor: cursor,
          previousAcceptedCount: null,
          maxPages: 8,
          readPage: (url) => Effect.sync(() => live.read(url)),
          onBatch: () => Effect.void,
        }),
      );
      cursor = result.cursor;
      if (result.status !== "complete") continue;
      expect(live.requested.filter((url) => url.includes("SortBy"))).toEqual(
        [],
      );
      expect(result.accounting.recordsProcessed).toBe(64);
      expect(result.warnings.some((w) => w.includes("store page counts"))).toBe(
        false,
      );
      return;
    }
    throw new Error("C&S census did not complete");
  });
});
