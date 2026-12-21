import type { SqlClient } from "effect/sql";
import type { Condition } from "./search-expression.ts";

export function expressionFilter(sql: SqlClient.SqlClient, condition: Condition) {
  const { field, comparison, value } = condition;

  if (field === "year") {
    const year = Number(value);

    switch (comparison) {
      case "is":
        return sql`year = ${year}`;
      case "not":
        return sql`year <> ${year}`;
      case "<":
        return sql`year < ${year}`;
      case ">":
        return sql`year > ${year}`;
      case "<=":
        return sql`year <= ${year}`;
      case ">=":
        return sql`year >= ${year}`;
    }
  }

  const normalized = value.toLowerCase();

  const clause = {
    text: sql`search_tokens @> ARRAY[${normalized}]::text[]`,
    make: sql`make_aliases @> ARRAY[${normalized}]::text[]`,
    color: sql`lower(color) = ${normalized}`,
    yard: sql`lower(card->>'locationName') = ${normalized}`,
    state: sql`lower(card->>'state') = ${normalized}`,
    source: sql`source = ${value}`,
    yardType: sql`service IN (${value},'both')`,
    drivetrain: sql`lower(drivetrain) = ${normalized}`,
    transmission: sql`lower(transmission_kind) = ${normalized}`,
    engine: sql`EXISTS (SELECT FROM unnest(engine_specs) s WHERE lower(s) = ${normalized})`,
    trim: sql`trim_lower = ${normalized}`,
  }[field];

  return comparison === "not" ? sql`(${clause}) IS NOT TRUE` : clause;
}
