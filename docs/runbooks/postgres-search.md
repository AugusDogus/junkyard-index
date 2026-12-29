# Postgres search

Executor supplies the Effect SQL and Hyperdrive layers. Junkyard Index owns
vehicle projection, ranking and facets. The ingestion transaction will update
each changed VIN and its counts together. The initial build reads the verified
candidate inventory and publishes all projections and counts in one transaction.

Store the returned vehicle fields in a JSONB card. Keep unretrievable filter
attributes in typed columns. Index newest-first scans globally and by yard,
service, make, year and color. Preserve the full array of distinct normalized
make aliases per vehicle so a multi-make filter counts a matching vehicle once.
Store exact advanced-search and VIN-position tokens separately from free text.
VIN prefix search uses an exact prefix of 8 through 16 characters and the full
VIN. Text search uses the legacy searchable attributes and excludes the VIN
from ordinary word expansion.

Group counts by yard, service, canonical make, exact alias set, year and color.
This retains correlations for combined facets.

## Search properties and mutation testing

From `edge/`, run the normal checks and then the mutation suite.

```sh
bun install --frozen-lockfile
bun run check
bun run test:mutation
```

The search suite uses PGlite through the Effect SQL client. It runs the same
search and alert functions the search Worker calls against synthetic vehicle
cards in a fresh in-memory Postgres database. Effect Schema generates 100
combinations of facets, year bounds, arrival dates and service filters. A
separate in-memory scan supplies the expected VINs. Fast-check generates 200
text cases for exact and one-character-deletion matching. Fixed cases cover
VIN prefixes, phrase ranking, buyer pagination, hidden sources, alert windows
and preview limits.

Stryker mutates every runtime TypeScript module under
`packages/search/src`, including paid alerts, and runs the Bun search tests
for each mutation. Its command runner executes the full suite and reports
exit status. The regular edge check runs TypeScript, lint, boundaries, Knip
and the build. The machine-readable report is written to
`.rewrite-evidence/search-mutation.json` at the worktree root. Timeouts count
as detected mutations in Stryker's score and are reported separately.

## Filter indexes and Worker placement

Migration 3 adds indexes for the exact case-insensitive make, model and yard
predicates used by search. Postgres refreshed planner statistics after building
the indexes. They occupy 43,548,672 bytes together on the parallel seed.

Set `CLOUD_PLACEMENT_REGION` to the PlanetScale region, currently
`aws:us-east-1`, so the API runs near the database. Local development omits it.

## One statement per search

The count and the ordered cards come from a single SELECT, so both see the same
snapshot. A count-only request and an offset past the last page return the
eligible total and an empty hits array.

## Read default guest counts from verified facets

The empty guest search counts self-service and mixed-service vehicles as visible hits. It reports full-service vehicles separately. Both totals exclude hidden sources. Filtered searches and additional URL parameters keep their vehicle predicates and card ordering.

Migration 26 verifies facet totals against indexed vehicles for each source and service, and stores those groups in the receipt. Guest requests sum the visible groups after applying their current source exclusions. Changes to either search table invalidate the receipt in the writer's transaction, including deletes through inventory foreign keys. Full search builds and accepted census publications verify the totals before closing. A missing or invalid receipt selects the exact vehicle count. The count and ordered cards come from one SQL statement. An unrelated facet discrepancy keeps the exact path available while a reconciled yard publishes.

Inspect the singleton with `SELECT valid FROM search.default_count_receipt`. If it is absent or false, verify the inventory and the search projections before refreshing it. `SELECT search.verify_default_count()` locks both search tables, compares the source and service groups, and stores the result. Run `bun run check:default-count` in the hosted cloud workspace to exercise invalidation, recovery and concurrent reads against disposable Postgres.
