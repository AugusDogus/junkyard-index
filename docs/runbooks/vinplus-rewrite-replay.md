# VinPlus native replay

The private `VinplusDaily` Workflow reads the terminal VinPlus cursor from the
winning ordinary Turso source run. The cursor retains the original HTML and
JSON for all seven physical yards, including the actual closing responses.
The native traversal rederives every control, verifies yard scope and closure,
then compares the output to the accepted ordinary run's counts. It stages the
full roster in the shared Postgres census publisher and commits all seven yards
and search changes in one transaction.

The operator selects an accepted `ingestion_source_run` on a published
`ingestion_run`. Use its `run_id`, `started_at`, `pages_processed`,
`unique_vehicles`, `vehicles_processed`, `rejected_vehicles` and
`duplicate_vehicles` as the ordinary acceptance receipt. Keep the unmodified
bytes of `next_cursor` private. Read the parent run’s
`commit_started_at` and `inventory_published_at` as its ordinary clock. The archive address is
`archive/vinplus/cursor/<sha256>` in the parallel crawl receipts bucket. The
Workflow takes the UTC day, ordinary receipt, archive digest and a separate
candidate UUID. Its instance ID is `vinplus-<day>-<candidate UUID>`. Seed the
previous accepted source and per-yard counts before the first publication.

The publisher has its own Alchemy stack in `alchemy.vinplus.ts`. Its default
HTTP handler returns 404. It uses the existing crawl bucket and Hyperdrive
bindings. From `edge/apps/hosted/cloud`, run
`bun scripts/build-vinplus-publisher.ts <new-output-directory>` in an isolated
builder. The build prints checksums for the Worker and its source map. Set
`JUNKYARD_VINPLUS_PUBLISHER_ARTIFACT_DIR` to that release's `VinplusPublisher`
directory when running the Alchemy provider. Historical replay has no origin sends and does not count as a live
daily gate. The shared Cloud Run host is also used by Joliet, Littleton,
Pickers, Pipes and Uwrench, so independent live scheduling requires a common
physical dispatch ledger across all six sources and both stacks.

The November 30 early inventory export contained 8,011 VinPlus rows, including
376 marked missing. The four accepted ordinary run cursors below replayed with
zero canonical vehicle or rejected-presence mismatches against the pinned
legacy parser. December 1 had three rejected ordinary attempts.

| UTC day | Original responses | Donors | Rejected | Accepted |
| --- | ---: | ---: | ---: | ---: |
| 2026-11-28 | 1,194 | 7,751 | 115 | 7,636 |
| 2026-11-29 | 1,228 | 7,749 | 114 | 7,635 |
| 2026-11-30 | 1,194 | 7,807 | 114 | 7,693 |
| 2026-12-02 | 1,151 | 7,749 | 114 | 7,635 |

A disposable Postgres used the November 27 accepted source baseline to replay
and publish all four later accepted runs in order at their recorded ordinary
commit claims. It wrote 28 dated yard receipts and preserved each run's
inventory count, search count and facet total. Every replayed accepted VIN,
stock, year and yard appeared in the candidate's active inventory. All 7,635
December 2 memberships also matched a separate read-only Turso query.
Repeating publication returned the same committed receipt for each day.

There is no recurring cost change without deployment. A month of daily cursors
at the measured 10.8 MB each would use about 0.34 GB of private R2 storage.
