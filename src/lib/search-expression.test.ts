import { describe, expect, test } from "bun:test";
import { parseExpression, serializeExpression } from "./search-expression";

describe("search expression", () => {
  test("builder serialization preserves quoted literals and escaped values", () => {
    for (const input of [
      '"-diesel"',
      '"make:Volvo"',
      '"AND"',
      'yard:"Augie\\\"s: west yard"',
    ]) {
      const parsed = parseExpression(input);
      expect(parsed.success).toBe(true);
      if (parsed.success)
        expect(parseExpression(serializeExpression(parsed.value))).toEqual(
          parsed,
        );
    }
  });
  test("invalid input is rejected without a success-shaped fallback", () => {
    for (const input of [
      'yard:"unfinished',
      "Ford OR",
      "year:twenty",
      "year:<20",
      "unknown:value",
      "(Ford OR Saab",
      "source:custom",
      "!",
      "Ford AND",
    ])
      expect(parseExpression(input).success).toBe(false);
  });
  test("empty nested groups do not produce dangling operators", () => {
    expect(
      serializeExpression({
        kind: "group",
        operator: "AND",
        children: [
          {
            kind: "condition",
            field: "make",
            comparison: "is",
            value: "Volvo",
          },
          { kind: "group", operator: "OR", children: [] },
        ],
      }),
    ).toBe("make:Volvo");
  });
});
