import { expect, test } from "bun:test";
import { chainPages } from "./chain-directory.ts";

test("a preserved yard keeps its own check date while chain coverage follows accepted source publications", () => {
  const day = 86_400_000;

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
    capturedAt: 10 * day,
    ownerHidden: [],
    publications: [{ source: "pyp", publishedAt: 9 * day }],
    yards: [
      { ...yard, code: "a", check: { at: 7 * day } },
      { ...yard, code: "b", check: { at: null } },
      { ...yard, code: "c", check: null },
    ],
  });

  expect(chain?.current).toBe(3);
  expect(chain?.latest).toBe(9 * day);
  expect(chain?.yards.map((yard) => yard.checkedLabel)).toEqual([
    "Last checked 3 days ago",
    "Last check unknown",
    null,
  ]);
  expect(new Set(chain?.yards.map((yard) => yard.href)).size).toBe(3);
});
