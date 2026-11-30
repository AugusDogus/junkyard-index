#!/usr/bin/env bash
set -euo pipefail
root=$(git rev-parse --show-toplevel)
capture=$(realpath -- "${1:?Pass the private production search URL golden capture}")
reference=${JUNKYARD_REFERENCE:-"$root/.reference/junkyard-index"}
modules=${SAVED_SEARCH_REFERENCE_DEPS:-"$root/node_modules"}
test -d "$modules/zod"
revision=$(bun -e 'console.log((await Bun.file(process.argv[1]).json()).references.find(x => x.name === "junkyard-index").revision)' "$root/references.lock.json")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
git -C "$reference" archive "$revision" src/lib src/components/search/search-routing.ts tsconfig.json package.json | tar -x -C "$scratch"
ln -s "$modules" "$scratch/node_modules"
cd "$scratch"
bun run - "$capture" "$root/edge/packages/search/src" "$revision" <<'JS'
import assert from "node:assert/strict";
import { buildSearchUrl } from "./src/lib/search-utils.ts";
import { SearchArea } from "./src/lib/search-area.ts";
import { SearchUrl as ProductionUrl } from "./src/lib/search-url.ts";
import { savedSearchDraft, serializeSavedSearchDraft } from "./src/lib/saved-search-draft.ts";

const [capture, edge, revision] = process.argv.slice(2);
const { Schema } = await import(Bun.resolveSync("effect", edge));
const { SearchUrl } = await import(edge + "/search-url.ts");
const { SavedSearchCommand, savedSearchCriteria, savedSearchUrl } = await import(edge + "/saved-search.ts");
const gold = await Bun.file(capture).json();
assert.equal(gold.revision, revision);
assert.ok(gold.pages > 0 && gold.records.length > 0);
let links = 0, accepted = 0, rejected = 0, unresolvedRadius = 0;

for (const [index, item] of gold.records.entries()) {
  const input = ProductionUrl.parse(new URL(item.href, "https://junkyardindex.com").searchParams, gold.knownYards);
  const near = SearchArea.schema.safeParse({ ...input.area, radiusMiles: input.radius });
  if (input.radius && !near.success) unresolvedRadius++;
  // SearchPageContent's currentSaveSearchFilters, for a visitor without a device or saved ZIP.
  const filters = {
    arrivalWindow: input.arrivalWindow, near: near.success ? near.data : undefined,
    expression: input.expression ? input.query : undefined, makes: input.facets?.makes,
    colors: input.facets?.colors, states: input.facets?.states, salvageYards: input.facets?.yards,
    sources: input.facets?.sources, yardTypes: input.yardTypes ?? ["self_service"],
    minYear: input.minYear, maxYear: input.maxYear, sortBy: input.sort,
  };
  const original = serializeSavedSearchDraft(savedSearchDraft({
    id: "fixture", name: "Fixture", query: input.query ?? "", filters,
    emailAlertsEnabled: false, discordAlertsEnabled: false,
  }));
  const saved = savedSearchCriteria(item.parsed);
  assert.equal(Schema.is(SavedSearchCommand)({ action: "create", name: "Fixture", ...saved }), original.success, "Save admission differs for link " + index);
  if (original.success) {
    assert.equal(SearchUrl.format("/search", savedSearchUrl(saved.query, saved.filters)), buildSearchUrl(original.data.query, original.data.filters), "Reopened URL differs for link " + index);
    accepted++;
  } else rejected++;
  links += item.occurrences;
}
console.log(JSON.stringify({ revision, pages: gold.pages, distinct: gold.records.length, links, accepted, rejected, unresolvedRadius, unexplained: 0 }));
JS
