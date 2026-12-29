import { describe, test, expect } from "bun:test";
import { compileSearchExpression } from "./compile-search-expression";

describe("expression execution", () => {
  test("keeps globally required keywords and phrases in normal text matching", () => {
    expect(
      compileSearchExpression(
        'pickup "crew cab" !diesel (make:Volvo OR make:Saab) year:<2000',
      ),
    ).toEqual({
      success: true,
      data: {
        query: 'pickup "crew cab" -diesel',
        filters: '(makeAliases:"Volvo" OR makeAliases:"Saab") AND year < 2000',
        requiresTokens: false,
        hasFields: true,
      },
    });
  });
  test("distributes cross-field facet groups without flattening their meaning", () => {
    const result = compileSearchExpression(
      "(make:Volvo state:Texas) OR (make:Saab state:Iowa)",
    );
    expect(result.success).toBe(true);
    if (result.success)
      expect(result.data.filters).toBe(
        '(makeAliases:"Volvo" OR makeAliases:"Saab") AND (makeAliases:"Volvo" OR state:"Iowa") AND (state:"Texas" OR makeAliases:"Saab") AND (state:"Texas" OR state:"Iowa")',
      );
  });
  test("rejects unsupported or explosive queries instead of weakening them", () => {
    for (const text of [
      "make:Volvo OR year:<2000",
      Array.from({ length: 9 }, () => "(make:Volvo state:Texas)").join(" OR "),
      "(".repeat(14) + "Volvo" + ")".repeat(14),
    ])
      expect(compileSearchExpression(text).success).toBe(false);
  });
});

test("rollout make exclusions distribute over OR without dropping either identity", () => {
  expect(compileSearchExpression("!make:Chevrolet", false)).toMatchObject({
    success: true,
    data: {
      filters: 'NOT make:"Chevrolet" AND NOT searchTokens:"make=chevrolet"',
    },
  });
  expect(
    compileSearchExpression("!make:Chevrolet OR color:Red", false),
  ).toMatchObject({
    success: true,
    data: {
      filters:
        '(NOT make:"Chevrolet" OR color:"Red") AND (NOT searchTokens:"make=chevrolet" OR color:"Red")',
    },
  });
});
