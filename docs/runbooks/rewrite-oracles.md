# Capture the production rewrite oracles

Run these commands from the worktree root. Each capture writes a new private file
after validating the response. The destination belongs outside the repository.
The Algolia capture retains request text and response bodies. The Turso capture
retains schema, counts and digests. Neither command sends alerts.

```sh
umask 077
output_dir="$HOME/.cache/junkyard-index/rewrite-oracles"
install -d -m 700 "$output_dir"
stamp=$(date -u +%Y%m%dT%H%M%SZ)
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-algolia.ts "$output_dir/algolia-$stamp.json"
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-turso.ts "$output_dir/turso-$stamp.json"
```

## Search replay

The collector reads up to 1,000 entries per call. It starts at the newest
entry by default. Pass a zero-based offset after the output filename to read
an older window. This command captures the next 1,000 entries.

```sh
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-algolia.ts "$output_dir/algolia-$stamp-1000.json" 1000
```

Advance by the number of entries returned until a window is empty. New
traffic can shift offsets between calls. Check for overlap by timestamp and
signature before summing windows or replaying a combined capture.

Every entry has a disposition. A replayable entry has a complete
successful search request and an observed outer request hit count. Multi-search
requests can contain several index queries. Compare their per-query results
only when the response body includes those results. Keep truncated requests in
the coverage denominator. Capture full requests and answers from real traffic
to cover those shapes. Algolia's logged processing time excludes network latency.

## Turso checksums

Each table scan uses one SELECT and one read snapshot. Counts and hashes
therefore describe the same rows within the table. The manifest records a start
and end time per table. Final user-data reconciliation requires a write fence
across tables during cutover.

Order columns by their schema position and rows by the declared primary key.
For keyless tables, order by all columns. SQLite encodes each row with
`json_array`. Encode blobs as objects containing uppercase hexadecimal and
real values as objects containing the output of SQLite's `printf('%!.26g', value)`.
Hash each UTF-8 row with SHA-256, concatenate the binary digests in row
order and hash the result with SHA-256. An empty table hashes the empty byte
sequence. A truncated stream invalidates the capture.

The first two production captures returned matching digests for all 39 tables.
The archived `vehicle_change` export contained 3,164,343 ordered JSON rows.
Decompressing and hashing the exported rows reproduced the table checksum
`cf83b3f7473cc28a03559f177d13dd6e3ddb681eb7f7c2a651e64ff80590696a`.

## Seed parallel inventory

Capture the two inventory relations in one SQLite snapshot. The NDJSON contains
yard contact information and belongs in the private capture directory. Coordinate
strings retain the source binary64 precision.

```sh
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-inventory.ts "$output_dir/inventory-$stamp.ndjson"
```

Pass the printed SHA-256 to the seed command. The private environment file supplies
the candidate migration role through `PG_MIGRATION_URL`.

```sh
bun --env-file="$candidate_database_env" edge/apps/hosted/cloud/src/migrate.ts
bun --env-file="$candidate_database_env" edge/apps/hosted/cloud/src/seed-inventory.ts "$output_dir/inventory-$stamp.ndjson" "$snapshot_sha256"
```

The seed transaction locks the inventory tables, imports the snapshot in batches,
then reads both tables back in primary-key order. It compares row counts and
SHA-256 digests over every column before committing the receipt. A retry with the
same checksum returns the previous-load status. Independent crawler parity starts
with subsequent accepted runs.

### Reconcile a private inventory rehearsal

When the private candidate needs a newer production inventory for an oracle
replay, capture both inventory tables with the command above. Keep the
previous checksum-verified capture as the recovery source. Use the original
capture receipt and the new receipt to identify the revision transition.

```sh
cd edge/apps/hosted/cloud
bun --env-file="$candidate_database_env" src/migrate.ts
bun --env-file="$candidate_database_env" src/reconcile-inventory.ts \
  "$previous_capture" "$previous_sha256" "$new_capture" "$new_sha256"
```

The transaction checks revision ancestry and reads the current inventory back
against the previous file. It stages the new snapshot in temporary Postgres
tables, applies changes by primary key, reprojects affected cards and rebuilds
facet counts. A yard name, city or operator change reprojects its vehicles. A
VIN move updates its yard reference. The final read-back checks every field in
both inventory tables before committing the inventory, index and revision.
Repeating the same transition verifies the stored inventory. The original
seed receipt stays available. A different parent or a previously applied
ancestor cannot start a new revision.

Run the transactional checks with an unprivileged local Postgres server.

```sh
cd edge
bun run --cwd apps/hosted/cloud check:reconciliation
```

The fixture exercises changed yard names, moved and removed VINs, new cards,
facet counts and retries. An unknown captured column survives in the expected
digest but Postgres discards it. The resulting read-back failure tests rollback
after the inventory and search writes. All temporary tables and the test
cluster are removed.

On November 30 the first reconciliation moved the private inventory from
495,312 to 490,128 VINs. The captures differed on 618 additions, 5,802
departures and 14,594 modified vehicle rows. Only the update timestamp changed
on 399 yards. PlanetScale rebuilt 9,455 search cards and the facet counts.
Read-back verified 455 yard rows, 490,128 vehicle rows and their full-table
digests. The index and facet total each contained 490,128 vehicles. An
identical retry verified the stored inventory. After VACUUM and ANALYZE,
all 400 active yards had the same live count as the raw Turso capture,
covering 482,487 live VINs. These measurements cover the inventory rehearsal.
The daily independent-crawl gate still requires three accepted runs per provider.

Replaying the same 40 requests on the refreshed roster yielded zero indexed
versus brute-force count or membership differences and zero ordered-ID
differences on the eight complete recorded answers. All 30 buyer-grant checks
passed. Against historical Algolia logs, 23 counts and 16 first hits differed.
Of the 40 totals, 19 changed between the two inventory revisions while their
recorded Algolia counts stayed fixed. Ten moved from a matching count to a
different count, and two moved into agreement. The historic search gate
remains open.

Cloudflare Workers Observability counted all 40 search invocations in each
isolated timing window. Wall-time p95 was 178 ms and 163 ms. CPU p95 was 59 ms
and 31 ms. Both wall times met the earlier 221 ms reference and the current
246 ms Algolia processing p95 across 256 successful November 30 requests.
The raw log capture still contained 959 incomplete requests, so the real
1x, 10x and 50x load gate is outstanding.

## Compare vehicle projections

Run the candidate projector on the captured raw vehicles and their yard metadata.
The judge joins by source and code, pairs outputs by object ID, and compares all
fields, including array order and nested objects. A missing, extra, or duplicate
record fails the comparison. The command reports counts without logging records.

```sh
bun edge/packages/oracles/src/judge-projection.ts "$projector_golden_master"
```

The November 30 capture contained 436 vehicles from 92 sources. The judge
compared 17,876 fields with zero differences, zero missing records and zero
unexpected records. This comparison covers the projection supplied to the index.
Query ranking, facets, pagination and service latency have separate judges.

## Compare public responses

Capture fresh response bodies from both origins on the same inventory
snapshot. The collector issues one anonymous GET per route, saves each body
and Location header, and leaves redirects unfollowed. It identifies itself as
a crawler so the search page serves its crawler response. It executes no page
scripts. Each run prints the private directory containing its manifest.

```sh
bun edge/packages/oracles/src/capture-public-pages.ts https://junkyardindex.com "$output_dir"
bun edge/packages/oracles/src/capture-public-pages.ts "$candidate_origin" "$output_dir"
bun edge/packages/oracles/src/judge-public-pages.ts "$production_capture" "$candidate_capture"
```

The fixed corpus covers directories, state and yard pages, yard pagination,
yard makes and models, chains, makes and models, static pages, anonymous
account redirects, plain and filtered search, legacy redirects, a missing page,
robots.txt and all five sitemaps. Verify the expected production status of
each fixture if its underlying yard or model moves.

The judge checks each decompressed body's SHA-256 and extracts canonical links,
crawler directives and JSON-LD from HTML. Sitemap comparisons count URLs
missing, added and changed, including lastmod, priority and changefreq. Entry
order in an XML sitemap is immaterial. A missing path or a difference in
status, redirect target, robots.txt or extracted fields produces a nonzero
exit. Use the retained bodies to investigate each difference. Browser QA
still needs to verify the visible map, carousel, infinite scroll and other
interactive behavior.

The November 30 capture at 15:15 UTC contained 40 responses, 22 canonical
links, 13 JSON-LD scripts, 53 crawler meta directives and 11,020 sitemap
entries. A loopback replay of the archived responses yielded zero differences.
Removing the pricing sitemap entry and changing the old directory redirect
from 308 to 307 produced one missing sitemap URL and one status difference.
This verifies the judge. The public-page gate requires a comparison against
the deployed candidate.

### Private Astro Worker

The parallel Marketing Worker serves the Astro build from Cloudflare's ASSETS
binding. Alchemy builds it from `edge/apps/marketing` using the named project
profile. Set `PARALLEL_MARKETING_URL` to the stage's Marketing Worker URL and
load `PARALLEL_ORACLE_KEY` from the private parallel environment. The capture
command sends this credential only in parallel mode. The site still handles
the request as an anonymous visitor.

```sh
bun --env-file="$parallel_env" edge/packages/oracles/src/capture-public-pages.ts --parallel "$output_dir"
```

At 15:32 UTC on November 30, four routes matched the production archive in
status, redirect destination and extracted metadata. The deployed robots.txt
and root sitemap also matched the production bodies byte for byte. The nine
root sitemap entries keep their frequencies and priorities. The Worker serves
the project's existing SVG favicon, PNG icons and social-preview artwork.
All four image responses matched the production files byte for byte.

The two legacy directory redirects have different query behavior. `/yards`
keeps the query when redirecting to `/junkyards`. `/home` drops it when
redirecting to `/`. The first trailing-slash probes after deployment included
404 responses. After Cloudflare reported the latest version at 100% traffic,
three passes across eight routes returned all 24 expected 308 responses.

The final Marketing upload was 242,187 bytes and Cloudflare reported 36 ms
startup. CI builds the actual Worker modules with Alchemy and checks their
total size against Executor's 1,000,000-byte marketing budget. Vite runs in
the deploy process and is excluded from Worker uploads. The same deployment
reported 460.27 KB and 67 ms for the private API, and 324.71 KB and 48 ms for
the crawl collector. The authenticated database readiness check returned 204.
Replaying an existing immutable crawl report returned 204.

The candidate returned 404 for the other 36 requests in the 40-route corpus,
including the missing-page fixture. Public HTML pages, the inventory sitemaps
and the interactive app still need their deployed comparisons.

### Astro legal pages

At 16:54 UTC on November 30, the production and private Worker captures
returned 200 for both `/privacy` and `/terms`. The judge reads the policy
headings, paragraphs, list items and link destinations from each archived
body. Privacy matched on 73 blocks and 24 content and navigation links.
Terms matched on 52 blocks and 26 links. Both titles, descriptions,
canonicals, directives and JSON-LD comparisons passed. An additional check
matched all 24 content-bearing metadata fields per page, excluding the
framework's build marker. Tests change a heading level, contact destination
and word boundary independently. Each change produces a policy difference.

Chromium loaded the deployed pages as an anonymous reader at 375 and 1280
CSS pixels. All four comparisons matched the main content dimensions,
sign-in return path and keyboard skip-link focus. Neither origin overflowed
horizontally. Three 820-pixel-high viewport screenshots matched pixel for
pixel. The desktop terms screenshot differed on six pixels at the period
after the first Privacy Policy link. Production scrolls the mobile navigation
row away below a sticky brand row, as shipped in legacy commit `94b51437`.

The legal pages cover anonymous visitors. Signed-in account controls and
footer click analytics still require their integrations. The Worker upload
was 242,251 bytes, with 77 ms startup. The scoped deployment updated the
Marketing Worker and Site build at zero additional fixed monthly cost.

The full archive judge still exits nonzero. Six of 40 routes matched. The
remaining 34 had 120 field differences, including 33 incorrect statuses
and 11,011 missing entries in four inventory sitemaps. Run the same judge
against fresh archives as those routes are ported.

### Inventory-backed cars sitemap

The cars sitemap reads one Postgres projection through the Marketing Worker's
binding to the API Worker and its Hyperdrive connection. Cloudflare serves
GET and HEAD at the public path on the private stage. The production Vercel
deployment continues to serve buyers.

Bootstrap the projection from the published inventory snapshot, owner
visibility controls and accepted source publications in a single Turso
SELECT. Keep the capture private. Run the candidate migrations before seeding.

```sh
bun --env-file="$turso_env" edge/packages/oracles/src/capture-car-catalog.ts "$catalog_capture"
cd edge/apps/hosted/cloud
bun --env-file="$candidate_database_env" src/migrate.ts
bun --env-file="$candidate_database_env" src/seed-car-catalog.ts "$catalog_capture" "$capture_sha256"
```

The seed derives URLs independently from the stored Turso counts and live VINs
in the parallel database. It requires identical membership, then publishes
the snapshot's URLs and accepted publication date atomically. It verifies the
stored values and accepts an identical retry. The initial VIN seed predates
this catalog snapshot. A future accepted parallel publication must refresh the
catalog and its date together.

At 17:00 UTC on November 30, checkpoint 1981 had 30,548 production count
groups and the parallel VIN roster had 30,561. Both produced the same 1,010
URLs. The publication date in Turso and the deployed XML was
`2026-11-30T14:59:46.239Z`. The archive judge found zero missing, extra or
changed entries for this sitemap. All 40 search replay response hashes still
matched the previous deployment, and the buyer judge passed all 30 checks.

The full public-page comparison matched 7 of 40 routes. It still recorded
115 field differences across 33 routes, including 10,001 missing entries in
the yard, chain and yard-make sitemaps. Cloudflare reported 66 ms startup for
Marketing and 117 ms for the API. The deployment and additional table added
$0/month in fixed charges.

### Yard, region and chain sitemaps

The directory capture reads the yard inventory rollup, departed yards, yard
metadata, make counts from the stored v4 projection, and accepted source
publications from one Turso snapshot. Keep that capture private. Bootstrap
the candidate with the raw per-yard publication and departure facts. Derive
the live yard roster, yard metadata and make counts independently from the
PlanetScale inventory. Refuse the transaction if any requested map differs in
membership, dates or duplicate URLs. An identical repeat verifies the stored
JSON and checkpoint.

```sh
bun --env-file="$turso_env" edge/packages/oracles/src/capture-directory.ts "$directory_capture"
cd edge/apps/hosted/cloud
bun --env-file="$candidate_database_env" src/migrate.ts
bun --env-file="$candidate_database_env" src/seed-directory.ts "$directory_capture" "$capture_sha256" hubs chains
```

On November 30, checkpoint 1981 contained 400 live yards and 13,834 raw
yard-make groups. Both live yard rosters matched. Cloudflare returned all
447 yard and region URLs and all 29 chain URLs with the same publication dates
as Vercel, including omissions where the date was unknown. The existing cars
sitemap still matched all 1,010 URLs and dates. The full judge matched 9 of 40
routes and recorded 105 field differences, including 30 incorrect statuses.

The production projection generated all 9,525 yard-make URLs. The candidate
generated the same number with four missing and four extra. The table records
all eight differences at the five-vehicle inclusion threshold.

| Yard and make | Production rollup | Parallel VINs |
| --- | ---: | ---: |
| Largo, Scion | 5 | 4 |
| Pasco, Infiniti | 5 | 4 |
| Rialto, Mini | 5 | 4 |
| Rialto, Subaru | 6 | 4 |
| Worcester, Hyundai | 4 | 5 |
| Delton, GMC | 3 | 5 |
| Mount Joy, Kia | 4 | 5 |
| Hawkins Point, Freightliner | 4 | 5 |

Requesting all three maps failed and left the candidate table empty. Publishing
the two passing maps then succeeded twice. The private Worker still returns
404 for the yard-make sitemap. Reconcile the older VIN roster with a newer
accepted inventory publication before publishing that map. All three
directory maps need refreshing from independently accepted parallel crawls.

Cloudflare measured 56 ms startup and a 251.09 KB upload for Marketing, and
131 ms and 472.76 KB for the API. All 40 recorded search response hashes
matched the prior deployment, and all 30 buyer-grant checks passed.
Incremental fixed monthly cost was $0 for Cloudflare and $0 for PlanetScale.

After the full inventory reconciliation, all 9,525 yard-make entries passed
the checkpoint 1981 membership and date comparison. All eight previously
divergent threshold cases matched. The production and deployed Worker XML
judges matched all 11,020 entries across the five sitemaps. HEAD returned
200 with an empty body and the trailing slash redirected with 308, preserving
the query string. The public gate matched 10 of 40 routes, with 100 field
differences and 29 incorrect statuses. Marketing uploaded at 251.14 KB and
started in 41 ms. The API uploaded at 472.81 KB and started in 161 ms.
Incremental fixed monthly cost on both services was $0.

### Missing public pages

The November 30 candidate archive matched production on the missing-page
fixture, including HTTP 404, one noindex directive, the page title,
description, three main text blocks and 25 navigation or recovery links.
The nested missing URL also returned the recovery page. Its HEAD response
returned 404 with zero body bytes. Removing a trailing slash preserved the
query in the 308 redirect. An unauthenticated request to the private Worker
returned 401. The first probes after upload saw two old responses before
the deployed fixture and redirect matched production.

Chromium measured the two recovery links at 202 by 36 and 162 by 36 CSS
pixels on both sites at viewport widths of 390 and 1,280 pixels. The links
matched in destination, font size, corner radius and foreground and
background colors in light and dark mode. The candidate sign-in link
retained the nested missing URL and its query string.

The full judge matched 11 of 40 routes. It exited 1 with 99 differing
fields, including 29 incorrect statuses. All five sitemaps still matched.
Cloudflare reported 39 ms startup and a 251.22 KB Marketing upload.
Incremental fixed monthly cost was $0 on Cloudflare and PlanetScale.

#### Compare missing make pages after hydration

The legacy server can return an HTML error shell with the recovery page embedded in a React Server Components payload. For each affected URL, compare status, raw title, canonical and robots first. Replay the archived HTML in a browser with the static assets from the exact Vercel deployment named by the HTML. Serve only that deployment's static assets and the captured document. Compare the mounted heading, copy, navigation and link destinations with the Astro response. Keep the raw comparison in the gate report.

On November 30, the unknown make, encoded slash in a make and encoded space in a make all returned 404 with the same raw title, description, noindex and absent canonical. Each legacy body had zero main blocks and zero navigation or recovery links before hydration. Desktop Chromium and phone WebKit both recovered three blocks and 25 links on all three archived URLs. All labels and destinations matched the Astro HTML, including the two recovery actions. The legacy client replaced the title with “Junkyard Index” and added a generic index/follow directive alongside noindex. Astro keeps the descriptive missing-page title and its single noindex. The mounted comparison explains these three body differences for this capture.

### Legacy inventory links

Old `/inventory/{slug}` links use the decimal yard code after the last
hyphen. The hub publication stores the active Pick Your Part code map at
the same checkpoint as the directory. Repeating the bootstrap at checkpoint
1981 matched the same 60 destinations. The private API reads the map through
Hyperdrive. A published map with an unknown code returns 404. An absent
publication returns 503.

Append `--inventory-links "$directory_capture"` to both public capture
commands to include the legacy yard paths extracted from the raw inventory
URLs. Each capture requests these paths only on its selected project origin.
Run the standard public archive judge on the two resulting directories.

On November 30, all 60 captured yard links redirected to distinct matching
destinations. Of the extended capture's 100 routes, 72 matched. The original
40-route corpus matched 12. All five sitemaps matched. The full judge exited
1 with 96 field differences and 28 incorrect statuses.

A separate 70-request comparison included alternate labels, query strings,
encoded separators and digits, leading zeros, unknown codes, another
provider's code, a nested path and a trailing slash. The first two candidate
captures observed five distinct yard links return 404. After both Worker
deployments reported 100% traffic, all 70 statuses and destinations matched
on repeat. Four missing-code HTML bodies still differed. Astro serves the
recovery text and links in HTML. Next renders these in the browser. Chromium
observed the same heading and two recovery links for the unknown code.
Four HEAD probes matched, including zero body bytes and HTTP 500 for invalid
UTF-8. The private Worker returned 401 without a credential and 405 for POST.

Cloudflare reported 44 ms startup and a 251.44 KB Marketing upload. The API
started in 83 ms with a 474.23 KB upload. Incremental fixed monthly cost
was $0 on Cloudflare and PlanetScale.

## Paid alert matching

Run the preview judge on the private projector and alert fixture. It rebuilds the
candidate cards from raw yard and vehicle rows in capture order. It checks the
eligible count, each ordered preview field, and the recorded notification
matches against the preview schema.

```sh
bun edge/packages/oracles/src/judge-alert-previews.ts "$projector_golden_master"
```

The November 30 fixture had 436 projected vehicles, 400 eligible matches, and
10 matching ordered previews. All 240 stored email and Discord matches decoded,
including their 582 previews. Independent mutations to the count, order, and a
preview field each failed the judge.

For the indexed window check, set CANDIDATE_SEARCH_ORIGIN to the parallel API
URL in Alchemy state. Supply the private parallel environment and database role.

```sh
bun --env-file="$parallel_env" --env-file="$candidate_database_env" edge/packages/oracles/src/judge-alert-windows.ts "$projector_golden_master"
```

The latest nonmissing arrival in the seeded inventory anchors four checks.
The raw inventory scan and deployed Worker both returned 482,398 for the
initial window, nine for the last second, zero for a second already checked,
and zero when hiding that second's publishing source. The five distinct
recorded criteria returned 35 previews on the seeded inventory. Historical
window counts still require the inventory and lower bound at each publication.

All five currently enabled saved searches passed the request schema. Ten of
the 12 disabled searches used query syntax beyond the private replay's scope.
Unsupported requests return HTTP 400. Delivery and cursor updates remain on
Vercel. The deployed private API measured 465.98 KB with 138 ms startup.

## DNS delegation

On November 30 the .com registry delegated to ashton.ns.cloudflare.com and
poppy.ns.cloudflare.com. Both nameservers matched all 16 saved TXT, MX, CAA
and CNAME records. Both returned cname.vercel-dns-016.com for the wildcard.
The apex resolved to Vercel and the production robots response returned HTTP
200 with Vercel's server and request ID headers.

### Published make inventory

The cars catalog bootstrap groups the parallel database's live vehicles by
source, make and model. It applies the catalog's source visibility and
publishes the buyer-facing make rows alongside the existing sitemap in one
transaction. A repeated seed verifies the stored projection. The Marketing
build reads that projection once using the project database's runtime role.
Alchemy includes the public rows in the Astro build input hash. An accepted
inventory publication must refresh both projections and rebuild Marketing
before the new counts reach buyers.

On November 30 the deployed Astro page and the production HTML contained
the same 66 common and 35 rare makes. All 101 names, counts, links, group
assignments and positions matched. The raw document judge matched the text,
navigation, canonical, robot directives and breadcrumb graph. A GET and a
HEAD both returned 200. The trailing-slash request with a query returned 308
and retained the query. Marketing uploaded at 251.44 KB and started in 43 ms.

The 100-route comparison passed 73 routes. The 27 outstanding routes had
92 field differences, including 27 status differences. The comparison exited
1. Adding the make board costs $0/month in fixed Cloudflare and PlanetScale
charges. The build reads one projection row per declaration. Independent
daily publication and measured full-site usage remain open.

### Chain directory and yard lists

Capture the chain inputs with `capture:chains` in the oracle package. It
reads the live yard summaries, metadata, last live check per yard, source
publication dates and visibility in a single Turso statement. Supply the
private file and its SHA-256 to `seed:chain-pages` in the hosted cloud app
after migrating the candidate. Publication verifies the counts against the
parallel VIN roster, builds the pages with PlanetScale yard metadata, and
checks membership against the stored chain sitemap. A changed or incomplete
bootstrap rolls back. The Astro build receives the public rows from the
database. Accepted daily ingestion must refresh the projection and rebuild
Marketing.

On November 30 the two databases agreed on the counts for 400 live yards.
The repeated publication produced the same 29 chains and 242 memberships.
Both deployed archives matched for the chain directory and all 29 detail
pages, including status, canonical, directives, JSON-LD, ordered yard links,
counts, freshness labels and state disclosures. Chromium rendered the LKQ
Pick Your Part page at 375 and 1280 pixels with matching column widths and
17 state disclosures. Clicking a state revealed a yard link. Enter closed it
on both sites. The remaining chains received HTML comparisons.

Add `--chain-links <production archive>` to the public page capture to
include every destination in its verified chain sitemap. It can be combined
with `--inventory-links <yard capture>`. The November 30 gate compared 128
routes. It passed 103 and exited 1 with 84 differing fields across 25 routes.
All 25 had status differences. The redeployed API passed all 30 buyer access
cases. Cloudflare reported 42 ms startup for Marketing and 77 ms for the
API. Incremental fixed cost is $0/month for Cloudflare and PlanetScale.

### Reconcile weekly state arrivals across publication times

Every production state page reads one shared, cached weekly-count map. Ingestion invalidates its cache tag. Look up a Vercel state request that revalidated after invalidation, and retain its timestamp and the cache headers on the archived state bodies. The HTTP date on a later cache hit can differ from the reference time used for the count.

Scan the verified raw inventory export at both the revalidation request time and the candidate publication timestamp. Exclude missing vehicles and hidden or retired sources. For each eligible vehicle, prefer its valid yard date and fall back to its observed arrival. Count it in its state when that date falls within the closed seven-day window. Keep the identities and dates of vehicles that enter or leave between the two windows in the private receipt. Compare every state total with its respective archived HTML.

On November 30 a Wisconsin request revalidated after tag invalidation at 16:12:21.356 UTC. All 48 production state pages were cache hits. The candidate directory publication used 18:14:40.572 UTC. Scanning the same 490,128 raw vehicle rows at those two times reproduced 48 of 48 state counts for each archive. The weekly total fell from 20,371 to 20,173. Exactly 198 vehicles aged out, all by their yard-supplied dates, and zero entered. The individual decreases were 154 in California, 27 in Ohio, 5 each in Colorado and Illinois, 4 in Texas, 2 in Arizona and 1 in Utah. Deliberately changing a count or removing one vehicle from the reconciliation failed verification. This accounts for the seven weekly label differences on this capture. Repeat the reconciliation on new data when the publication changes.

### Advance state pages after an accepted inventory publication

Run `seed:region-pages` in the hosted cloud workspace with the verified directory facts file and its SHA-256. The hubs document stores the input's timestamp and digest beside the region pages so an exact retry remains idempotent. On a database with region pages from before the receipt existed, first replay the original file identified by `inventory.yard_page_publication.facts_sha256` and `captured_at`. Its projected pages must match the stored document. Complete the yard-page bootstrap against the original directory file if that receipt has not yet been installed.

For each later publication, use the new verified directory file and digest after its hubs sitemap membership and inventory are ready. The publisher locks the directory before reading one repeatable-read source snapshot. A later capture can update the weekly totals and yard listing together. An older capture, different inputs at the same time, or disagreement with the source snapshot fails before replacing the prior document. Run the Marketing build and the public-route judge on the accepted publication. Confirm the scheduled ingestion workflow performs these steps before counting a live provider day.

Run `bun run check:region-publication` from `edge/apps/hosted/cloud` to exercise original-receipt adoption, daily rollovers, concurrent retries and timestamp conflicts against disposable Postgres. Added fixed monthly cost is $0 for PlanetScale and Cloudflare. Newer accepted publications still require a site rebuild.

## Compare yard inventory lists

From the edge oracle workspace, run `bun --env-file="$database_env" src/judge-yard-listings.ts "$production_archive" "$directory_capture"`. The judge verifies the archive's body digests, resolves its five yard inventory routes against the captured directory and the parallel make catalog, and reads the matching PlanetScale vehicles in one read-only snapshot. It compares totals, every displayed VIN, every JSON-LD item name and every list position. A model at one yard displays its entire list on one page.

On November 30 the five routes displayed 801 VINs. The two Calgary pages showed 100 vehicles each from 1,007. The Shreveport Ford page showed 25 of 25. The second Houston Ford page showed 100 of 275. The Booneville Ford F-150 page showed all 476. Each VIN, displayed name, position and total matched the production response. This measures the inventory lists. HTTP routing, page content and deployment have separate checks.

The parallel yard bootstrap matched 400 physical yards and published 399 public contexts. A second import verified the same publication. Run `check:yard-context` in the hosted cloud workspace against disposable Postgres to check rollback when source, contact, publication time or existing receipt differs.

On November 30 all five deployed yard routes matched the archived page status, canonical, directives, JSON-LD and main text. All 1,771 ordered links, 797 photo configurations and 819 headings matched. WebKit on an emulated iPhone 13 and Chromium at 1280 pixels displayed all 801 rows, both map links and the Calgary pagination. Listing tap targets measured at least 44 pixels. External images were blocked in these browser runs. Each authenticated HEAD returned the same 200 status, content type and cache control as GET, with zero response bytes. Anonymous yard access returned 401.

The full archive matched 340 of 367 routes. The judge exited 1 with 62 field differences across 27 other routes. The accepted API upload measured 765.63 KiB with 86 ms startup. Marketing measured 261.62 KiB with 38 ms startup. The build check parses JavaScript in both Alchemy artifacts after a previous API upload exposed untransformed JSX. Cloudflare and PlanetScale each add $0/month in fixed charges for these pages. Independent daily inventory publication, widest-yard performance and site-wide load remain unverified.

## Check shared search links

From the rewrite worktree, run `bash scripts/rewrite/search-url-golden.sh "$production_archive" "$private_golden"` with a new output filename outside Git. The capture verifies each response digest, extracts search destinations from production HTML and runs the pinned production codec on them. Run `bun run --cwd edge/packages/oracles judge:search-urls "$private_golden"` to compare the parsed filters, canonical URL bytes and filters after a TanStack Router query-string round trip. Run `bash scripts/rewrite/check-search-url-cases.sh` to compare both implementations on seeded combinations of valid, legacy, repeated and malformed parameters.

On November 30, 915 links from 238 successful production pages supplied 195 distinct search URLs. All 195 matched. Changing one expected canonical URL caused the judge to exit 1. All 10,000 generated cases matched. TanStack Router owns navigation and browser history. The server-side nuqs codecs preserve the existing links' value types and encoding. Browser navigation and the vehicles displayed for each search need their own comparisons.

## Refresh guest source visibility

During the parallel run, Vercel owns admin changes. Refresh the source settings after each owner hide or show and before each daily comparison. The compact capture reads the owner flags and the last 14 days of indexed publication history in one Turso snapshot. It does not scan the vehicle table. The grant capture reads the public anonymous search-key endpoint and retains only its signed restrictions.

Run these commands from the rewrite worktree. Each capture requires a new private filename.

```sh
capture_dir=/home/augie/.cache/junkyard-index/rewrite-oracles
database_env=/home/augie/.cache/junkyard-index/rewrite-deploy/database.env
stamp=$(date -u +%Y%m%dT%H%M%SZ)
facts="$capture_dir/search-visibility-$stamp.json"
grant="$capture_dir/guest-grant-$stamp.json"
bun --env-file=/home/augie/dev/junkyard-index/.env edge/packages/oracles/src/capture-search-visibility.ts "$facts"
bun edge/packages/oracles/src/capture-buyer-grant.ts "$grant"
bun --env-file="$database_env" edge/apps/hosted/cloud/src/seed-search-visibility.ts "$facts" "$grant"
bun --env-file="$database_env" edge/apps/hosted/cloud/scripts/verify-search-visibility.ts "$grant"
```

Migration 17 creates `inventory.search_visibility`. Its November 30 bootstrap uses `yard-directory-20261130-first.json` for source facts and `search-grant-nov30-1453.json` for the independent grant. New seeds require evidence less than 24 hours old and reject conflicting or older publications. This matches the production source-control reader's daily cache refresh interval. Stored owner hides persist across subsequent days. Search evaluates automatic hiding against the newest accepted publication for each source, including parallel publications.

At cutover, apply the final owner settings before enabling new admin writes. Retire the Turso refresh at the ownership switch. The Postgres admin action must update the durable owner-hidden set and its audit entry in one transaction, including on undo. Daily publication timestamps continue to drive the automatic hide rule. Admin write migration and its rollback journal need verification before cutover.

## Compare model inventory

Run `capture:model-history` in the edge oracle workspace with the read-only Turso credentials and a new private filename. The primary-key scan stops at 6,501 rows. A population above 6,500 fails the capture. The November 30 scan returned 6,382 rows. Its digest differed from the earlier same-day table checksum at the same row count. Use the receipt for the capture being replayed.

Run `bash scripts/rewrite/check-model-routes.sh "$directory_capture" "$make_capture" "$model_history"` from the rewrite worktree. The pinned production implementation resolves live model identities and reads the captured redirect rows from an in-memory libSQL database. The candidate matched 9,780 cases, including 8,339 live model URLs, 1,440 retired URLs and an unknown URL.

The hosted cloud workspace publishes model pages with `seed:model-pages "$directory_capture" "$directory_sha" "$model_history" "$history_sha"` after migrating and publishing the make catalog and yard contexts. Pair the directory file with the yard-context receipt. Read the required SHA-256 and millisecond timestamp with `SELECT facts_sha256, captured_at FROM inventory.yard_page_publication WHERE singleton`. The November 30 stage receipt binds `state-directory-3POz5iaC/facts.json`, SHA-256 `8544108fb1a02fe27b8f81f489c0d272e684a3b5f7bab75b91ce681c2fc43f02`, captured at `1796062480572`. The disposable bootstrap bound its own chain-directory capture. The seed streams the parallel vehicle roster in a transaction, verifies each model against the make catalog and publishes its ranked arrivals, yard counts and history. Run `check:model-catalog` using disposable PostgreSQL to confirm that an identical retry succeeds and a conflicting inventory leaves the previous publication intact. Accepted daily ingestion must refresh the make and yard projections, publish the model catalog and rebuild Marketing.

Run `judge:model-assets "$production_archive" "$astro_dist"` in the oracle workspace. The archived Ford F-150 response contained 13,227 vehicles across 361 yards. The Astro page matched the status-independent metadata, ordered JSON-LD, all 24 selected VINs and photos, 532 text blocks, 485 link labels and destinations, and 45 state disclosures. Changing the alert-plan link label caused the judge to fail. A local Chromium desktop and iPhone WebKit replay opened and closed the disclosures and measured a 44-pixel yard listing link. The capture contains one complete model document. Redirect statuses, deployed assets and site-wide Lighthouse have separate checks. Incremental fixed cost is $0/month on Cloudflare and $0/month on PlanetScale.

The November 30 disposable Postgres bootstrap independently verified 455 yards and 490,128 inventory rows. Two identical publications produced 3,435 model pages. With one live F-150 marked missing, the publisher rejected the count change and the stored catalog stayed byte-identical. The complete model build produced 3,435 documents, 3,435 alias heads and a 382,370-byte route index, totaling 247,746,321 bytes. The largest model document was 355,329 bytes. All 6,870 heads had the expected canonical and indexing directives. There were 944 indexable models and 2,491 with the legacy noindex directive. Every one of the 31,352 JSON-LD arrival positions matched the published projection.

### Measure Bristol origin request spacing

Run `summarize:crawl-reports` on the verified Vercel and Cloudflare R2 exports. For each UTC dispatch day, `bristolPacing` counts actual sends to alshnedauto.com and shows the minimum interval from one completed transfer to the next send within that day. Negative intervals indicate overlap. Missing transfer completions and old aggregate rows count toward origin traffic and leave the interval unknown. The upload window flag describes the export's bounds. Before accepting a day, reconcile all scheduled and retried chunks with Vercel run and dispatch logs, check evidence delivery failures, and include uploads after midnight. Compare the cross-midnight interval directly from the last and first timed rows. No observed day earns independent crawl credit through this measurement alone.

## Compare pricing plans

The public archive judge compares the ordered plan cards and controls on
`/pricing`, including prices, billing disclosures, feature lists, CTA labels,
destinations, disabled states and selected interval. Next streams the cards
outside the main element. The judge reads the plan articles independently
of that placement.

On November 30 the digest-verified production document and the local
Astro build matched on all three plans, 14 listed benefits, both interval
controls, page metadata and navigation. Changing the Lite monthly
equivalent or removing the Discord benefit failed the comparison.
Desktop Chromium and iPhone WebKit each exercised guest, account and
HTTP 503 viewer responses. All six runs requested the viewer once,
switched billing intervals with pointer and keyboard input, and made
zero off-origin requests. The guest links preserved each sign-up intent
and measured at least 44 pixels high. The desktop displayed three columns,
and the phone displayed one.

The browser supplied the viewer responses locally. Stage viewer integration,
subscription-specific actions, Polar checkout, analytics delivery and
Lighthouse still require checks. Incremental fixed costs are $0/month for
Cloudflare and $0/month for PlanetScale.

### Landing page and yard map

Build Astro with the landing catalog SHA-256 from the matching read-only
PlanetScale inventory snapshot. Run the judge from the edge directory.

```sh
bun packages/oracles/src/judge-landing.ts "$production_archive" apps/marketing/dist
```

The judge verifies the manifest and compressed production responses, reassembles
their streamed React data and compares each field of each ordered yard and recent
arrival against the published Astro islands. It also compares the rendered titles,
canonicals, JSON-LD, headings, ordered links, controls, FAQ and carousel photos in
desktop Chromium and phone-sized WebKit. The guest sign-in link renders before
hydration on Astro. The search field's name allows GET navigation without JavaScript.

Browser interactions use local build assets and intercepted responses. They exercise
the yard directory, share links, zoom, Back and Forward, directions, carousel
playback, reduced motion, FAQ and the home search form. A pass covers the recorded
guest pages. Live Worker HTTP behavior, authenticated navigation, the photo relay
and Lighthouse have separate gates.
