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

## Read default guest counts from verified totals

The empty guest search counts self-service and mixed-service vehicles as visible hits. It reports full-service vehicles separately. Both totals exclude hidden sources. Filtered searches and additional URL parameters keep their vehicle predicates and card ordering.

`search.yard_point` holds the number of indexed vehicles per yard and service, and triggers on `search.vehicle` keep it exact. `search.verify_default_count()` sums it by source and service and stores those groups in the receipt. Guest requests sum the visible groups after applying their current source exclusions. Changes to `search.vehicle` invalidate the receipt in the writer's transaction, including deletes through inventory foreign keys. Full search builds and accepted census publications store the totals before closing. A missing or invalid receipt selects the exact vehicle count. The count and ordered cards come from one SQL statement. A crawl save also refuses to commit unless every yard it touched has as many cars in `search.yard_point` as in the inventory. Once a day, after the crawl, the snapshot Worker compares every yard the same way and reports the ones that differ to Sentry.

Inspect the singleton with `SELECT valid FROM search.default_count_receipt`. If it is absent or false, verify the inventory and the search projections before refreshing it. `SELECT search.verify_default_count()` blocks writes to `search.vehicle`, stores the totals, and returns false only when the inventory has cars and search has none. Run `bun run check:default-count` in the hosted cloud workspace to exercise invalidation, recovery and concurrent reads against disposable Postgres.

### Roll back past the facet counts

Nothing reads or writes `search.facet_count` and `inventory.live_model_count` since #1379. They keep their last contents until they are dropped. Undo 76 is `stop-live-model-count.undo.sql` and undo 77 is `verify-from-yard-points.undo.sql`, both in `edge/apps/hosted/cloud/src/migrations`. These orders were tested:

- Back to #1376, #1377 or #1378: roll back the code, no undo.
- Back to #1374: roll back the code, then run undo 77 straight away.
- Back to before #1374: run undo 76, roll back the code, then run undo 77.

Undo 77 while #1379 is live makes every crawl save refuse. On production's size of database, undo 76 takes about 5 seconds and undo 77 about 31. They block crawl saves meanwhile, not searches.
