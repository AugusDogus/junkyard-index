# Provider link monitor

Every vehicle row links out to its provider through `VehicleDestination`
(`src/lib/vehicle-destination.ts`): a vehicle page (`inventory`), a yard search
page (`manual-search`) or nothing (`unavailable`). A provider can change its
URLs without notice. In November 2026 every Ario (AutoRecycler) link started
redirecting to upullyards.com and nobody noticed for weeks. The monitor checks
a sample of these links once a day, inside the production app, and fails a
status endpoint and reports to Sentry when a source's links stop reaching its
vehicles.

## How it runs

| Piece    | Where                                                                |
| -------- | -------------------------------------------------------------------- |
| Cron     | `vercel.json`: `/api/cron/provider-links` at 16:30 UTC daily         |
| Workflow | `src/workflows/provider-link-monitor.ts` and `-steps.ts`             |
| Logic    | `src/server/provider-links/` (sample, check, fetch, browser, status) |
| Results  | table `provider_link_check` (migration `0038_provider_link_check`)   |
| Status   | `GET /api/status/provider-links`                                     |
| Alerts   | Sentry, from `provider-link-alerts.ts` (record step and cron)        |
| Local    | `scripts/check-provider-links.ts` (reads only; writes a report)      |

1. **Sample** (one step). Every active source that is not hidden (hidden
   sources show no links) gets up to three live vehicles: one each from three
   yards spread across a multi-yard source's `yard_inventory` list, or two or
   three from a source's one or two yards. The yards and the make letter each
   pick starts from move every day, so a month covers many yards and vehicles.
   Each pick is one read through `vehicle_yard_make_live_idx` (about one row),
   batched into two requests. Each vehicle's link comes from
   `VehicleDestination.forSite`, the same code pages, emails and Discord use,
   so a stored-URL rewrite (such as the Ario fix) is what gets checked.
   Paused sources are still checked: their rows and links stay on the site.
   A sampled row with no stored web link is counted as `no_provider_link`; a
   row whose link the site withholds on purpose (vinplus Pocatello) is not.
   The step also fixes the run's time (`runAt`), which the record step writes.
2. **Plain checks** (steps that start no new source after 4 minutes, so each
   ends within about 5.5). Each distinct link gets one plain GET that follows
   redirects, with a desktop Chrome user agent, one request at a time and at
   least 10 seconds between requests to one host (Chaz's answered a third
   request 3 seconds after the second with a 503 "Busy" page).
3. **Browser checks** (steps that start no load that could end after 5
   minutes). Links a plain request cannot judge are loaded in one headless
   Kernel browser per step: a client-rendered app or a page that only repeats
   its URL, a bot challenge, a 401/403, a 429 or 503 throttle page, a
   redirect without a Location, a timeout, any 5xx (URG answers a plain
   request 500 with a cookie-and-reload page), a small 4xx page that is mostly
   script, or a redirect to another site. The queue covers the whole run:
   every source's first such link before any source's second, so the
   4-minute run budget reaches late sources in the list (Shopify stores such
   as carsandparts and alshned answer every plain request 429). Each load is
   cut at 45 seconds. Without a browser (no key, cap reached, budget spent,
   Kernel refused), a redirect to another site that names nothing of ours
   fails as `off_site`; other such links are inconclusive.
4. **Record** (one step). One upsert writes every source's row; `streak`
   counts runs in a row with the same outcome. Writing the same `runAt`
   again (a retried step) leaves the streak alone. After the write, the step
   sends the run's Sentry events (below).

## Verdicts

`ProviderLinkCheck` in `provider-link-check.ts` judges each link from the
final URL, status and HTML. Evidence is stored with every verdict: final URL,
status, which identifiers matched (`vin`, `stock`, `year-make-model`) and an
excerpt (title and the visible text around the first matched identifier).

An identifier counts only when the page shows it and the link's URL does not
carry it: RTP pages print the year, make and model from their URL, and URG
pages title a missing stock number from theirs. A page that lists other
vehicles (other valid VINs) must show our VIN or stock number. A model whose
first word is one character matches as a whole ("3 Series").

| Outcome      | When                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PASS         | Inventory link: the page shows the VIN, the stock number, or the year, make and model (VIN or stock on a page listing other vehicles). Manual-search link: a page on the same site that reads as a search or inventory page.                                                                                                                               |
| FAIL         | `http_status` (404, 410, other non-2xx; a 5xx only once rendered), `soft_404` (title or heading says not found), `generic_homepage` (redirected to a site root), `off_site` (another site without the vehicle), `wrong_vehicle` (shows other vehicles, not ours), `vehicle_missing` or `search_page_missing` (absent after rendering), `no_provider_link`. |
| INCONCLUSIVE | `challenge`, `blocked` or `rate_limited` even in the browser, `timeout`, `network`, `browser_unavailable`, `unconfirmed` (the rendered page shows only what its URL says, or our year and make under another model name, such as Rightway's B2500 for our B-Series).                                                                                       |

A source's outcome from its samples (`ProviderLinkStatus.aggregate`):

| Source outcome | When                                                                                                                                                                                                |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fail`         | Nothing passed and at least two samples failed, or every sample failed.                                                                                                                             |
| `degraded`     | A structural failure (`http_status`, `soft_404`, `generic_homepage`, `off_site`, `search_page_missing`, `no_provider_link`) beside a pass or among inconclusive samples: one broken tenant or yard. |
| `partial`      | A pass beside only sold-car failures (`wrong_vehicle`, `vehicle_missing`).                                                                                                                          |
| `inconclusive` | Nothing passed and at most one sold-car failure; also a shown source with no live vehicles.                                                                                                         |
| `skipped`      | Hidden, or every sampled row's link is withheld on purpose.                                                                                                                                         |

## Status endpoint

`/api/status/provider-links` returns 503 when a source checked in the last 30
hours failed, has been degraded two runs in a row or inconclusive three, or no
run finished in 30 hours (including before the first run). Otherwise 200. The
body lists `failing`, `degraded`, `inconclusive`, `partial`, `notChecked` (rows older than 30
hours, from sources no longer checked) and every source with each link's
evidence. Rows are cached for 10 minutes, like `/api/status`; responses are
`Cache-Control: no-store`.

Nothing polls it: the Better Stack plan is at its monitor and heartbeat cap,
and its per-provider monitors are public status page resources. The same
conditions go to Sentry instead.

## Sentry alerts

The record step reports, after its write, each source this run recorded that
fails the endpoint. Nothing is sent for `pass`, `partial` or `skipped`
sources, a first `degraded` run, or a first or second `inconclusive` run.

| Event                                                  | Fingerprint                                 |
| ------------------------------------------------------ | ------------------------------------------- |
| `<source> provider links failing`                      | `provider-link`, `<source>`, `fail`         |
| `<source> provider links degraded N runs in a row`     | `provider-link`, `<source>`, `degraded`     |
| `<source> provider links inconclusive N runs in a row` | `provider-link`, `<source>`, `inconclusive` |
| `Provider link monitor overdue: ...`                   | `provider-link`, `monitor`, `overdue`       |

Each is level `error`, like `<source> ingestion rejected`, with tags
`failure_category: provider-link`, `ingestion_source` and
`provider_link_outcome`, and extra `runAt`, `runs`, `since`, and every
sample's link, final URL, status, matched identifiers and excerpt. A source
stays one issue across days; a fixed source stops adding events, so resolve
its issue once the next run passes.

Event ids come from the run's `runAt`, source and outcome, so a retried record
step resends the same ids and Sentry drops them as duplicates. A Sentry error
is logged and never fails the step: the recorded rows stand.

The daily cron reports `overdue` (no run recorded in 30 hours, including
before the first run) before it starts the day's run, reading the ~100 rows
once. A run that never records is reported at the next day's cron, so up to
about 48 hours after the last recorded run; one id per last run and UTC day
keeps a repeated cron call from adding events. If the cron itself stops,
nothing reports; Vercel's cron list shows it.

## When it fails

1. Read the source's samples in the endpoint body: the final URL and excerpt
   usually say what changed (a redirect to a new domain, a new URL scheme, a
   dead path).
2. Re-run one source locally (below) to confirm against the live site.
3. Fix the link where it is built: the connector or transform that stores
   `details_url`, or a rewrite in `VehicleDestination.resolve` for stored
   rows. Hide the source from /admin (docs/runbooks/hide-source.md) if buyers
   should not follow its links until then.

A `wrong_vehicle` or `vehicle_missing` on an inventory link with a matching
`partial` elsewhere is usually a sold or moved car and needs nothing.

## Known limits

- Sampling rotates yards daily, so a single broken tenant or yard among many
  (one URG tenant, one Ario yard) is only sampled some days and may not build
  a two-run `degraded` streak quickly.
- An Ario yard page can list the vehicle even when `?inventory=` did not open
  it: a match proves the yard page, not the vehicle. That is enough to catch
  junk links.
- Pacing and the Kernel browser are the monitor's own. The shared host lanes
  and `KernelSessions.lease` only coordinate within one process. If hourly
  ingestion is using all of Kernel's concurrent browsers at 16:30 UTC, Kernel
  refuses the monitor's browser and those links are inconclusive (ingestion
  finished between 07 and 14 UTC from Nov 29). Host pacing also restarts in
  each step; the steps between usually cover the gap.

## Run it locally

```sh
SKIP_ENV_VALIDATION=1 TURSO_DATABASE_URL=... TURSO_AUTH_TOKEN=... \
KERNEL_API_KEY=... bun scripts/check-provider-links.ts --out <dir> \
  [--sources autorecycler,pyp] [--browser-seconds 240]
```

It takes the same sample with SELECTs only, records nothing, and does not
write `kernel_browser_usage`, so keep `--browser-seconds` small. It writes
`report.json` and `report.md` to `<dir>`. Keep the output out of `/tmp`.

## Cost

From the final local run (December 1, 2026: 92 sources, 223 plain requests,
32 of 35 queued browser loads in 199 browser-seconds before a 240-second
budget ran out, 1,737 s with the 10-second host gap). One run a day:

| Service   | Per day                                                                                                                           | Per month      |
| --------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| Providers | about 225 page requests plus about 35 browser loads: at most 3 links (usually 1 to 3 requests) per provider                       | n/a            |
| Kernel    | at most 4 headless browser-minutes ($0.06/hour): at most $0.004; caps $0.01/day, $0.15/month                                      | at most $0.124 |
| Turso     | about 3.5K rows read (sample ~700, hidden-source check ~2.9K), ~110 rows written                                                  | negligible     |
| Vercel    | ~9 steps, ~40 workflow events ($0.00002 each), ~30 minutes of mostly idle function time, ~1 minute of CPU                         | about $0.50    |
| Status    | Not polled. Each manual request: one Runtime Cache read, at most one write of the ~170 KB body and ~100 Turso rows per 10 minutes | about $0       |
| Sentry    | one event per alerting source per run, plus one a day when overdue, on the existing plan; ~100 Turso rows read at the cron        | $0             |

Kernel spend comes out of the existing $5 monthly credit, so the expected bill
is the Vercel line, about $0.50 a month.

The monitor's Kernel browsers are `kernel_browser_usage` rows with source
`provider-link-monitor`, capped apart from ingestion
(`LINK_MONITOR_KERNEL_BUDGET_USD` in `provider-link-browser.ts`): the $5
monthly credit already carries $3.90 of metered ingestion caps and about $0.94
of unmetered sources. At the cap, links that need a browser are inconclusive
(or `off_site` failures for redirects to another site); ingestion is
unaffected.

## Porting to Cloudflare

The rewrite (`edge/`) needs the same three pieces: a daily Cron Trigger that
starts a Workflow, the sampler as one indexed query per pick against
PlanetScale (same columns: source, location code, live, make), and the
checker modules, which are plain `fetch` plus a CDP browser. `provider-link-check.ts`,
`provider-link-status.ts` (evaluate/aggregate) and `provider-link-monitor.ts`
(checkPlain/checkInBrowser/finish) have no Node or Vercel dependency and can move as they are; the browser could
be Cloudflare Browser Rendering or the same Kernel API. Keep the verdict
rules, the 503 conditions and the Sentry fingerprints so alerts keep their
meaning and issues.
