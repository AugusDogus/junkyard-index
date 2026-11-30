import { Effect, Schema } from "effect";
import { parseExpression, type Expression, type Condition } from "./search-expression.ts";
import { legacyTerms } from "./legacy-query-terms.ts";

export class InvalidDashboardSearch extends Schema.TaggedError<InvalidDashboardSearch>()(
  "InvalidDashboardSearch",
  {
    message: Schema.String,
  },
) {}

type Term = { value: string; excluded: boolean; quoted: boolean };

type Clause = readonly Term[];

const fail = (message: string) => new InvalidDashboardSearch({ message });

function conjunctions(node: Expression): readonly (readonly Condition[])[] | undefined {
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

function expressionTerms(input: string, paid: boolean) {
  const parsed = parseExpression(input);

  if (!parsed.success) return Effect.fail(fail(parsed.error));
  const clauses = conjunctions(parsed.value);

  if (!clauses) return Effect.fail(fail("Use fewer OR groups in the expression."));

  if (!paid && clauses.some((clause) => clause.some((condition) => condition.field !== "text")))
    return Effect.fail(
      fail(
        "Field conditions require advanced filters. Remove the field conditions to search for free.",
      ),
    );
  const fields: (readonly Condition[])[] = [];
  const required: Term[] = [];
  const alternatives: Clause[] = [];

  for (const clause of clauses) {
    if (clause.some((c) => c.field !== "text")) {
      if (clause.some((c) => c.field === "year") && clause.some((c) => c.field !== "year"))
        return Effect.fail(fail("Year conditions cannot be combined with other fields using OR."));
      fields.push(clause);
      continue;
    }

    const terms = clause.map((c) => ({
      value: c.value,
      excluded: c.comparison === "not",
      quoted: !/^\w+$/u.test(c.value),
    }));

    if (terms.length === 1) required.push(...terms);
    else if (terms.length) alternatives.push(terms);
  }

  return Effect.succeed({ required, alternatives, fields });
}

export function guestText(input: string, expression: boolean, paid = false) {
  return Effect.gen(function* () {
    const legacy = expression ? undefined : legacyTerms(input);

    if (legacy && !legacy.success) return yield* fail(legacy.error);
    const parsed = legacy ? { ...legacy, fields: [] } : yield* expressionTerms(input, paid);

    if (expression) {
      const query = parsed.required
        .map((term) => {
          const value = term.quoted ? JSON.stringify(term.value) : term.value;

          return (term.excluded ? "-" : "") + value;
        })
        .join(" ");

      if (new TextEncoder().encode(query).length > 512)
        return yield* fail("Keep the keyword portion of this expression under 512 bytes.");
    }

    const exact = parsed.required.filter(
      (term) => term.quoted || term.excluded || /[^\p{ASCII}]/u.test(term.value),
    );

    const words = parsed.required
      .filter((term) => !exact.includes(term))
      .flatMap((term) => term.value.toLowerCase().match(/[a-z0-9]+/gu) ?? []);

    if (
      input &&
      !words.length &&
      !exact.length &&
      !parsed.alternatives.length &&
      !parsed.fields.length
    )
      return yield* fail("Enter at least one search term.");

    return { words, exact, alternatives: parsed.alternatives, fields: parsed.fields };
  });
}
