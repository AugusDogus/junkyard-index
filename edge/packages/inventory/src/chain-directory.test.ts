import { expect, test } from "bun:test";
import { chainPages } from "./chain-directory.ts";

test("a preserved yard keeps its own check date while chain coverage follows per-yard freshness", () => {
  const day = 86_400_000;
  const dec10 = Date.UTC(2026, 11, 10);

  const yard = {
    source: "pyp",
    name: "North",
    city: "Atlanta",
    state: "GA",
    metadata: null,
    inventoryUrl: null,
    count: 3,
  };

  const [chain] = chainPages({
    capturedAt: dec10,
    ownerHidden: [],
    publications: [{ source: "pyp", publishedAt: dec10 - day }],
    yards: [
      { ...yard, code: "a", check: { at: dec10 - 3 * day } },
      { ...yard, code: "b", check: { at: null } },
      { ...yard, code: "c", check: null },
    ],
  });

  expect(chain?.current).toBe(1);
  expect(chain?.latest).toBe(dec10 - day);
  expect(chain?.yards.map((yard) => yard.checkedLabel)).toEqual([
    "Last checked Dec 7",
    "Last check unknown",
    null,
  ]);
  expect(new Set(chain?.yards.map((yard) => yard.href)).size).toBe(3);
});
