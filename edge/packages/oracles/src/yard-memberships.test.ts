import { expect, test } from "bun:test";
import { compareMemberships, readMemberships } from "./yard-memberships.ts";

const rows = (...records: readonly unknown[]) =>
  records.map((r) => JSON.stringify(r)).join("\n") + "\n";

test("counts both catalogs and vehicle owners, including swaps, moves and missing VINs", () => {
  const old = readMemberships(
    rows(
      ["yard", "x", "a"],
      ["yard", "x", "empty"],
      [
        "vehicles",
        "x",
        "a",
        [
          ["u", 1],
          ["v", 1],
          ["m", 0],
        ],
      ],
      ["totals", 2, 3, 2],
    ),
  );

  const next = readMemberships(
    rows(
      ["yard", "x", "a"],
      [
        "vehicles",
        "x",
        "a",
        [
          ["w", 1],
          ["m", 1],
          ["u", 0],
        ],
      ],
      ["vehicles", "x", "b", [["v", 1]]],
      ["totals", 1, 4, 3],
    ),
  );

  const [a, b, empty] = compareMemberships(old, next);
  expect(a).toMatchObject({
    code: "a",
    aboveOnePercent: false,
    equalCountDifferentVins: true,
    shared: 0,
    onlyTurso: { absent: 0, markedMissing: 1, activeElsewhere: 1, total: 2 },
    onlyPostgres: { absent: 1, markedMissing: 1, activeElsewhere: 0, total: 2 },
  });
  expect(b).toMatchObject({
    turso: null,
    postgres: { registered: false, active: 1 },
    aboveOnePercent: true,
    onlyPostgres: { activeElsewhere: 1 },
  });
  expect(empty).toMatchObject({
    code: "empty",
    turso: { registered: true, active: 0 },
    postgres: null,
    aboveOnePercent: false,
  });
});

test("one percent uses old-stack active VINs and an exact integer boundary", () => {
  const snapshot = (n: number) =>
    readMemberships(
      rows(
        ["vehicles", "x", "a", Array.from({ length: n }, (_, i) => [String(i), 1])],
        ["totals", 0, n, n],
      ),
    );

  expect(compareMemberships(snapshot(100), snapshot(99))[0]?.aboveOnePercent).toBe(false);
  expect(compareMemberships(snapshot(99), snapshot(100))[0]?.aboveOnePercent).toBe(true);
});

test("incomplete, repeated and ambiguous records fail comparison", () => {
  for (const input of [
    rows(["vehicles", "x", "a", [["v", 1]]]),
    rows(["totals", 1, 0, 0]),
    rows(["totals", 0, 0, 0], ["totals", 0, 0, 0]),
    rows(["yard", "x", "a"], ["yard", "x", "a"], ["totals", 2, 0, 0]),
    rows(
      ["vehicles", "x", "a", [["v", 1]]],
      ["vehicles", "x", "b", [["v", 0]]],
      ["totals", 0, 2, 1],
    ),
    rows(
      ["vehicles", "x", "a", [["v", 1]]],
      ["vehicles", "x", "a", [["w", 1]]],
      ["totals", 0, 2, 2],
    ),
    rows(["vehicles", "x", "a", [["v", 1]]], ["totals", 0, 1, 0]),
  ])
    expect(() => readMemberships(input)).toThrow();
});
