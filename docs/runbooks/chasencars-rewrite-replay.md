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
