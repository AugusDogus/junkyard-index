import { expect, test } from "bun:test";
import { isRetiredMirror, keepsBristolVin, keepsCaltonVin } from "./owners.ts";

test("live higher-priority VINs remain with their owner until missing or retired", () => {
  expect(keepsBristolVin("pyp", null)).toBe(true);
  expect(keepsBristolVin("lonestarimports", null)).toBe(true);

  for (const source of ["alshned", "autorecycler", "brandywine", "upullitne", "unknown"])
    expect(keepsBristolVin(source, null)).toBe(false);
  expect(keepsBristolVin("pyp", 0)).toBe(false);
});

test("retires observed direct-provider mirrors only for verified AutoRecycler yards", () => {
  const org = "1729734766990x950099823086187300";
  expect(isRetiredMirror("autorecycler", " 3__LOOKUP__" + org + " ")).toBe(true);
  expect(isRetiredMirror("autorecycler", "x__LOOKUP__" + org)).toBe(false);
  expect(isRetiredMirror("autorecycler", "1729734766990x950099823086187301")).toBe(false);
  expect(isRetiredMirror("pyp", org)).toBe(false);
});

test("Calton preserves the pinned priority above its native source", () => {
  expect(keepsCaltonVin("row52")).toBe(true);
  expect(keepsCaltonVin("rmmdtp")).toBe(true);
  expect(keepsCaltonVin("bigtruckpage")).toBe(false);
  expect(keepsCaltonVin("alshned")).toBe(false);
  expect(keepsCaltonVin("autorecycler")).toBe(false);
});
