# Pull-A-Part daily crawl

The ordinary Vercel crawler and the candidate use the source key `pullapart`. The source covers 35 publishing yards, including three U-Pull-&-Pay yards. The numeric location ID identifies the publishing yard for each inventory, detail and image request. The shared ledger maps that ID to the physical yard across hostnames. The global directory and individual five-digit ZIP lookups use exact host-only GET routes. Vehicle search uses a POST containing one location and one make.

## Qualify ordinary traffic

1. Capture a complete ordinary UTC day after yard attribution is active. Reconcile physical dispatches, completed outcomes and the accepted source run. Include retries and both inventory and image hosts. Size each physical yard and shared host from these records, accounting for traffic from other providers. The November 30 reports label zero of 14,109 dispatches by yard. They establish the host mix only. [Request budget procedure](crawler-request-budgets.md)
2. Deploy the Vercel transport with the candidate disabled. Configure the project's existing CrawlBudget Worker origin and Vercel key. Set `PULLAPART_SHARED_BUDGET=true` only after installing the verified routes, ordinary reserves, cooldowns and pacing. Compare an ordinary accepted run's ledger with its physical dispatch logs. Drain prior invocations running a deployment that predates the guard.
3. Verify and seed the previous accepted source census in the candidate database from its private evidence. Compare all 35 yard identities and the source-wide unique count. Retained missing vehicles in the public inventory count towards the visible total. Only the verified accepted population supplies the baseline. [Historical evidence](pullapart-rewrite-replay.md)
4. Measure whether the remaining budget admits an entire candidate traversal while preserving ordinary traffic. A second traversal at the observed November 30 volume would add roughly 14,000 physical requests. Keep independent acquisition disabled where only the ordinary traversal fits. Sharing one ordinary physical observation across both independent publishers requires a qualified transport covering every source request and its receipt.

## Run and verify a day

The Alchemy Crawler Worker registers the source and yard Workflows. The `PULLAPART_LIVE_ENABLED` deployment setting defaults to false. An enabled schedule starts `pullapart-live-YYYY-MM-DD` at 07:00 UTC. The source validates route coverage and the yard roster. Its children persist each make and its enrichment inputs in private R2. The shared authority charges each actual origin attempt before dispatch, including retries after a previous response. A missing grant or unresolved send cannot release another physical request under that identity.

A blocked or incomplete yard prevents a source publication. The previous published inventory stays available. Complete closures enter one source-wide PostgreSQL transaction after their checksums and membership agree. This preserves numeric yard and make order and native vehicle order for duplicate VIN ownership. Read-only archive reproduction uses sealed responses and never counts as a live day.

For each UTC day retain the two accepted publication receipts, counts by physical yard, both systems' physical request logs and the ledger's charges. Explain each inventory difference above 1%. Require three consecutive accepted live days and zero yards above their measured physical request ceiling. A partial archive or a synthetic Postgres fixture contributes zero live days.

To stop candidate admission, disable its schedule and fence the candidate allowance in the shared ledger. Account for any already started Workflow and outstanding physical attempt before restoring ordinary capacity. Continue to serve the last accepted source inventory while reconciling receipts.

## Compare independently published visible inventory

Capture both databases after their accepted runs for the same day. For each database, read its latest release marker, every yard count (including zero) and the visible VIN rows in a single committed snapshot. Both sets include retained absences. Preserve the source-run and native Workflow publication receipts separately and pin the four private files in the evidence manifest.

```sh
bun run --cwd edge/packages/oracles judge:pullapart-yard-counts live "$evidence_dir" "$manifest_sha" "$new_private_diff"
```

The judge reports each yard's count difference and its missing and extra VIN counts. It creates a private VIN-level diff once. A count gap above 1% exits with status 2 and requires an independent explanation. Status 1 means the evidence could not be verified. The same-input archive smoke comparison covers 43,303 visible vehicles and earns zero paired days.

## Cost

This slice creates no new subscription and incurs $0/month with live acquisition disabled. It reuses the existing Crawler Worker, CrawlReceipts R2 bucket, Hyperdrive and PlanetScale instance. At an illustrative 14,109 successful unique requests per day for 30 days, the three immutable writes per request (intent, response and completion seal) produce 1,269,810 R2 Class A operations before make, cache and staging writes. R2 Standard charges $4.50 per million Class A operations above the account allowance. Replaying the intent, response and seal costs three Class B reads per request. The Standard Class B rate is $0.36 per million above the allowance. Measure storage, deferral counts, Workflow steps, CPU, R2 operations and database utilization on actual qualified days. [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Workflows pricing](https://developers.cloudflare.com/workflows/reference/pricing/)

## Joint acquisition

Migration 36 adds two empty tables. Deploy the complete ordered migration registry before the paired Worker. Leave all day policies, dates and live switches unset during passive measurement. For the selected future UTC date, independently reconcile the ordinary source receipts, all physical sends, yard and shared-host caps, cooldowns, exact URL and body digests and the accepted 35-yard seed. Capture an ordinary publication's enrichment cache state for both consumers. A different cache decision can leave a one-sided demand outstanding.

Enroll only confirmed routes in the shared authority. Pin the hash of the independently verified request baseline and a fresh Worker run UUID in a `paired` day row. The authenticated ordinary workflow binds its source and workflow IDs on its opening directory demand. The Worker derives its own directory, make, search, ZIP, detail and image demands. A single permanent attempt can spend the ordinary reserve only when both sides request the same canonical document. The two readers verify the same finished native archive receipt. A missing route, failed charge, one-sided enrichment decision or ambiguous send cannot release another origin call for that document. An ordinary repeat of an already acquired document returns its existing receipt.

For rollback, fence the day in PostgreSQL and disable the candidate schedule. Account for all admitted physical sends, including attempts without responses, before changing the ordinary deployment. Keep the day fenced once a paired send has occurred. Unresolved attempts retain their charges. The candidate writer locks the day and checks that every demanded slot is accepted in the same transaction that publishes the 35 yard closures. Judge old and candidate publications independently, then reconcile actual physical logs from both deployments. Only that field evidence can qualify the day.

Run `check:pullapart-joint` against disposable PostgreSQL for an ordered migration and concurrent acquisition rehearsal. It exercises host-only discovery, a yard POST, an optional negative, reuse by both readers, different-run refusal and the rollback fence. No external provider is contacted.
