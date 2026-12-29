import { expect, test } from "bun:test";
import { MakeFilter } from "./make-filter";

test("preserves raw and normalized source makes without broadening other records", () => {
  expect(MakeFilter.aliases("GMC", "CHEVROLET")).toEqual([
    "GMC",
    "CHEVROLET",
    "Chevrolet",
  ]);
  expect(MakeFilter.aliases("GMC", "GMC")).toEqual(["GMC"]);
  expect(MakeFilter.aliases("GMC")).not.toContain("Chevrolet");
});

test("basic saved refinements use per-record make aliases while other facets stay unchanged", () => {
  expect(
    MakeFilter.facets([
      ["make:Chevrolet", "make:Ford"],
      "source:pyp",
      ["make:-GMC"],
    ]),
  ).toEqual([
    ["makeAliases:Chevrolet", "makeAliases:Ford"],
    "source:pyp",
    ["makeAliases:-GMC"],
  ]);
});

test("rollout make facets retain OR selections and excluded makes without widening scope", () => {
  expect(
    MakeFilter.facets(
      [["make:Chevrolet", "make:Ford"], "source:pyp", "make:-GMC"],
      false,
    ),
  ).toEqual([
    [
      "make:Chevrolet",
      "searchTokens:make=chevrolet",
      "make:Ford",
      "searchTokens:make=ford",
    ],
    "source:pyp",
    "make:-GMC",
    "searchTokens:-make=gmc",
  ]);
  expect(MakeFilter.facets([["make:-GMC", "source:pyp"]], false)).toEqual([
    ["make:-GMC", "source:pyp"],
    ["searchTokens:-make=gmc", "source:pyp"],
  ]);
  expect(MakeFilter.token(" Land   Rover ")).toBe("make=land rover");
});
