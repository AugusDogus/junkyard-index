# Provider link monitor on Workers

The Marketing and API Workers serve public `GET /api/status/provider-links` from Postgres. The report uses the production source outcomes, evidence fields and streak thresholds. It returns 503 for a fresh failure, two degraded runs, three inconclusive runs, or no check in 30 hours. Each API isolate caches rows for ten minutes and evaluates freshness on each request. Responses carry `Cache-Control: no-store`.

## Daily ownership

Apply the complete Postgres migration sequence through 36 before migration 37. Migration 37 checks the journal for every preceding number and rolls back if any are missing.

Set `PROVIDER_LINK_MONITOR_MODE` on the Alchemy deployment that owns the existing Crawler Worker.

| Mode | 16:30 UTC behavior |
| --- | --- |
| `disabled` (default) | Registers no monitor cron. The public status read still works. |
| `overlap` | Starts one daily Workflow. Reads the recorded Vercel report from `https://junkyardindex.com/api/status/provider-links`, including a 503 health report. If the ordinary run has not finished, retries the status read every ten minutes for up to four hours. Preserves source timestamps, streaks and evidence. Makes zero yard or browser requests. The legacy cron keeps its existing pacing during overlap. |
| `owner` | Samples live vehicles and performs the daily checks from the candidate stack. |

During overlap the public domain must still point at Vercel. Before switching to owner, disable the Vercel provider-link cron, verify its last workflow has finished, and verify the shared policy for the monitor's enrolled hosts and yards. Start native ownership on the next UTC monitoring day. On rollback, disable the candidate schedule and drain its running Workflow before resuming the old cron. A dated instance ID deduplicates repeat deliveries. A retried or older result never advances a source's streak.

## Native checks

Each shown active source gets up to three live VINs from rotating yards and make letters. Paused sources keep their links. The monitor resolves each stored link with the buyer site's resolver. It distinguishes hidden, intentionally unlinked and missing links, and attributes samples to the original source, VIN, yard code and name.

The Worker reserves the crawler's shared host and physical yard budgets for each GET, each redirect hop and each browser resource. Enrolled grouped hosts also require the exact registered GET with all sampled yards and the shared upstream limit. An unmapped route, expired grant, pending request, cooldown or exhausted allowance yields an inconclusive sample. Investigate deferrals against the shared policy. A physical read step has no automatic retry, and stable attempt IDs prevent re-sending a charged request on replay.

The monitor records blocks, throttles and challenges immediately. Ordinary successful pages that need JavaScript can go to Browser Run. Each source's first browser link gets a turn before its second. A session denies direct outbound connections. The Worker supplies the captured main document and admits same-origin GET subresources individually. Unsupported requests, such as cross-origin scripts and non-GET APIs, leave the result inconclusive. The daily browser time budget is four minutes with a 45-second navigation timeout. Browser or admission failures are visible in the per-link evidence.

## Verification and cost

With the frozen edge dependencies, PostgreSQL binaries and Chrome installed, run `bun run --cwd apps/hosted/cloud check:provider-links` from `edge/`. Set `PG_BINDIR` or `CHROME_BIN` for nonstandard installations. The check synthesizes the Crawler Worker in all three modes, bundles the owner workflow and runs the job against an ephemeral Postgres database and controlled documents rendered by Chromium. It compares charged attempts with physical reads and tests cross-stack cooldown, replay and streak persistence.

The disabled deployment adds $0/month. Overlap adds at most 25 reads of the existing status endpoint per day. Owner mode uses the provisioned Workers Paid and PlanetScale capacity and one browser at a time. At four browser minutes a day, a 31-day month uses about 2.1 browser-hours. Within the account's ten included browser-hours the estimated marginal browser cost is $0. At the published overage rate it is about $0.19/month, plus any account-wide concurrency or Workers overages. These are estimates. Measure timing, coverage, utilization and the bill after owner activation. [Browser Run pricing](https://developers.cloudflare.com/browser-run/pricing/)
