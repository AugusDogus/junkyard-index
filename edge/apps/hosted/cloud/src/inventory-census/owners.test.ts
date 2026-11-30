import { expect, test } from "bun:test";
import { isRetiredMirror, keepsVin } from "./owners.ts";

test("live higher-priority VINs remain with their owner until missing or retired", () => {
  expect(keepsVin("alshned", "pyp", null)).toBe(true);
  expect(keepsVin("alshned", "lonestarimports", null)).toBe(true);

  for (const source of ["alshned", "autorecycler", "brandywine", "upullitne", "unknown"])
    expect(keepsVin("alshned", source, null)).toBe(false);
  expect(keepsVin("alshned", "pyp", 0)).toBe(false);
  expect(keepsVin("chasencars", "alsauto", null)).toBe(true);
  expect(keepsVin("chasencars", "weberbrothers", null)).toBe(false);
  expect(keepsVin("chasencars", "chasencars", null)).toBe(false);
});

test("retires observed direct-provider mirrors only for verified AutoRecycler yards", () => {
  const org = "1729734766990x950099823086187300";
  expect(isRetiredMirror("autorecycler", " 3__LOOKUP__" + org + " ")).toBe(true);
  expect(isRetiredMirror("autorecycler", "x__LOOKUP__" + org)).toBe(false);
  expect(isRetiredMirror("autorecycler", "1729734766990x950099823086187301")).toBe(false);
  expect(isRetiredMirror("pyp", org)).toBe(false);
});
