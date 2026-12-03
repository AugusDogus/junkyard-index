# Parts Galore and Army native replay

Each source uses one unfiltered HTML response. Parts Galore uses
`https://parts-galore.com/inventory/` for `PG-DETROIT`, with a 500-vehicle
floor. Army uses `https://armysauto.com/self-service-inventory/` for `lima`,
with a 77-vehicle floor. The private `SingleCatalogDaily` Cloudflare Workflow
reads an ordinary response from R2, independently parses it and publishes the
accepted source and search projection in one Postgres transaction. Valid VINs
on rejected rows preserve prior presence. The publisher has no supplier
transport or schedule and its HTTP handler returns 404.

## Prepare a replay

1. After approval to enroll the ordinary collector, add only the intended
   source to `ORDINARY_PROVIDER_RECEIPT_SOURCES` in Vercel production. The
   collector records the existing request. Wait for the accepted one-page
   source run and published parent run.
2. Read the private winning gzip from under
   `ordinary-provider/v1/<source>/<ordinary-run-id>/0-1/`. Run
   `bun scripts/rewrite/close-single-catalog.ts <source> <ordinary-run-id> <blob-path> <local-gzip> <private-output-dir>`
   from the ordinary receipt branch with a read-only Turso credential.
   The compiler requires one successful physical GET with matching parser
   bytes and binds the accepted predecessor, publication clock, counts and
   VIN membership. A missing or rejected response holds replay.
3. Put the emitted manifest and document at their printed addresses in the
   parallel crawl receipts bucket. Seed the verified previous source
   publication time and accepted source and yard counts before the first run.
   Invoke `SingleCatalogDaily` with `source`, `day`, `legacyRunId`,
   `manifestSha256` and a separate `candidateRunId`. Use instance ID
   `<source>-<day>-<candidateRunId>`. Compare accepted and observed VINs, yard
   counts and the resulting search projection with the ordinary publication.

Build the private Worker from `edge/apps/hosted/cloud` with
`bun run build:single-catalog-publisher <fresh-output-directory>`. The build
prints the Worker and source map digests. The parallel Alchemy stack is
`alchemy.single-catalog.ts`. It uses the existing crawl receipts and
Hyperdrive bindings. Set `JUNKYARD_SINGLE_CATALOG_PUBLISHER_ARTIFACT_DIR` to the
verified output directory's `SingleCatalogPublisher` subdirectory.

## Evidence and enrollment

Ordinary accepted runs from November 29 through December 2, 2026 recorded
1,050 of 1,050 rows for Parts Galore and 207 of 210 for Army every day. Both
reported zero duplicates. The retained December 1 reports show one HTTP 200
for each source. The winning legacy bodies are unavailable. The checked-in
fixtures preserve two Parts Galore donor rows and one Army donor used in
generated test HTML. The isolated publication test extends those fixtures to
the ordinary counts and checks 1,257 accepted inventory and search rows plus
one preserved rejected VIN. Run it with `bun run check:single-catalog` from the
cloud app. The fixture publication and ordinary reports yield zero qualified
native live days.

Any future independent enrollment requires one shared physical dispatch
authority across the legacy and native paths, with one host and yard permit
for the single catalog GET in the ordinary budget. Both publishers need the
same receipt. Drain the old dispatch lane before switching ownership and
hold the day if an earlier attempt is unresolved. Qualify live days against
both accepted publications, per-yard parity and the physical request log.
Current recurring cost change is $0.

## BYOT and iPull-uPull

The existing private SingleCatalogDaily Workflow also accepts `byot` and
`ipullupull`. Both keep the ordinary Vercel source as physical sender during
passive replay. There is no extra supplier request or fixed monthly spend.
Keep their receipt allowlist entries absent until the operator authorizes
an ordinary capture window.

BYOT binds the Location selector to each request, retains exact decoded
UTF-8 bytes, and proves every feed and search in the five-yard sweep. Its
closer follows earlier failed checkpoints when the accepted retry resumed
a validated prefix. The sealed native replay checks the terminal cache,
the original eight-hour sweep budget, every yard floor and the previous
accepted count for each yard. Retired queries are carried from the accepted
predecessor for up to 21 days.

iPull-uPull groups its directory, CSV, four yard pages and all media pages
into one atomic census. An unavailable or changed roster holds replay.
Whole-vehicle status, parts-only row 300, actual stock/VIN/yard photo binding
and duplicate winner ordering follow the ordinary connector. Native
publication tracks excluded raw observations separately from processed
census records.

After a published ordinary attempt, download the winning private gzip
segments under their exact `ordinary-provider/v1/<source>/<run-id>/` keys.
For a resumed BYOT sweep include the failed prefix run's keys beneath the
same download root. Run
`bun scripts/rewrite/close-multi-yard-census.ts <source> <accepted-run-id> <download-root> <private-output-dir>`
with read-only Turso credentials. Upload the sealed manifest and batches to
the existing CrawlReceipts bucket, seed the accepted source and per-yard
baseline, and use an independently reviewed manifest digest when invoking
the existing private Workflow. The instance ID remains
`<source>-<day>-<candidateRunId>`.

The December 2 ordinary reports contain 6,699 BYOT sends, split as 1,339 per
yard plus four unanswered in Beaumont. The 6,695 successful responses span
a 1,417-page earlier run and a 5,278-page accepted suffix. The published
source accepted 5,292 donors. iPull-uPull accepted 3,963 donors from
50 HTTP 200 GETs, of which 46 were shared host controls and four were
yard pages. The original response chains for these runs were unavailable.

The retained BYOT fixture covers 1,338 Waco searches and five arrivals
feeds. The controlled nine-yard database proofs verify BYOT's full
6,695-control replay with synthetic responses for the other four search
directories, and iPull-uPull's four-yard atomic traversal. The latter also
matches the retained CSV and media samples. These results grant zero
qualified live days.

Each ordinary BYOT checkpoint adds at most one private write and readback,
around 105 apiece for a complete day. iPull-uPull adds one atomic private
write and readback, with a 64 MiB parser-byte capture limit. Replay reads
sealed batches of at most 8 MiB. Actual compressed custody traffic and
successful production upload enter the next authorized capture check.
