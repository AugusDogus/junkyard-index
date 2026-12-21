import { legacyTerms } from "./legacy-query-terms.ts";
import { serializeExpression, type Condition, type Expression } from "./search-expression.ts";
import { SearchUrl } from "./search-url.ts";
import { typedYears } from "./typed-years.ts";

const facets = {
  makes: "make",
  colors: "color",
  states: "state",
  yards: "yard",
  sources: "source",
  drivetrains: "drivetrain",
  transmissions: "transmission",
  engines: "engine",
  trims: "trim",
} as const;

function alternatives(field: Condition["field"], values: readonly string[]): Expression {
  return {
    kind: "group",
    operator: "OR",
    children: values.map((value) => ({ kind: "condition", field, comparison: "is", value })),
  };
}

/** Translate the old keyword OR precedence and implicit model years before adding scoped facets. */
export function editorExpression(base: SearchUrl, keywords: string, latest: number) {
  const conditions: Expression[] = [];
  const typed = typedYears(base.expression ? "" : keywords, latest);
  const terms = legacyTerms(typed.query);
  let raw = base.expression ? keywords : "";

  if (!base.expression && terms.success) {
    for (const term of terms.required)
      conditions.push({
        kind: "condition",
        field: "text",
        comparison: term.excluded ? "not" : "is",
        value: term.value,
      });

    for (const group of terms.alternatives)
      conditions.push(
        alternatives(
          "text",
          group.map((term) => term.value),
        ),
      );
  } else if (!base.expression) raw = typed.query;

  const min = Math.max(base.minYear ?? 1900, typed.range?.[0] ?? 1900);
  const max = Math.min(base.maxYear ?? latest, typed.range?.[1] ?? latest);

  if (min !== 1900)
    conditions.push({ kind: "condition", field: "year", comparison: ">=", value: String(min) });

  if (max !== latest)
    conditions.push({ kind: "condition", field: "year", comparison: "<=", value: String(max) });

  for (const key of SearchUrl.facets) {
    const values = base.facets?.[key];

    if (values?.length) conditions.push(alternatives(facets[key], values));
  }

  const yards = base.yardTypes ?? ["self_service"];

  if (yards.length) conditions.push(alternatives("yardType", yards));
  const filter = serializeExpression({ kind: "group", operator: "AND", children: conditions });

  return raw && filter ? "(" + raw + ") AND " + filter : raw || filter;
}

/** Only enter basic mode when its controls describe the entire expression. */
export function basicCriteria(node: Expression, base: SearchUrl, latest: number): SearchUrl | null {
  const next: SearchUrl = { ...base, yardTypes: [] };
  delete next.query;
  delete next.expression;
  delete next.facets;
  delete next.minYear;
  delete next.maxYear;
  const words: string[] = [];
  const seen = new Set<string>();
  let min = 1900;
  let max = latest;

  function add(part: Expression): boolean {
    if (part.kind === "group" && part.operator === "AND") return part.children.every(add);
    const items = part.kind === "group" ? part.children : [part];
    const first = items[0];

    if (!first || first.kind !== "condition") return false;

    if (first.field === "text") {
      if (
        items.length !== 1 ||
        first.comparison !== "is" ||
        serializeExpression(first) !== first.value
      )
        return false;
      words.push(first.value);

      return true;
    }

    if (first.field === "year") {
      const year = Number(first.value);

      if (items.length !== 1 || year < 1900 || year > latest || first.comparison === "not")
        return false;

      if (first.comparison === "is" || first.comparison.startsWith(">"))
        min = Math.max(min, year + Number(first.comparison === ">"));

      if (first.comparison === "is" || first.comparison.startsWith("<"))
        max = Math.min(max, year - Number(first.comparison === "<"));

      return min <= max;
    }

    if (seen.has(first.field)) return false;
    seen.add(first.field);
    const values: string[] = [];

    for (const item of items) {
      if (item.kind !== "condition" || item.field !== first.field || item.comparison !== "is")
        return false;
      values.push(item.value);
    }

    if (first.field === "yardType") {
      next.yardTypes = values.filter(
        (value) => value === "self_service" || value === "full_service",
      );

      return next.yardTypes.length === values.length;
    }

    const key = SearchUrl.facets.find((key) => facets[key] === first.field);

    if (!key) return false;
    next.facets = { ...next.facets, [key]: values };

    return true;
  }

  if (!add(node)) return null;

  if (min !== 1900) next.minYear = min;

  if (max !== latest) next.maxYear = max;

  if (words.length) next.query = words.join(" ");

  return next;
}
