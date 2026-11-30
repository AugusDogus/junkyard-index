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

## November 30 replay evidence

The private Worker and the independent SQL scan agreed on all 38 counts. The
Worker differed from 13 recorded Algolia counts. All eight complete recorded
pages were empty and matched. Nonempty page order remains unverified.

Two Turso point-in-time restores explain 11 of those 13 differences. The
November 27 midday restore contained 501,588 vehicles. The publication records
placed 28 requests between the 11:45:02 and 12:55:42 UTC search updates.
An independent scan reproduced 27 of their recorded counts, including ten that
differed on the later candidate inventory. The evening restore reproduced the
unfiltered total of 501,550 at 22:19:37 UTC. The candidate held 495,312.

Two recorded counts remain unexplained.

- At 11:45:04 UTC on November 27, Algolia returned 36,250 for the Toyota query
  with the Toyota make filter. The historical scan found 32,657 and the later
  candidate found 32,212. The retained response omitted the exhaustive-count
  flag.
- For the same Audi SQ5 query and filters, Algolia returned 88 on November 27
  and 28 and six on November 29. Analytics identified the six as four SQ5s and
  two S5s. The Worker now matches missing characters in text terms, ranks these
  six first and includes 82 lower-ranked Q5s. Four seconds before the six-hit
  response, Algolia returned 82 hits for Audi Q5 with the same masked key and
  filters. The retained SQ5 response omitted the exhaustive-typo flag.

The two-day zero-unexplained-difference gate remains open. The private Worker
deployment and the two temporary restores added $0 in fixed monthly spend.
