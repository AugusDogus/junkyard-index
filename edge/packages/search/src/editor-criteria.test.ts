import { expect, test } from "bun:test";
import { basicCriteria, editorExpression } from "./editor-criteria.ts";
import { parseExpression } from "./search-expression.ts";

test("converts typed model years and preserves the historic scope of adjacent OR terms", () => {
  expect(
    editorExpression(
      { minYear: 1999, facets: { yards: ["Pick-n-Pull, Stockton"] } },
      "'98-02 civic",
      2027,
    ),
  ).toBe(
    'civic AND year:>=1999 AND year:<=2002 AND yard:"Pick-n-Pull, Stockton" AND yardType:self_service',
  );
  expect(editorExpression({ yardTypes: [] }, "truck ford OR chevy diesel", 2027)).toBe(
    "truck AND diesel AND (ford OR chevy)",
  );
});

test("round trips basic criteria without losing a comma yard or an independent arrival window", () => {
  const scoped = {
    query: "civic",
    facets: { yards: ["Pick-n-Pull, Stockton"], makes: ["HONDA", "ACURA"] },
    yardTypes: ["full_service"],
    minYear: 2003,
    arrivalWindow: "24h",
  } as const;

  const parsed = parseExpression(editorExpression(scoped, scoped.query, 2027));
  expect(parsed.success && basicCriteria(parsed.value, { arrivalWindow: "24h" }, 2027)).toEqual(
    scoped,
  );
});

test("cross-field OR and incompatible year bounds stay in advanced mode", () => {
  for (const text of [
    "make:HONDA OR year:1998",
    "year:<1998 AND year:>2001",
    "!diesel",
    "make:HONDA AND make:FORD",
  ]) {
    const parsed = parseExpression(text);
    expect(parsed.success && basicCriteria(parsed.value, {}, 2027)).toBeNull();
  }
});
