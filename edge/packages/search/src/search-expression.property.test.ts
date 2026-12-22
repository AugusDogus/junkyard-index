import { expect } from "bun:test";
import { activeIngestionSources } from "@junkyard-index/inventory/source";
import { gen, property, type Gen } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import {
  parseExpression,
  serializeExpression,
  type Comparison,
  type Condition,
  type Expression,
} from "./search-expression.ts";

const TEXT_FIELDS = [
  "text",
  "make",
  "color",
  "state",
  "yard",
  "drivetrain",
  "transmission",
  "engine",
  "trim",
] as const;

const YEAR_COMPARISONS: readonly Comparison[] = ["is", "not", "<", "<=", ">", ">="];

const VALUE_GEN = gen.oneOf(
  gen.constantFrom(
    "Honda",
    "F-150",
    "AND",
    "OR",
    "NOT",
    "-dash",
    "!bang",
    "make:Ford",
    "U Pull-It Omaha",
    'quote"inside',
    "slash\\end\\",
    "(paren)",
    "3.5L V6",
  ),
  gen
    .string({ minLength: 1, maxLength: 10, charset: "ascii" })
    .filter((value) => value.trim().length > 0),
);

const conditionGen: Gen<Condition> = gen.oneOf(
  gen.record({
    kind: gen.constant("condition" as const),
    field: gen.constantFrom(...TEXT_FIELDS),
    comparison: gen.constantFrom("is" as const, "not" as const),
    value: VALUE_GEN,
  }),
  gen.record({
    kind: gen.constant("condition" as const),
    field: gen.constant("year" as const),
    comparison: gen.constantFrom(...YEAR_COMPARISONS),
    value: gen.int({ min: 1950, max: 2027 }).map((year) => String(year)),
  }),
  gen.record({
    kind: gen.constant("condition" as const),
    field: gen.constant("source" as const),
    comparison: gen.constantFrom("is" as const, "not" as const),
    value: gen.constantFrom(...activeIngestionSources),
  }),
  gen.record({
    kind: gen.constant("condition" as const),
    field: gen.constant("yardType" as const),
    comparison: gen.constant("is" as const),
    value: gen.constantFrom("self_service", "full_service"),
  }),
);

const expressionGen: Gen<Expression> = gen.recursive<Expression>(
  conditionGen,
  (next) =>
    gen.oneOf(
      conditionGen,
      gen.record({
        kind: gen.constant("group" as const),
        operator: gen.constantFrom("AND" as const, "OR" as const),
        children: gen.array(next, { minLength: 2, maxLength: 3 }),
      }),
    ),
  { maxDepth: 3 },
);

propTest(
  "parseExpression(serializeExpression(expr)) round-trips arbitrary valid ASTs",
  property(expressionGen, (expr, cx) => {
    cx.collect(expr.kind);

    const serialized = serializeExpression(expr);
    const parsed = parseExpression(serialized);

    expect(parsed.success).toBe(true);

    if (!parsed.success) return;

    expect(parsed.value).toEqual(expr);
    expect(serializeExpression(parsed.value)).toBe(serialized);
  }),
);

const rawExpressionFragment = gen.oneOf(
  gen.constantFrom(
    "(",
    ")",
    "AND",
    "OR",
    "NOT",
    "!",
    "-",
    '"',
    "\\",
    "make:Ford",
    "year:>=2000",
    "year:1999",
    "yardType:self_service",
    "!yardType:full_service",
    "unknown:foo",
    'yard:"Pick n Pull"',
    " ",
  ),
  gen.string({ maxLength: 8, charset: "ascii" }),
);

propTest(
  "parseExpression never throws on arbitrary input and any accepted input round-trips through serializeExpression",
  property(
    gen.array(rawExpressionFragment, { maxLength: 10 }).map((parts) => parts.join(" ")),
    (input, cx) => {
      const first = parseExpression(input);
      cx.collect(first.success ? "accepted" : "rejected");

      if (!first.success) {
        expect(first.error.length).toBeGreaterThan(0);

        return;
      }

      const printed = serializeExpression(first.value);
      const second = parseExpression(printed);
      expect(second.success).toBe(true);

      if (second.success) {
        expect(second.value).toEqual(first.value);
      }
    },
  ),
);

propTest(
  "parseExpression enforces length and parenthesis depth limits",
  property(gen.int({ min: 13, max: 20 }), (depth) => {
    const deep = "(".repeat(depth) + "make:Ford" + ")".repeat(depth);
    expect(parseExpression(deep).success).toBe(false);

    const tooLong = "a".repeat(4097);
    expect(parseExpression(tooLong).success).toBe(false);
  }),
);
