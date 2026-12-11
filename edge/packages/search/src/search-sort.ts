import { Schema } from "effect";

const Sort = Schema.Literals([
  "newest",
  "oldest",
  "year-desc",
  "year-asc",
  "relevance",
  "distance",
]);

const aliases = new Map([
  ["vehicles", "relevance"],
  ["vehicles_oldest", "oldest"],
  ["vehicles_newest", "newest"],
  ["vehicles_year_desc", "year-desc"],
  ["vehicles_year_asc", "year-asc"],
  ["vehicles_distance", "distance"],
]);

export function searchSort(raw: string) {
  const value = aliases.get(raw) ?? raw;

  return Schema.is(Sort)(value) ? value : undefined;
}
