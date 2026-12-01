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
