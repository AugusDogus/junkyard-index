import { expect, test } from "bun:test";
import { MakeInventory, type MakeRollupRow } from "./make-inventory";
import { YardMakeInventory } from "./yard-make-inventory";

test("indexable yard-make pages count every raw model", () => {
  const [make] = MakeInventory.makes([{ make: "Honda", count: 29 }]);
  if (!make) throw new Error("Missing fixture");
  const row = (code: string, model: string, count: number): MakeRollupRow => ({
    source: "pyp",
    code,
    make: "Honda",
    model,
    count,
    minYear: 2000,
    maxYear: 2005,
  });
  const pages = YardMakeInventory.indexable(make, [
    row("1", "Civic", 3),
    row("1", "Honda", 2),
    row("2", "Accord", 4),
    row("3", "Civic", 20),
  ]);
  expect(pages).toEqual([
    { source: "pyp", code: "1", slug: "honda", count: 5 },
    { source: "pyp", code: "3", slug: "honda", count: 20 },
  ]);
});
