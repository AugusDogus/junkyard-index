# Parallel Postgres search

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
This retains correlations for combined facets. The query judge must compare
facet buckets, hit counts and ordered IDs against recorded responses and an
independent row scan. Record query plans and end-to-end latency before selecting
further indexes or resizing the database.

## Replay the production corpus

Set `CANDIDATE_SEARCH_ORIGIN` to the HTTPS origin of the private parallel API
printed by Alchemy. Supply the candidate database and parallel deployment
environment files. The first supplies the database connection for the row scan.
The second supplies the Worker's private bearer credential.

```sh
umask 077
bun --env-file="$database_env" --env-file="$parallel_env" edge/packages/oracles/src/replay-search.ts "$algolia_corpus" "$new_private_evidence_file"
```

The judge decodes each complete request, issues it to the candidate Worker and
compares the returned hit count with the observed production count. It compares
the ordered IDs when Algolia recorded a complete response. A separate SQL scan
reads card fields and matches words without the candidate's text index or count
tables. Each discrepancy retains its timestamp, signature and counts. Compare
recording times with index publication times when reconciling differences.
Worker round trips include the judge's network path.
