import { expect, test } from "bun:test";
import { decodeArioGroup } from "./ario.ts";
import { splitArioWindow } from "./census.ts";
import { decodeLegacyPage, legacyWindow } from "./legacy.ts";
import { selectFeed } from "./selection.ts";
import { ARIO_CUSTOMER_YARDS } from "./yards.ts";

const yard = ARIO_CUSTOMER_YARDS[0];

function window(id: string, rank: number) {
  return decodeArioGroup({
    items: [{ id: "1", yard: yard.slug, yard_id: id, item_rank: rank, total_yard_inventory: 480 }],
    total: 480,
    yards_meta: [
      { yard: yard.slug, returned: 1, total_matching: 480, truncated: true, next_offset: 100 },
    ],
  });
}

test("requires the physical yard UUID and ranks inside the requested window", () => {
  expect(splitArioWindow([yard], 100, window(yard.id, 190))[0]?.total).toBe(480);
  expect(() => splitArioWindow([yard], 100, window(ARIO_CUSTOMER_YARDS[1].id, 190))).toThrow();
  expect(() => splitArioWindow([yard], 100, window(yard.id, 100))).toThrow();
});

test("only an empty, strictly bounded legacy query closes a traversal", () => {
  const page = decodeLegacyPage({
    responses: [{ hits: { hits: [{ _id: "90x1" }] }, at_end: true }],
  });

  expect(legacyWindow(page, null).next).toBe("90x1");
  expect(() => legacyWindow(page, "90x1")).toThrow();
  expect(() =>
    decodeLegacyPage({ responses: [{ error: "partial", hits: { hits: [] } }] }),
  ).toThrow();
});

test("chooses the latest valid addition and gives Ario an exact tie", () => {
  const day = 86400000;
  const asOf = day * 80;
  expect(selectFeed(asOf - 60 * day, null, asOf)).toBe("ario");
  expect(selectFeed(asOf - 60 * day - 1, null, asOf)).toBe("stale");
  expect(selectFeed(asOf + 1, asOf - day, asOf)).toBe("legacy");
  expect(selectFeed(asOf, asOf, asOf)).toBe("ario");
});
