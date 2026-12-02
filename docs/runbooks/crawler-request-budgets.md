# Measure crawler request budgets

Before scheduling the parallel crawler, measure ordinary Vercel traffic by UTC
dispatch day, destination host and yard. A host can serve several yards or
multiple sources. A browser also contacts asset hosts. Pool requests to each
host across sources and retain the yard identity separately.

## Capture and reconcile

Use a temporary object-read-only credential scoped to the project's parallel
CrawlReports bucket and the selected stack prefix. Supply the bucket name as
`CRAWL_REPORT_BUCKET` and the session as `CRAWL_S3_ACCESS_KEY`,
`CRAWL_S3_SECRET` and `CRAWL_S3_SESSION`. Keep both output files private.

```sh
bun edge/packages/oracles/src/capture-crawl-reports.ts vercel "$from" "$until" "$capture"
bun edge/packages/oracles/src/summarize-crawl-reports.ts "$capture" "$summary"
```

The interval selects uploads by time, inclusive at the start and exclusive at
the end. The summary groups requests by the day they were dispatched. Include
late uploads when closing a dispatch day. Verify error-log report IDs against
the captured source and ID pairs. Exclude an interval with a missing report or
failed browser observation. Compare the observed sources with the scheduled
work and publication records. A publication confirms that a run published,
while transport evidence measures how many requests left the crawler.

## November 30 observation

The interval ending at 15:00 UTC contained 4,958 verified reports from 90
sources. Uploads ranged from 07:00:54 to 14:59:42 UTC. All dispatch rows were
dated November 30. The three report IDs logged as transport failures for
Hollanderstores, OEM and Weber Brothers were all present in R2.

| Observed measure | Count |
| --- | ---: |
| Dispatches charged | 85,274 |
| Hosts | 215 |
| Hosts contacted by multiple sources | 21 |
| Browser dispatches charged | 10,613 |
| Browser cache hits excluded | 7 |
| Dispatches without an observed response | 5,028 |
| HTTP 403 responses | 0 |
| HTTP 429 responses | 69 |
| Responses carrying a challenge header | 68 |
| Dispatches with a yard ID | 0 |

Unanswered dispatches count once. Response status and challenge are independent
observations on the same response. Of 88 sources that published from 07:00 to
15:00 UTC, 87 had a report. PYP issued requests through a curl subprocess
outside the Undici and browser observers. Aviation, Rohner and SandW had reports
without a publication in the window. These counts establish observed traffic
only. Daily yard caps require complete days, transport coverage and attribution.

## Admit requests from both stacks

1. Carry the canonical yard identity from the connector to each transport.
   Record shared discovery and asset requests against their destination host.
   For inventory requests on a shared host, require the yard identity as well.
   Instrument every physical attempt, including PYP curl, redirect legs,
   retries, and browser subrequests. Reconcile full ordinary dispatch days
   before deriving daily ceilings and pacing for either scope.
2. Have both stacks acquire a permit from the same admission service before
   each network send. Atomically enforce the remaining host and applicable yard
   budgets, normal pacing, and shared cooldown. Keep one ledger across sources
   and stacks. A missing budget, unavailable service or uncertain permit
   outcome defers the request. Reserve capacity for the ordinary Vercel run.
3. Bind each permit to one physical attempt. An idempotent admission retry may
   return the same decision, but a transport retry or redirect requires a fresh
   permit. Charge attempts that time out. Propagate 429s and blocks to both
   stacks and honor Retry-After across daily boundaries. CDP network events
   provide post-dispatch evidence. Browser traffic requires interception before
   network dispatch with verified coverage of redirects and subresources.
4. Exercise concurrent callers, exhausted daily budgets, lost acknowledgments,
   transport retries, redirects and shared cooldown with a controlled clock.
   Compare combined per-host and per-yard dispatch logs against the measured
   ceilings. Keep candidate crawls disabled for uncovered paths or while any
   day's traffic exceeds its baseline.

## Shared permit service

The parallel CrawlBudget Worker authenticates Vercel and Cloudflare with separate
bearer keys. Both use the same PlanetScale ledger through Hyperdrive. Each
transaction locks the destination host and, for inventory, the physical yard in
a consistent order. This allows sources that share a host and source-local yard
codes that refer to one yard to share their limits across both stacks.

Install a measured daily ceiling, Vercel reserve, minimum interval and block
duration for each scope. Map each inventory source, local yard code and host to a
physical yard. List host-only discovery as exact GET URLs, including any query
string. An unknown route defers. The test policies are synthetic. The deployed
policy tables are empty.

For each physical attempt, start a monotonic timer before submitting
`POST /v1/{stack}/admit`. Send a fresh UUID, source and destination. An
inventory destination carries its URL, kind and local yard code. Discovery
carries its URL, kind and method. Only a successful response with
`decision: "send"` permits a single immediate dispatch. The timer must still
be below `validForMs` at the physical send. The service shortens the validity
window at midnight UTC. A queued write or an automatic redirect needs admission
at the actual transport boundary. A lost response, expired grant or service
error defers the send. Never reuse a grant or mint a second ID to resolve an
uncertain first attempt.

Submit the terminal observation to `POST /v1/{stack}/finish` with the same
UUID. The response outcome carries the status, challenge flag and raw
Retry-After header. A confirmed terminal attempt without a response uses
`unanswered` and remains charged. Repeat an identical completion if its
acknowledgment was lost. Conflicting outcomes and the other stack's credential
cannot close the attempt. If delivery is still ambiguous, the open attempt
holds both scopes. Reconcile it with dispatch evidence before releasing it.
The cooldown starts at completion and the service honors the longer policy or
Retry-After delay. An invalid blocking header holds the scope for reconciliation.

Run the shared-budget check with unprivileged PostgreSQL server binaries available
through `pg_config --bindir`, or set `PG_BINDIR` to their directory.

```sh
cd edge
bun run --cwd apps/hosted/cloud check:crawl-budget
```

The check creates a temporary Postgres cluster using only a private Unix socket.
With an Effect TestClock, 32 competing requests across two hosts and both
stack identities produced one grant for the shared yard. Separate cases cover
reserved capacity, exhaustion, lost responses, concurrent host use, pacing,
403s, challenges, and a 429 cooldown crossing midnight. The temporary database
was removed.

The deployed Worker admitted one of 12 concurrent requests made with the two
stack credentials against a synthetic host. Eleven deferred. Repeating the
winning request deferred, the other credential could not close it, and a
four-second Retry-After blocked the other credential until it elapsed. The
probe verified zero rows in all four ledger tables after cleanup. The Worker
uploaded at 461.31 KB and started in 101 ms. Incremental fixed monthly cost is
$0 for Cloudflare and $0 for PlanetScale. Live dispatch volume will determine
usage charges.

The deployed check exercised the admission endpoint with synthetic callers.
The ordinary Vercel transports and the candidate transports still need
pre-dispatch integration, including browser subrequests and redirects. Production
dispatch logs must verify those paths and the combined daily ceilings before
enabling candidate crawls.

## Admit a native request for several yards

Both stack credentials use the existing admit and finish endpoints. A native
request supplies its physical attempt UUID, source, and a destination with
`kind: "group"`, the HTTP method, URL, and complete `localYards` array. Use
one entry for a single yard and an empty array for verified host-only reads.
Supply `native.runId`, `native.logicalKeySha256`, and the SHA-256 of the exact
request body in `native.requestBodySha256`. GET uses the empty byte sequence.
A lost admission response leaves the attempt open for reconciliation. A
transport retry after a known terminal outcome needs a new attempt UUID.

Provision each source and host in `crawl_budget.native_host`. At enrollment,
all reads for that source and host require the native protocol. Before
enrollment, verify complete ordinary traffic and coordinate both transports
and outstanding requests. For each allowed physical request, a trusted
source policy installs the method, SHA-256 of the UTF-8 canonical URL
(`new URL(destination).href`), body digest, and sorted, unique local yard
codes in `native_route`. Each local yard also needs an `inventory_route`
mapping for that host. An unknown body or an incomplete set defers. Install
route evidence independently of the caller asking for admission.

The transaction charges each distinct physical yard and the host once.
When multiple hosts share a provider allowance, enroll each against the
same `upstream` row. Ario's bootstrap and Supabase reads share a maximum of
48 requests per 3,601 seconds, 2,200 ms after the previous completion, and
a one-hour default on 429 without a positive Retry-After. Keep measured
host and yard ceilings and reserves in place as well. The rolling window
uses completion time so an unanswered request or a delayed dispatch cannot
expire its charge early. An open attempt holds all its scopes across UTC
midnight. Enroll each family when its own verified routes, budgets and
transport coverage are ready.

Migration 34 creates empty policy tables. Apply it only with the integrated
migration sequence through 34 and a coordinated authority rollout. For
archive lookup, join `native_attempt.attempt_id` to `attempt.id`. The
former stores the source, method, target and body digests, canonical yard
set, source run and logical request key digest. The latter records stack,
admission time, completion time and immutable terminal outcome. An open
attempt proves admission. A physical dispatch needs transport evidence.
