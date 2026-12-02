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

## Share one bounded upload capture

The ordinary R2 key is `v1/vercel/<source>/<report UUID>.json`. All source
observers can consume the same immutable raw capture. The date selects
object upload time. Group its rows by `utcDay` to select the dispatch day.
The late-upload interval can contain dispatches from the following day.

Use the parallel project's existing Cloudflare account credential and its
Alchemy CrawlReports bucket name. The Alchemy Cloudflare SDK verifies the
account token and issues a one-hour, object-read-only session limited to
this bucket's `v1/vercel/` prefix. Run the capture from the repository root
in a new owner-only staging directory, then publish it once both files
are present.

```sh
umask 077
CRAWL_REPORT_BUCKET="$bucket" bun --env-file="$project_profile" edge/packages/oracles/src/capture-crawl-reports.ts vercel "$from" "$until" "$staging/ordinary.json" --ordinary-window
bun edge/packages/oracles/src/summarize-crawl-reports.ts "$staging/ordinary.json" "$staging/traffic.json"
```

The longest permitted upload window is 24 hours and 800 seconds. Each
manifest pass is limited to 128 LIST calls and the selected set to
40,000 objects and 96 MiB. Crossing a limit stops this capture.
Each body must match its listed size, ETag, schema and immutable key.
The second complete listing must match the first for the chosen interval.

`ordinary.json.manifest.json` records the account bucket, prefix, exact
upload window, list-page and object counts, total body bytes, the SHA-256
of the listing and the SHA-256 of the raw capture. Keep it with the raw
and summary files. Hashes and manifests establish what R2 received.
Reconcile delivery failures, transports and source executions before
using the counts for yard admission.

## Close a Tulsa dispatch day

The operator captures the whole Vercel R2 prefix with the reader from #621
and the bounded manifest reader. A closed UTC day includes the following
800 seconds of uploads. The operator also retains the indexed source
publication, complete native Workflow event and step listings, and each
Tulsa step's planned and acknowledged report IDs from private Blob. All
raw files stay in the owner-only acquisition directory.

Build the following operator bundles on the scoped Boat checkout. Use
the production recorder branch's `scripts/read-tulsa-receipts.ts` at
`1c4d6a2967f6cc5adebd76974750060ccccbb40e`. The other two entry points
live under `edge/packages/oracles/src` on this branch. Use Bun's
`build --target=bun --outfile=<output> <entry>` for each.

| Output | Entry |
| --- | --- |
| r2.js | capture-crawl-reports.ts |
| ledger.js | capture-tulsa-runs.ts |
| receipts.js | read-tulsa-receipts.ts |

Retain the three SHA-256 digests in the artifact directory's
`hashes.json`, keyed by output filename. The project operator uses its
linked production Vercel directory and the pinned Workflow 5.4.0 CLI.
Invoke the date-specific service after the upload horizon.

```sh
python3 scripts/rewrite/tulsa/capture.py "$day" "$private" "$project" "$artifacts" "$cloudflare_profile" "$bun" "$vercel" "$workflow"
python3 scripts/rewrite/tulsa/boat_judge.py "$boat" "$day" "$private"
```

Before midnight, run `producer_window.py "$day" "$private" "$vercel" "$node" "$modules"`
from the clean linked project. Use the pinned production Workflow package
directory for `$modules`. The operator records the serving alias, its last
assignment, enabled cron owner, build metadata, timing flag and complete
pending and running Workflow roster. The automatic close verifies an
uninterrupted assignment and follows all production run activity through
the late-upload horizon. Each older ingestion producer needs a terminal
event before the dispatch day. The producing deployment must own the
ordinary run, the Blob receipts and the timed reports on the pinned receiver.

If the production assignment changed, reconcile the entire promotion
history and pinned producers using operator control-plane evidence.
Write verified coverage to `promotions.json` in the private directory
with `project`, `day`, `through` (UTC epoch milliseconds),
`priorProducersDrained` and `active` in promotion order. Each serving
entry contains `deploymentId`, `commit`, `promotedAt`, `controlPlaneSha256`,
`TULSA_CRAWL_TIMING` (string), `collectorVerified` and `nativeReceiptsVerified`.
Include the last assignment before midnight and all subsequent assignments
through close. An unresolved assignment or producer holds the day.

Only the fixed numeric projection goes to a private, network-denied,
no-env Boat fork. The judge requires one published six-control run, six
owned unchallenged HTTP 200s, at least 1,600 ms between completion and the
next send, and strictly less than three minutes across the traversal.
Physical host and yard totals both must equal six. A passing receipt
reserves all six requests for the ordinary run. Candidate acceptance
requires its own paired publications and independent comparisons.

Capture delivery-failure logs during the dispatch day. Vercel Pro rejects a
single historical query that starts more than 24 hours before the read.
Run `rolling_logs.py "$day" "$private/logs" "$vercel"` after each six-hour
boundary, and after midnight plus 800 seconds for the final slice. Retry
while the oldest needed instant is still retained. The source-only reader
`closed_log_failures(directory, day)` checks every page hash, request,
cursor, project, interval, truncation flag, and excluded interval before
returning the deduplicated source/report identities. The four disjoint
intervals cover midnight through the late-upload horizon. Other providers
may reuse these private operator receipts. Missing or expired slices hold
the day.
