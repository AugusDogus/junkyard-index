import { Schema } from "effect";
import { SearchUrlOrder } from "./search-url-order.ts";

// TanStack's default codec parses JSON and serializes arrays as JSON. Both would
// change existing shared links, including literal VIN fragments and q=00123.
type Parameters = Readonly<Record<string, string | readonly string[]>>;

function parse(search: string): Parameters {
  const grouped = new Map<string, [string, ...string[]]>();

  for (const [key, value] of new URLSearchParams(search)) {
    const existing = grouped.get(key);

    if (existing) existing.push(value);
    else grouped.set(key, [value]);
  }

  return Object.fromEntries(
    [...grouped].map(([key, values]) => [key, values.length === 1 ? values[0] : values]),
  );
}

function stringify(values: Parameters): string {
  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(values)) {
    if (Schema.is(Schema.String)(value)) params.append(key, value);
    else for (const item of value) params.append(key, item);
  }

  const query = SearchUrlOrder.apply(params).toString();

  return query ? "?" + query : "";
}

export const RouterSearch = { parse, stringify } as const;
