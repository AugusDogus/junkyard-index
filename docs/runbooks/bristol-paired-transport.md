# Operate Bristol paired transport

The Vercel connector and Cloudflare Workflow discover their own URLs and independently publish to Turso and Postgres. When both request the same ordinal and URL, Cloudflare fetches the native HTML once. Its physical attempt spends one unit at both the host and yard from the ordinary reserve.

## Open a UTC day

1. Close a complete ordinary dispatch day. Reconcile late reports, Bristol yard identity, physical attempt timing, accepted source-run IDs and all native HTTP requests. Install measured limits for `host:alshnedauto.com` and `yard:bristol`, the ordinary reserve and completion-to-next-send pacing of at least 2,500 ms. See [crawler request budgets](crawler-request-budgets.md).
2. Seed the parallel database from the verified prior accepted Bristol production run using `seed:bristol-accepted`. Verify the source, yard, publication time, accepted count and receipt digest. Both crawlers retain their own history.
3. Install migration 20 and deploy the paired authority, Workflow and matching ordinary connector. Drain pinned direct Vercel invocations and outstanding physical grants before choosing a future UTC day. A day whose ordinary transport has already run stays independent.
4. Insert exactly one row in `crawl_budget.bristol_day(day,mode)` with the intended date and `paired`. Bind the ordinary connector to that date and its durable source-run UUID. Start Workflow instance `bristol-YYYY-MM-DD` on that UTC date. The first demands bind the run IDs. The acquisition deadline is the earliest of UTC midnight and two hours after either start recorded by the authority.

## Read a document

Send `POST /v1/vercel/bristol/document` with the existing ordinary budget bearer key and JSON fields `day`, `runId`, `ordinal` and `url`. Use the literal native URL and persisted cursor. Ordinal 0 is the contact page. Repeated collection URLs at closing have fresh ordinals.

| Status | Ordinary action |
| --- | --- |
| 200 | Verify the raw bytes against content-length and x-bristol-sha256. Check x-bristol-day, x-bristol-run, x-bristol-ordinal, x-bristol-url and x-bristol-attempt. Parse and advance the persisted cursor. |
| 202 | Keep the cursor and retry the same demand within its window. |
| 409 | Stop the run. Inspect the mode, time window, attempt and immutable receipt. Retain prior inventory. |
| 400, 401, 404, 405 | Correct the request, route or credential before resuming. |
| 503 | Keep the same cursor and identity while restoring access to the authority, database or R2. |

## Quarantine and fallback

Inspect the day, ordered slots, their joined budget attempts and R2 receipts under `paired/bristol/<day>/<ordinal>/<attempt>`. A mismatched URL, rejected physical response or corrupt closed receipt fences the open day. A lost response keeps its charge. Reconcile a saved R2 receipt against the same attempt. An outstanding charge prevents switching transport.

If both publishers have stopped and every earlier physical attempt has reconciled, record the reason in `bristol_day.quarantine` and change the paired day to `vercel-only`. A sealed day cannot switch. Configure a fresh ordinary source-run UUID and use `POST /v1/vercel/bristol/fallback-admit` with `{day,runId,attempt:{id,source,destination}}`. The first allowed run owns fallback. Each grant is single-use and expires. Report each outcome to `POST /v1/vercel/finish`. The total, cooldown and remaining daily capacity still apply. If a full traversal cannot fit, retain the last accepted inventory and report the missed run.

## Judge a live day

Reconcile the ordinary publication, candidate publication, sealed transcript, host and yard attempt logs, timestamps, raw receipts and counts. A demand or delivered response proves only document transport. Check the independent ordinary publication in Turso and compare the two inventories. Count a provider day only when both accepted runs and their physical evidence agree. Require three consecutive live days, no excess requests, and at most 1% per-yard inventory difference or a documented explanation. A fallback or archive replay earns zero live days.

## Rehearse offline

From `edge/apps/hosted/cloud`, run `bun run check:crawl-budget` for the synthetic cases. Set `BRISTOL_TEST_ARCHIVE` to the private archive directory to verify every recorded body and digest. The harness starts and removes disposable Postgres and sends requests to fixtures. For publication transactions run `bun run check:bristol-days` and `bun run check:bristol-publication`.

New fixed cost is $0/month for Cloudflare and $0/month for PlanetScale. At 48 documents per day, the additional ordinary reader consumes 1,440 body reads per 30 days. The archive totals 17,388,082 bytes per traversal. Measure Worker CPU, polling, R2 reads and retention, and database utilization on the existing plans during rollout.
