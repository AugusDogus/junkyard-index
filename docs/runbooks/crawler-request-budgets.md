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
