import type { Expression, Condition } from "./search-expression.ts";

export function conjunctions(node: Expression): readonly (readonly Condition[])[] | undefined {
  if (node.kind === "condition") return [[node]];
  let clauses: readonly (readonly Condition[])[] = node.operator === "AND" ? [] : [[]];

  for (const child of node.children) {
    const next = conjunctions(child);

    if (!next || (node.operator === "OR" && clauses.length * next.length > 128)) return undefined;
    clauses =
      node.operator === "AND"
        ? [...clauses, ...next]
        : clauses.flatMap((a) => next.map((b) => [...a, ...b]));

    if (clauses.reduce((n, clause) => n + clause.length, 0) > 128) return undefined;
  }

  return clauses;
}
