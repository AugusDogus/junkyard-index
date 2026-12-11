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
