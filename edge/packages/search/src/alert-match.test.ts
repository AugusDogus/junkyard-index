import { expect, test } from "bun:test";
import { Schema } from "effect";
import { AlertRequest } from "./alert-match.ts";
import { alertVinGroups } from "./alert-vin-pattern.ts";

test("VIN sets use actual positions and skip forbidden characters in letter ranges", () => {
  expect(alertVinGroups("1[h-k]***************")).toEqual([["0:1"], ["1:H", "1:J", "1:K"]]);

  for (const bad of ["*", "*".repeat(17), "[]", "[7-A]", "[Z-A]", "[AB", "I", "[1-]"])
    expect(alertVinGroups(bad.padEnd(17, "*"))).toBeNull();
});

test("rejects unported saved filters and query syntax at the private matcher boundary", () => {
  const decode = Schema.decodeUnknownOption(AlertRequest);

  const request = {
    query: "ford",
    filters: {},
    hiddenSources: [],
    lastCheckedAtMs: null,
    checkedThroughMs: 5000,
  };

  const strict = { onExcessProperty: "error" } as const;
  expect(decode(request, strict)._tag).toBe("Some");

  for (const filters of [{ expression: "make:ford" }, { near: {} }, { unknown: true }])
    expect(decode({ ...request, filters }, strict)._tag).toBe("None");

  for (const query of ["'08 mustang", "08 mustang", "ford OR lincoln", "2020 accord", "-white"])
    expect(decode({ ...request, query }, strict)._tag).toBe("None");
});
