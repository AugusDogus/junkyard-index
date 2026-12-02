# Replay Chase N Cars on the parallel stack

From `edge/packages/oracles`, run the following against the private November 15 provider qualification archive.

```sh
bun run judge:chasencars-crawl "$archive"
```

The input directory contains `chasencars-root-verification.json` and the `research/ks_ok_nm_tx/` directory with the recorded canonical vehicles, rejected rows, dated HTTP receipts and original body files. The judge reads six files in connector order. Original capture timestamps are preserved. Each receipt must identify a complete HTTP 200 response at the requested URL. The digest and length of every body must match the independent verification.

The November 15 archive had 1,903,014 response bytes, one yard, 680 rows, 661 vehicles with 25 canonical fields each, 19 required-field rejects, zero duplicate vehicles and zero protected rejected VINs. The archive judge compares all vehicles in order, all rejection records, yard identity and accounting.

The ordinary November 30 crawl reported six sends through 15:00 UTC. The production inventory export later that day held 697 Tulsa vehicles. Daily yard attribution, a shared request budget and three consecutive accepted runs on Cloudflare still require live evidence. The adapter reads caller-supplied documents and has no origin transport or schedule.

## Rehearse a paired Tulsa publication

From `edge/apps/hosted/cloud`, run the following against the private qualification archive. The runner starts an empty PostgreSQL server on a temporary Unix socket and removes it afterward.

```sh
TULSA_TEST_ARCHIVE="$archive" bun run check:tulsa-publication
```

Both crawlers request owner, yard, catalog, closing catalog, closing yard and closing owner. Each closing control has its own physical attempt identity. The candidate checks six distinct attempts, each ordinal and URL, length, SHA-256 and UTF-8 before taking inventory locks. It rereads the latest accepted count inside the same transaction as the paired seal, publication, VIN ownership changes, search projections and facet counts.

The November archive contains six original HTTP responses captured over 251.819 seconds. The shortest recorded gap was 1.604 seconds. The original opening request order was owner, catalog, yard. The rehearsal reads the original bodies in connector order and supplies synthetic paired run and attempt IDs. It checks rollback with a missing baseline and a population below the previous-count floor, then verifies concurrent publication, idempotent replay, a conflicting run and yard-scoped inventory and search totals. Tulsa's connector reports protected rejected VINs separately from accepted vehicles. Both sets count toward inventory presence.

For live operation, first reconcile a complete ordinary UTC dispatch day, late uploads, the six physical requests, Tulsa yard attribution and per-attempt start and completion times. The twice-read controls must fit the measured host and yard budgets, the ordinary reserve, at least a 1,600 ms completion gap and the three-minute crawl window. Verify the previous accepted production run, drain direct ordinary invocations, and bind the ordinary run and candidate Workflow to one admitted day. Require a successful evidence-backed seal and both independent publications. A missing baseline, unmatched demand, unavailable body, unresolved attempt or insufficient capacity stops the candidate.

Live accepted days are 0/3. The archive rehearsal creates no remote resources and costs $0/month. Added fixed charges are $0/month on both Cloudflare and PlanetScale. A live paired run reads six native responses. Worker polling, R2 access and database transactions depend on actual traffic.

## Rehearse shared admission

From `edge/apps/hosted/cloud`, run the following with the private archive and local PostgreSQL binaries.

```sh
TULSA_TEST_ARCHIVE="$archive" PG_BINDIR="$pg_bin" bun run check:tulsa-budget
```

The disposable database installs the reserved Tulsa migration 25 directly. The production migration manifest must include migrations 21 through 24 before registering 25. The migrator selects pending migrations by the highest recorded ID. The rehearsal uses a TestClock, the six original body sizes, digests and measured response durations, and a 1,600 ms completion-to-next-send interval. The original opening captures occurred in owner, inventory, yard order. The connector requests owner, yard, inventory, then closes in reverse order. The rehearsal preserves each document's measured duration in connector order.

Both peers register demands on `POST /v1/{stack}/tulsa/demand`. Send `{ demand: { day, ordinal, url }, runId }` as Vercel. Send the same demand with `startedAt` as Cloudflare. Use each stack's budget credential. The first demand waits. Matching demands return one slot UUID, the bound peer identities, the acquisition expiry, and any closed body digest and length.

Cloudflare claims an unclosed slot with `POST /v1/cloudflare/tulsa/claim` and `{ day, ordinal, workerStart, attempt }`, where the attempt uses the returned UUID, source `chasencars`, yard `tulsa` and the exact inventory destination. Both scope policies must reserve at least six units and preserve the native 1,600 ms minimum pacing. A grant spends one host and one physical-yard unit from the ordinary reserve. Start the monotonic timer before requesting the grant and dispatch once inside its measured lifetime. Save the immutable raw body before acknowledging success, then submit `{ demand, completion, receipt }` to `POST /v1/cloudflare/tulsa/finish`. An accepted receipt contains `bytes`, `sha256`, `sentAt` and `receivedAt` in epoch milliseconds. A failed attempt carries the observed completion with a null receipt. It consumes the charge, applies shared cooldown when appropriate and quarantines the day. A lost grant acknowledgement leaves the original charge outstanding. A repeated claim always defers after the debit.

The candidate publisher passes all six ordered receipt identities into `sealTulsaDay` inside its inventory transaction. A missing receipt, altered digest, wrong peer or failed publication preserves the previous inventory. The day mode is immutable. A later reserved Vercel-only UTC day uses `POST /v1/vercel/tulsa/fallback-admit` with `{ day, runId, attempt }` and the ordinary completion endpoint. Cross-day cooldown and unresolved attempts still constrain that day.

Activation requires measured ordinary per-yard dispatch evidence, verified timing and reports, a drained direct Vercel path, an independently reparsing Vercel receipt reader, Cloudflare dispatch and immutable body storage, and migration registration in numerical order. The checked-in paths install zero live day policies, start zero crawls and earn zero accepted live days. Added fixed monthly cost is $0 for Cloudflare and $0 for PlanetScale.

## Run the paired consumer

The ordinary Vercel connector posts its run UUID, UTC day, next control ordinal and exact URL to the authenticated `/v1/vercel/tulsa/document` route. The first accepted owner demand on a paired day starts the native `TulsaDaily` Workflow with instance ID `tulsa-YYYY-MM-DD`. Further polls use the same instance. HTTP 202 means the matching response is outstanding. HTTP 409 fences the control. A successful read returns complete HTML, byte length, SHA-256, control identity and physical attempt ID. Vercel checks these before advancing its durable cursor.

Only the candidate acquires the paired responses. Its parser requests each of the six controls in sequence. The shared authority charges the ordinary reserve on the Tulsa yard and physical host once per slot. It checks native GET identity, the empty request-body digest, cooldown and spacing. The owner checks its grant immediately before fetch, obtains complete bounded bytes within the combined deadline and closes the slot after immutable storage. Both consumers independently read and validate the same bytes. Publication seals the six slots inside the inventory transaction.

Before activation, reconcile the closed ordinary UTC day and late deliveries with #621 receiver evidence. Import the prior accepted Tulsa census and install the measured host and yard policies, the Tulsa inventory route, the exact three native GET URL digests and the empty request-body digest. Confirm migration 25, grouped admission 34 and native archive 35 in the complete ordered deployment registry. The source branch carries a partial registry for its disposable tests. Use the release owner's integrated registry for production.

Deploy and verify the native CrawlBudget Worker and its TulsaDaily Workflow, database and R2 bindings through the serialized release. Verify the Vercel consumer with the ordinary recorder and Blob step receipts preserved. Drain older direct producers, bind the UTC day to paired mode before its first send and set `TULSA_CRAWL_MODE=paired` on the producing deployment. A later reserved Vercel-only day uses `fallback`. A failed pair retains the prior census. Its open or quarantined charge must be reconciled before any later dispatch. This adds one unscheduled Workflow class and uses the existing private bucket and database. The added fixed monthly charge is $0. Request, storage and database usage depends on actual runs.
