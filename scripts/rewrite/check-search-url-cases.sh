#!/usr/bin/env bash
set -euo pipefail
repo=$(git rev-parse --show-toplevel)
revision=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).references.find(ref => ref.name === "junkyard-index").revision)' "$repo/references.lock.json")
test "$(git -C "$repo/.reference/junkyard-index" rev-parse HEAD)" = "$revision"
git -C "$repo/.reference/junkyard-index" diff --quiet HEAD -- src/lib
cd "$repo/edge/packages/oracles"
bun run - <<'JS'
import fc from "fast-check";
import assert from "node:assert/strict";
import { SearchUrl as production } from "../../../.reference/junkyard-index/src/lib/search-url.ts";
import { SearchUrl, RouterSearch } from "@junkyard-index/search/url";

const yards = ["Omaha, NE", "South", "North"];
const values = {
  q: ["000123", "true", "yardType:full_service OR (make:Saab AND year:>=2000)", "yardType:self_service AND", "ü + #"],
  syntax: ["expression", "invalid"],
  lat: ["-90", "90", "91", "1e2", "x"],
  lng: ["-180", "180", "181", "12.5"],
  radius: ["25", "100", "500", "33"],
  minYear: ["1900", "2000.5", "-2", "1998x"],
  maxYear: ["1900", "2024", "none"],
  sort: ["newest", "year_asc"],
  arrivalWindow: ["24h", "48h", "7d", "7d,48h", "8d"],
  yardTypes: ["self_service", "full_service", "all", "all,self_service"],
  yards: ["Omaha, NE,North", "Omaha, NE", "North,South"],
  makes: ["Honda", "Ford,Saab"],
  sources: ["A,B"],
  colors: ["red,blue"],
  states: ["NE,IA"],
  utm: ["x", "y"],
};
const lists = new Set(["arrivalWindow", "yardTypes", "yards", "makes", "sources", "colors", "states"]);
const pairs = Object.entries(values).map(([name, options]) =>
  fc.tuple(lists.has(name) ? fc.constantFrom(name, name+"[]") : fc.constant(name), fc.constantFrom("", ...options)));
fc.assert(fc.property(fc.array(fc.oneof(...pairs), {maxLength: 32}), entries => {
  const params = new URLSearchParams(entries);
  const expected = production.parse(params, yards);
  const routed = new URLSearchParams(RouterSearch.stringify(RouterSearch.parse(params.toString())));
  assert.deepStrictEqual(SearchUrl.parse(params, yards), expected);
  assert.deepStrictEqual(SearchUrl.parse(routed, yards), expected);
  assert.deepStrictEqual(routed.getAll("utm"), params.getAll("utm"));
  assert.equal(SearchUrl.format("/search", expected), production.format("/search", expected));
}), {seed: 20261130, numRuns: 10000});
console.log("10000 generated search URLs matched the pinned production codec");
JS
