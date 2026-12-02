# Qualify ordinary URG IIS sends

Start with Stroud. Its December 1 incremental run accepted 3,294 vehicles in 172 physical sends, on a dedicated host, with an 8-second gap and no session cookie. The same connector serves the eight other generic yards. The 17 bespoke sources have separate entry points and qualification.

| Physical yard | December 1 observed sends | Enrollment condition |
| --- | ---: | --- |
| stroud | 172 | First independent yard |
| linders | 215 | Winning native graph |
| chuckran | 162 | Winning native graph |
| ace-st-paul | 141 | Literal ampersand model routes |
| chucks | 157 | Literal ampersand model routes |
| lambert | 200 | Keep the shared Pratt host lane and its cooldown |
| norbs | 291 | Eleven deferred models on December 1. Require a clean accepted day |
| eagle-martinsburg | 3 | Blocked. Preserve the existing native publication hold |
| higgins | 123 | Preserve the existing native capped-model hold |

The retained December 1 census matches the accepted source cursor fingerprint `b515d3ab`. Its 1,464 provider sends have explicit yard labels and match the source's request total. Another 33 dispatches went to private Blob storage. The historic reports lack the winning workflow chunk identity. Use these counts as conservative ceilings. They earn zero source-origin days.

## Enroll one ordinary run

1. Queue release and scheduling with the combined production owner. Drain older pinned workflows for the source and exclude manual launches across the UTC observation window. Confirm the ordinary Vercel traffic collector covers every sender and that all mappings for each physical yard share one budget scope. The deployment alone starts no crawler.
2. In the Vercel producer checkout, run `bun scripts/rewrite/urgiis-policy.ts <accepted-state.json.gz> <accepted-cursor.json> stroud` on the operator host. Retain the output privately. The compiler validates the original census against its terminal cursor, then enumerates exact GET target hashes including prior model revalidation routes. Use the existing crawl_budget.scope, inventory_route, native_host and native_route tables. Install only the approved source, host, empty request-body hash, sorted yard set and exact target hashes. Cap both scopes at or below the observed ceiling and use the stricter existing pacing and cooldown. Allocate only the scheduled owner's necessary reserve. Never reset spent counters or an outstanding permit. Lambert also requires the existing coordinated `urg:66.42.115.19` upstream and normal Vercel lane shared with Pratt. Leave it out until both paths are accounted for.
3. Configure the production Vercel caller for the selected UTC date and physical yard, for example `{"day":"YYYY-MM-DD","senders":{"stroud":"cloudflare"}}` in `URGIIS_ORDINARY_SENDERS`. Set the existing Vercel CrawlBudget credential and independent crawl report collector. Choose `vercel` for a Vercel-only control day. Wait for the ordinary scheduler to create its single-source URG run at or after the 07:00 UTC scheduling boundary. Before that run reaches the yard, use a create-only R2 write of the exact UTF-8 bytes of `JSON.stringify({day,runId,yard,stack})`, in that property order, to `ownership/urgiis/v1/<UTC day>/<physical yard>` in CrawlReceipts. Read back identical bytes. An existing different owner holds the yard for that UTC day. Release the schedule only once.
4. The normal Vercel cursor chooses incremental reads, ordinary age/coverage fallback, or a cold census. Each selected physical send retains the ordinary host lease, session, redirect and timeout policy. An unknown native route, exhausted scope, missing owner or ambiguous receipt holds the yard. A workflow redelivery can read a finished response at its original slot. A random cache-busting target without exact independent policy remains held. Leave the previous published inventory in place. Use the next ordinary schedule for recovery. Never launch a second sender to complete a day.

## Close an elapsed UTC day

Retain the accepted source and run rows and the original winning checkpoint before the next successful publication replaces the state. On the operator host, run `bun scripts/rewrite/urgiis-published-digest.ts <run UUID>` from the Vercel producer checkout. Save its digest in private evidence. If delivery of the published root failed, the same command with `--retain` retries its create-only write using the actual winning state. This reconstructs the manifest from Turso and the immutable Blob selected by its terminal cursor.

Read back the owner's object, the published root at `archive/urgiis/v1/<run UUID>/published`, each selected chunk and the native bodies at their original bucket keys into a private directory. Use scoped read-only access. Capture stable all-source Vercel traffic with two matching object listings and the raw SHA-256 manifest described in the crawler request budget runbook. Cover midnight through at least 800 seconds past the following UTC midnight. Reconcile delivery failures, missing reports, manual runs and competing deployments before closing.

With read-only PostgreSQL access in `URGIIS_VERIFY_DATABASE_URL`, run from `edge/apps/hosted/cloud`:

```sh
bun run verify:urgiis-origin "$archive_dir" "$run_id" "$yard" "$traffic_file" "$published_digest"
```

The verifier reads each hash-selected chunk and checks the exact finished PG attempt, native body digest, physical slot, yard, sender, completion gap and UTC interval. It reconciles all winning report IDs and rejects extra shared host or yard debits. It validates opening and closing owner and directories, actual arrivals and model pages, and the fresh record digest of the accepted census. Incremental carry produces no HTTP receipt. Any ambiguous, missing or inconsistent evidence leaves the day open. Keep the JSON verdict with the original evidence. Only a verdict with `origin=cloudflare` counts toward the three consecutive Worker-origin days for that yard. PG inventory publication, full parity and cutover have separate gates.

The isolated loopback judges run with `bun run check:crawl-budget` here and `bun test src/server/ingestion/urgiis-ordinary.test.ts` in the Vercel checkout. The synthetic elapsed-day fixture exercises rejection cases without claiming a live observation. This slice uses existing Worker, R2, PG and Vercel infrastructure. Metered requests, storage and database usage accrue when production enrollment starts.
