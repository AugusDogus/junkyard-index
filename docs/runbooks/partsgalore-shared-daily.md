# Parts Galore shared daily acquisition

CrawlBudget owns one `GET https://parts-galore.com/inventory/` for Detroit (`PG-DETROIT`) per enrolled UTC day. The private Vercel receipt endpoint and the optional Worker cron demand the same physical attempt. Both charge the same host and yard rows in Postgres. The Worker retains a complete HTTP 200 response by digest and finishes the physical permit. Vercel and the separate native Workflow independently parse that receipt and apply their usual inventory acceptance rules.

## Before enrolling

- Reconcile all physical requests, including failures and retries, in a complete baseline window covering both stacks. Bind the literal method, URL, host, Detroit yard and ordinary source run to the evidence. Record its SHA-256.
- Read the native and Vercel accepted predecessor receipts and compare their yard and inventory membership. Provision the native predecessor before enabling acquisition.
- Release the compatible Vercel producer. Set `PARTSGALORE_CRAWL_OWNER=cloudflare` with the configured private CrawlBudget origin and Vercel key. This holds any Parts Galore run that lacks an enrolled receipt. An unset owner selects the incumbent connector.
- Prove the older producer is drained. Deployment-pinned Workflows retain the original direct connector. Check the production run list, the source's terminal steps and day ledger, and outstanding retries. The old pass stops granting starts at 07:00 UTC on the following calendar date. Check any already-running child separately.
- Provision the literal `GET` native route and its Detroit inventory mapping using the shared budget schema. Set daily limit 1, Vercel reserve 0, pacing at least 1,100 ms, and the audited block cooldown on both host and yard. Configure the same physical yard scope for any alias.
- After the drain and at the reviewed acquisition time, insert one immutable `crawl_budget.partsgalore_day` row for the exact scheduled Vercel run ID. Include a fresh attempt UUID, the verified native predecessor identity and count, the closed baseline digest and drain timestamp. The candidate deliberately ships without an enrollment writer. Preserve the row and its evidence for reconciliation.

`PARTSGALORE_NATIVE_ACQUISITION=true` enables the CrawlBudget cron at 15 and 45 minutes past the hour between 07:00 and midnight UTC. It uses the exact same owner row and permit as Vercel demand. `PARTSGALORE_NATIVE_SCHEDULE=true` enables the private publisher's receipt poll. Both flags default to off.

## Readback and rollback

Read the same enrolled day and run after a transport interruption. A completed receipt returns the same bytes and hash. A pending attempt with a verified archive can finish without another GET. A pending attempt with ambiguous egress stays held. An upstream 429 uses its recorded Retry-After and holds both scopes. A timeout, invalid document or exhausted budget preserves the prior accepted inventory. Readbacks remain possible after UTC midnight. Physical acquisition closes at UTC midnight.

Stop the optional crons and stop provisioning days before a rollback. Preserve each day's enrollment, issued permits and sealed body. Finish the existing owner's day before returning the next day to the incumbent. Verify older and current dispatchers have drained before handing physical ownership back.

## Rehearsal

Run `bun run --cwd edge/apps/hosted/cloud check:partsgalore-shared` and `bun test src/server/ingestion/partsgalore*.test.ts` with frozen dependencies, disposable databases and network-isolated loopback. The PostgreSQL check exercises the actual shared permit and native publication transaction with synthetic response bytes. The ordinary suite verifies the Vercel connector, checkpoint and separate libSQL publication of the corresponding fixture.

The December 1 UTC ledger recorded one Vercel response for the host. Turso reports 1,050 accepted rows for each ordinary run November 29 through December 2. The December 1 transport row lacked an explicit yard label, and the original accepted response body is unavailable. The first live enrollment requires the complete evidence above.
