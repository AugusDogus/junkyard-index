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

### Buyer access

The current browser grant pins free searches to the first 24 visible
vehicles. Lite and Full may page through all visible results. The browser
parent key limits each paid response to 100 hits. Source exclusions apply to
both the count and the page, before ordering and pagination.

The parallel Worker's bearer-protected `/internal/buyer-search` accepts a
trusted grant and a separate search specification for rehearsal. The
interactive server must derive the tier from its authenticated session and
subscription and load current source visibility before calling buyer search.
Keep the internal bearer on the server. Verify the 400-query hourly browser
limit at the public boundary before sending buyer traffic there.

Capture anonymous restrictions from production, then check a recorded query
with 25 to 1,000 visible results and at least two visible sources. The judge
checks the count and ordered IDs on every requested page for Free, Lite and
Full. It also hides a source known to have matching inventory and repeats the
comparison. The capture stores only the grant restrictions.

```sh
cd edge/packages/oracles
bun run capture:buyer-grant "$grant_evidence"
bun --env-file="$parallel_env" src/judge-buyer-search.ts "$algolia_corpus" "$signature" "$grant_evidence" "$new_private_evidence_file"
```

Set `CANDIDATE_SEARCH_ORIGIN` to the parallel API origin for both replay tools.

### Corpus replay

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
the ordered IDs when Algolia recorded a complete response. For truncated
responses it also checks the first VIN when the log preserves that field at
the start of the first hit. The production projector uses the VIN as objectID.
A separate SQL scan
reads card fields and matches words without the candidate's text index or count
tables. Each discrepancy retains its timestamp, signature and counts. Compare
recording times with index publication times when reconciling differences.
Worker round trips include the judge's network path.

### What buyers should see

Every vehicle that qualifies for the query and its filters should be
discoverable. Exact make and model matches should appear before broader typo
matches. For the membership check, compare the complete set of VINs selected
by the indexed query with the independent card scan before pagination. Report
both missing and unexpected VIN counts. Compare observed Algolia IDs against
the inventory available when the request was served.

Keep raw count and order differences in the replay evidence. Explain a
different order within a tie using the query's relevance and arrival ranks at
the recorded time. A different historical total alone does not establish that
a buyer lost a listing. Missing eligible vehicles and demoted exact matches
need a fix. The replay exits nonzero for raw discrepancies so they reach
reconciliation. The cutover gate uses the remaining unexplained differences
after that review. The two-day observation window still applies.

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

The first replay left two recorded counts unexplained. The later raw-log capture
below resolves the precision of the Toyota count.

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

### Expanded November 30 corpus

The 14:25 UTC log capture added two batch requests with explicit JSON search
parameters. At 13:56 UTC Algolia returned 81 for Audi Q5 and 87 for Audi SQ5.
A scan of all 99,559 production vehicles in the recorded year range reproduced
both counts on the inventory published at 13:40:40 UTC. The earlier candidate
inventory returned 82 and 88.

On the private Worker replay of all 40 complete requests, the indexed VIN set
and independent card scan agreed for every query, with zero missing and zero
unexpected VINs. The broadest query covered 495,312 vehicles. A transaction
that substituted one VIN kept the count at 82 and produced one missing and
one unexpected VIN. Rolling it back restored both counts to zero.

The replay recorded 15 raw Algolia count differences and 16 first-hit
differences across 32 nonempty responses. The eight complete pages were empty
and matched. The other 960 log entries comprised 959 incomplete requests and
one other endpoint. Evidence for full ordered nonempty pages and the two-day
observation window remains outstanding.

All 32 nonempty responses in this capture preserved the first VIN. Before
phrase ranking, 20 first hits differed. Seven were Audi Q5 requests. Algolia
ranked an exact phrase in the source model ahead of a newer vehicle that
matched the words in separate attributes. The private Worker now ranks exact
adjacent words within a single attribute ahead of arrival date. Its first ID
agrees with all four page-zero Q5 records and all four SQ5 records across
four dates. Three Q5 requests specified pages 1, 2 and 3 with 24 hits per page.
Their recorded answers each began with the page-zero vehicle. The private
Worker honored the requested offsets. Production pins free keys to page zero
and 24 results. The log omits the individual key's restrictions, so access-tier
parity needs a tier-aware test of the interactive app.

Across the available SQ5 analytics, the Worker returned 84 of 84 still-listed
November 27 vehicles, 24 of 24 on November 28 and six of six on November 29.
Four of the original 88 November 27 VINs had left the candidate inventory.
Analytics retained 24 IDs for November 28 despite a logged total of 88.

The other 13 first-hit differences occurred on November 27. Seven candidate
VINs first appeared after the logged request and one recorded VIN was absent
from the candidate inventory. A point-in-time scan of 501,588 vehicles put
both VINs in the same historical arrival-rank group for four other requests.
The tied groups contained 3, 15, 20 and 2,096 vehicles. The remaining request
was for a deep Toyota page. Its recorded first VIN appeared at position 2,001
in Algolia and 1,746 in the candidate, and qualified for the same filters.
Its historical VIN-ordered position was 1,754. The reason for Algolia's
different position is unknown.

### Request-time VIN reconciliation

For a disputed count, obtain the eligible VINs from a read-only inventory
restore at the second the request was served. Use the pinned legacy projector
and the recorded filters to establish eligibility independently of the
candidate. Save the resulting unique VINs, the log timestamp and request
signature in a private JSON object with fields `vins`, `timestamp` and
`signature`. Preserve how the roster was derived alongside the private input.

```sh
bun --env-file="$database_env" edge/packages/oracles/src/judge-search-roster.ts "$algolia_corpus" "$request_time_roster" "$new_private_receipt"
```

The judge identifies the recorded request by timestamp and signature. It
compares the roster with the entire indexed result in a read-only Postgres
snapshot, checks current membership against the independent card scan, and
accounts for departures and later arrivals. Historical vehicles that still
exist outside the result and added vehicles first seen before the request
require reconciliation. The receipt is written before a discrepancy causes
the command to exit. The corpus replay records whether Algolia indicated an
exact or estimated count, including the legacy flag. If the response omits these flags, the judge also reads the request-level
precision flag from the raw Algolia log. Precision is unknown when both sources
omit it. Conflicting precision evidence fails the judge. Ordered IDs and the recorded count each receive a verdict.

A fresh Turso restore at November 27, 11:45:04 UTC contained 501,588 vehicles
across 142 raw make values. Both the pinned legacy make normalizer and the
candidate selected exactly one raw value for the Toyota query. Its 32,657
unique VINs included the first VIN retained in Algolia's response. The latest
search publication in the restore was sequence 1,708 at 11:45:02.588 UTC.

Of those 32,657 VINs, 31,759 remained eligible in the November 30 candidate
seed and 898 had left inventory. Another 453 vehicles arrived after the
recorded request. The indexed result and independent scan both contained
32,212 VINs, with zero missing and zero unexpected. The recorded Algolia
total of 36,250 exceeds the eligible request-time inventory by 3,593. The
truncated response contains one verifiable VIN and omits the count precision
flag. A subsequent capture of the request-level flag, documented below,
identified this as a non-exhaustive count.

A singleton control passed. Substituting another still-listed VIN in the
historical roster preserved its count and failed the judge with one missing
recorded ID. The temporary Turso restore was deleted and its lookup returned
HTTP 404. Fixed monthly cost for these checks was $0.

### Search properties and mutation testing

From `edge/`, run the normal checks and then the mutation suite.

```sh
bun install --frozen-lockfile
bun run check
bun run test:mutation
```

The search suite uses PGlite through the Effect SQL client. It runs the same
search and alert functions the private Worker calls against synthetic vehicle
cards in a fresh in-memory Postgres database. Effect Schema generates 100
combinations of facets, year bounds, arrival dates and service filters. A
separate in-memory scan supplies the expected VINs. Fast-check generates 200
text cases for exact and one-character-deletion matching. Fixed cases cover
VIN prefixes, phrase ranking, buyer pagination, hidden sources, alert windows
and preview limits. The private corpus and deployed Worker supply the
production comparison.

Stryker mutates every runtime TypeScript module under
`packages/search/src`, including paid alerts, and runs the Bun search tests
for each mutation. Its command runner executes the full suite and reports
exit status. The regular edge check runs TypeScript, lint, boundaries, Knip
and the build. The machine-readable report is written to
`.rewrite-evidence/search-mutation.json` at the worktree root. Timeouts count
as detected mutations in Stryker's score and are reported separately.

The baseline score was 30.29% across 482 mutations. The updated suite scored
79.75% across 484 mutations. Tests killed 383, three timed out and 98
survived. Stryker reported zero errors. Of the 98 surviving mutations, 51
were in alert matching, 26 in search, 17 in VIN patterns, two in alert
previews and two in buyer access.

The generated SQL checks exposed an alert matcher bug. Multiple make aliases
or alternatives at one VIN position were bound as a row inside a Postgres
text array. Both private Worker probes returned HTTP 503 before the fix and
HTTP 200 afterward. Adding an absent make preserved the count of 31,698 and
the preview order. A bracketed VIN matched the selected vehicle. All five
recorded alert criteria and 35 previews passed the alert-window comparison.

### Database plans and Cloudflare timing

Run the plan collector against the private parallel database. Supply a new
output filename outside Git because Postgres can include search terms and
filters in plan nodes.

```sh
bun --env-file="$database_env" edge/packages/oracles/src/explain-search.ts "$algolia_corpus" "$new_private_evidence_file"
```

The collector runs the search, captures its single SELECT with bindings,
then runs EXPLAIN (ANALYZE, BUFFERS) in a read-only transaction. It saves
the plan and timing for the complete statement. This measures warm database
execution after the initial search. The earlier measurements below profiled
the count and page as separate statements. Use Worker invocation telemetry
for elapsed search time at Cloudflare.

The November 30 replay called the private search route 40 times between
16:02:13 and 16:11:00 UTC. Cloudflare Workers Observability recorded all 40
invocations. Filter the cloudflare-workers dataset by the parallel API script
name and `$workers.event.path = /internal/search`, then aggregate
`$workers.wallTimeMs`. The median was 5,976 ms, p95 was 12,056 ms and maximum
was 13,547 ms. The replay client measured p95 of 12,090 ms.

The Algolia query logs recorded p95 processing time of 237 ms across 228
successful November 30 UTC search requests available in the capture. Across
the same 40 replayable requests from all captured dates it was 152 ms.
The candidate fails the speed gate on the observed workload. The 959 truncated
requests and the 1x, 10x and 50x production traffic gates remain open.

The private plan capture contains 80 plans, one count and one page for each
of the 40 requests. On the parallel database, count execution p95 was
4,943.83 ms and page execution p95 was 5,228.27 ms. Summing the two measured
execution times for each request gave p95 of 10,172.10 ms. Nineteen count
plans and 19 page plans scanned the vehicle table sequentially. The five
slowest pairs all included case-insensitive make and model predicates. The
slowest count read 98,774 shared blocks and its page read 98,132. These
figures identify the filtering work that needs attention before rerunning
the speed gate.

### Filter indexes and regional Worker placement

Migration 3 adds indexes for the exact case-insensitive make, model and yard
predicates used by search. Postgres refreshed planner statistics after building
the indexes. They occupy 43,548,672 bytes together on the parallel seed.
Replaying the 40 requests retained every prior count and ranking verdict.
The independent scan found zero missing or unexpected VINs for all 40.

Across the 80 new plans, vehicle sequential scans fell from 38 to zero. Count
execution p95 was 7.35 ms and page execution p95 was 16.71 ms. Paired execution
p95 fell from 10,172.10 ms to 20.68 ms. The unfiltered count scans the smaller
facet-count table. These are database execution times on the seeded snapshot.

The hosted API follows Executor's placement pattern. Set
`CLOUD_PLACEMENT_REGION` in the private deployment environment to the
PlanetScale region, currently `aws:us-east-1`. Local development omits
regional placement. The scoped Alchemy deploy updated the private API.
Cloudflare confirmed targeted placement, a 465.99 KB upload and 75 ms startup.

To measure the deployed route without running inventory scans between searches,
set `CANDIDATE_SEARCH_ORIGIN` to the private API and run the serial replay.

```sh
bun --env-file="$parallel_env" edge/packages/oracles/src/measure-search.ts "$algolia_corpus" "$new_private_timing_file"
```

Use the receipt's UTC millisecond bounds to query Worker invocation telemetry.
Confirm the event count equals the replay count. Allow for telemetry ingestion
delay. Compare response digests for the same corpus on a fixed inventory.

| November 30 run | Cloudflare calls | Worker median | Worker p95 | Client p95 |
| --- | ---: | ---: | ---: | ---: |
| Indexes, previous placement | 40 | 123 ms | 234 ms | 305 ms |
| First replay after regional deployment | 40 | 103 ms | 322 ms | 612 ms |
| Regional deployment, repeat | 40 | 83 ms | 200 ms | 483 ms |

All 40 complete response bodies were byte-identical across the three runs.
The refreshed production capture contained 240 successful November 30 search
requests with an Algolia processing p95 of 221 ms. The repeat met that target.
The first post-deployment replay exceeded it. The speed gate remains open.
No 1x, 10x or 50x traffic replay was started on this result. Incremental fixed
monthly cost for these changes was $0 on Cloudflare and $0 on PlanetScale.

### Single-statement search replay

The count and ordered cards now come from a single SELECT. Both subqueries
see PostgreSQL's statement snapshot. A count-only request and an offset past
the last page both return the eligible total and an empty hits array. The
private plan collector verified one statement per request for all 40 recorded
inputs. Database execution p95 was 29.55 ms with zero full vehicle scans.

Alchemy updated the private API. Cloudflare measured a 465.83 KB upload and
142 ms startup. The first replay and a repeat each returned 40 of 40
byte-identical responses against the prior regional deployment. The buyer
grant judge passed all 30 cases across Free, Lite and Full, including source
exclusions, page offsets and counts.

| November 30 replay | Invocations observed | Worker median | Worker p95 | Client p95 |
| --- | ---: | ---: | ---: | ---: |
| First after deployment | 40 | 68 ms | 243 ms | 524 ms |
| Repeat | 40 | 33 ms | 237 ms | 326 ms |

The latest Algolia log capture recorded 241 successful November 30 UTC
queries with processing p95 of 221 ms. Both Worker replay windows exceeded
that threshold. On the repeat, the three slowest invocations returned 917 to
1,000 cards, 855,781 to 1,071,095 bytes, with 48 to 117 ms of Worker CPU.
These observations cover the 40 replayable requests. None of the 959
truncated batch bodies contained a complete first query. Full production
batch capture, load escalation and cutover remain open.

The independent card scan found zero missing and zero unexpected VINs in all
40 queries. The corpus judge retained the same 15 historical count differences
and 16 first-hit differences and exited nonzero. All 40 individual verdicts
matched the previous deployment. Incremental fixed monthly cost was $0 for
Cloudflare and $0 for PlanetScale.

The full search package scored 79.96% across 479 mutations on this revision.
Tests killed 380, three timed out, 96 survived and Stryker reported zero errors.

### Search page validation and request-level count evidence

On a 1,000-card fixture drawn from 436 production projections, validating the
page as one JSON tree retained all attributes and their order. In a local V8
benchmark, decode plus serialization median fell from 4.76 to 2.07 ms and
p95 fell from 7.59 to 3.19 ms. The database boundary still rejects non-object
cards, invalid nested JSON and malformed count rows.

Alchemy updated the private API, with a 466.22 KB upload and 84 ms startup.
Cloudflare observed 40 calls in each window. The first replay had 221 ms wall
p95 and 91 ms CPU p95. The repeat had 155 ms wall p95 and 42 ms CPU p95.
Both wall times met the 221 ms baseline from 241 successful November 30
Algolia searches. All 40 response digests matched the prior deployment in
both runs, all 30 buyer grant comparisons passed, and the indexed and scanned
VIN sets agreed for every replayed input. This latency result covers those
40 recorded inputs.

Algolia's raw log sets `exhaustive_nb_hits` to false on the November 27
Toyota request. Matching the exact timestamp and signature establishes that
36,250 was an estimate. The request-time roster contained 32,657 eligible
VINs, including the retained response VIN. The roster judge records the
3,593 difference. It passed the partition and VIN checks. Repeating the
judge with an absent flag, an exact flag, or a substituted recorded VIN made
each control fail. The corpus replay still reports the raw differences.

Across 40 replayed requests, count precision was exact for eight, estimated
for one, unknown for 31 and conflicting for zero. Fifteen raw count
differences and 16 first-hit differences remain in the replay output. The
two-day zero-unexplained-difference gate requires further evidence.

The 959 truncated batches contained 3,358 individual queries. Algolia's
inner query metadata recorded 50 single-query batches, 130 two-query batches,
72 three-query batches, 703 four-query batches and four five-query batches.
The collector retains the batch size and omits user and query identifiers.
Their full query parameters still need production capture before the real
1x, 10x and 50x load gates can be certified. Incremental fixed monthly cost
was $0 for Cloudflare and $0 for PlanetScale.

All 60 edge tests passed. The seven runtime search modules scored 80.04% on
486 mutations, with 386 killed, three timed out, 97 surviving and zero errors.

### Older production log windows

On November 30 the log endpoint returned 1,000 entries at each offset of 0,
1,000 and 2,000, then zero at 3,000. All 3,000 timestamp and signature pairs
were distinct. Of these, 48 successful search requests had complete parameters,
2,572 search requests were truncated and 380 entries used other endpoints.
The older windows contributed eight of the 48 replayable requests.

The truncated requests contained 9,271 individual queries. All 352 response
fragments that reached the echoed `params` field ended inside its value. In
the newest window the inner-query metadata contained index names, visitor
identifiers and occasionally offsets. It supplied zero complete query
parameters or hit lists.
All 48 replayable requests were single searches or batches of one. Eight
included complete responses, all with empty hit lists.

The independent scan and indexed search agreed on every eligible VIN and
every count for all 48 inputs. Against the historical answers, 31 counts
differed and 22 of 40 retained first VINs differed. Of the eight additional
inputs, all eight counts and six first VINs differed. Across the 48 counts,
eight were exact, two estimated and 38 of unknown precision. The raw replay
exited 1. The older inputs still need request-time eligibility and ranking
evidence. Live batch coverage, two days of shadow comparisons and the
1x, 10x and 50x production-mix load measurements remain open.

### Measure what changed for buyers

Run `bun --env-file="$database_env" edge/packages/oracles/src/judge-search-leads.ts "$algolia_corpus" "$receipt"` on the parallel database. The read-only transaction compares each retained nonempty first VIN with current unrestricted search at the requested page and page size. The private receipt includes the corpus digest, inventory bootstrap revision and independent publication watermark. A later arrival counts only on page zero when the earlier VIN still qualifies, both dates have the same known status, the replacement has a strictly newer arrival date and its first sighting followed the entire recorded request second.

On November 30, 39 of 40 recorded first VINs still qualified and 18 appeared first again. Fifteen of the 22 changes met the later-arrival criteria. The other seven included one verified three-way request-time arrival tie. Six real Audi SQ5 requests selected the same 87-vehicle roster. All four exact SQ5s ranked first, followed by two S5s and 81 Q5 variants.

Three Audi Q5 requests asked for pages 1, 2 and 3 at 24 vehicles per page. Their recorded first VIN equaled today's page-zero first VIN in each case. The captured free grant reproduced all three outcomes. Lite and Full reproduced zero. The original request's grant remains unknown.

Three deeper requests specified 1,000 vehicles per page. Unrestricted search used offsets of 1,000, 2,000 and 3,000. Current paid browser grants yield offsets of 100, 200 and 300. None of the nine current grant comparisons reproduced these historical leads. The first VIN is now absent. Its departure was first observed 65 hours and 45 minutes before the search, within the 72-hour grace period. At offset 2,000 the retained VIN ranked 1,754 on the historical SQL roster and 1,722 on the current roster. That ranking difference remains unexplained. At offset 3,000 the retained VIN belonged to a 2,096-way historical arrival tie. Today's page leader differs from the one compared on that historical roster, so a tie between the current pair at request time remains unverified.

The eight complete responses were empty. The 40 nonempty logs each retained part of one hit. A first-VIN comparison supplies no full-page relevance or pagination verdict. The two-day shadow judge needs effective grant, query, ordered visible IDs and inventory timing from searches that buyers already made. Incremental fixed monthly cost for this read-only audit is $0.

### Read default guest counts from verified facets

The empty guest search counts self-service and mixed-service vehicles as visible hits. It reports full-service vehicles separately. Both totals exclude hidden sources. Filtered searches and additional URL parameters keep their vehicle predicates and card ordering.

Migration 26 verifies facet totals against indexed vehicles for each source and service, and stores those groups in the receipt. Guest requests sum the visible groups after applying their current source exclusions. Changes to either search table invalidate the receipt in the writer's transaction, including deletes through inventory foreign keys. Full search builds and accepted census publications verify the totals before closing. A missing or invalid receipt selects the exact vehicle count. The count and ordered cards come from one SQL statement. An unrelated facet discrepancy keeps the exact path available while a reconciled yard publishes.

Inspect the singleton with `SELECT valid FROM search.default_count_receipt`. If it is absent or false, verify the inventory and the search projections before refreshing it. `SELECT search.verify_default_count()` locks both search tables, compares the source and service groups, and stores the result. Run `bun run check:default-count` in the hosted cloud workspace to exercise invalidation, recovery and concurrent reads against disposable Postgres.

Incremental fixed monthly cost is $0 on Cloudflare and $0 on PlanetScale. Deployed buyer p95 and the 1x, 10x and 50x traffic replays require separate measurements.

The November 30 offline replay compared 490,128 indexed vehicles with independently classified production rows. The default page returned 326,804 visible hits, 162,957 additional full-service vehicles and all 24 archived VINs in order. The verifier reduced 240,038 facet rows to 96 source/service groups (6,524 JSON bytes). The plan read one receipt and stopped the newest-card index after 24 hits. It executed zero vehicle-count scans. Missing facets, an absent receipt, and a changed service count selected the exact scan and preserved the results.

With PostgreSQL limited to 12.5% CPU, 512 MiB memory and zero swap, three guest SQL repeats took 0.237, 0.232 and 0.212 ms. Summing the full facet table had taken 401 to 497 ms in the earlier bounded run. Refreshing the verified groups took 2.80 seconds in the final publication measurement. These timings use a local database and exclude Worker and network latency.
