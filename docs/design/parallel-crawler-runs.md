# Parallel crawler runs

The Bristol crawler reads the owner contact, the opening collection, every donor detail in collection order, and a second pass over the collection. It compares opening and closing membership before accepting vehicles. The acceptance result carries rejected records, independent VIN presence and yard metadata. A failed run preserves the last accepted inventory.

Each Cloudflare Workflow run will own its source and date. Its document reader will identify each step by run, ordinal and exact native URL. A completed step will read its immutable R2 response and verify the stored digest. A fresh network step must acquire the shared host and physical-yard permit before issuing one manual-redirect GET and report the outcome to the same authority. A lost or ambiguous dispatch must be reconciled before another send. The parser has no network capability.

The coordinator will publish accepted inventory to the parallel database in one transaction. Replaying archived documents exercises the same traversal and validation. The three-day acceptance gate counts dated, independent live runs only.

## Replay Bristol offline

Use a private directory with an ordered `manifest.json` and a `bodies/<name>.html` file for each complete unredirected HTTP 200 response. Each manifest row records its unique name, native URL, byte length and SHA-256. From the worktree root, run `bash scripts/rewrite/bristol-golden.sh "$archive" "$archive/expected.json"` to generate a new private golden master with the pinned production connector. It preserves the four emitted fields `vehicles`, `yards`, `observedVins` and `accounting`. The November 15 capture used five-document chunks with cursor serialization and validation between calls.

From `edge/packages/oracles`, run `bun run judge:bristol-crawl "$archive"`. The candidate follows the native links in order. The judge reads each corresponding response from disk, verifies its digest, and compares every emitted field with the production output. A missing response, changed closing collection or incorrect expected field fails the replay.

The November 15 archive contained 48 responses totaling 17,388,082 bytes. Both connectors accepted 41 vehicles at one yard and retained 43 observed VINs. They processed 43 donors with two rejected, zero excluded and zero duplicates. Fixed monthly cost for offline replay is $0.

## Cloudflare receipt replay

Alchemy provisions the private Crawler Worker, its BristolCrawl Workflow binding and the CrawlReceipts R2 bucket in the parallel stage. An operator starts a Workflow through the account API with the archive UUID, start time in milliseconds, document count and manifest SHA-256. The Worker has no public route or schedule.

Upload the manifest under `archive/bristol/<uuid>/manifest/<manifest-sha256>` and each raw body under `archive/bristol/<uuid>/<zero-based-ordinal>/<body-sha256>`. Each document step checks its exact URL, length and digest before parsing. Cloudflare stores the parsed owner, collection or donor and its byte count as the step result. The final result contains totals and a digest of the complete vehicle, yard, VIN and accounting output. The database's accepted-run ledger counts independent daily crawls only.

For a recovery rehearsal, withhold the manifest and final closing body. Start a new instance. Restore each missing object after its step records a failed attempt. Once the first 47 documents have succeeded, delete the first archived body before restoring the final one. Verify that the instance completes, that only the affected steps retried, and that the final digest matches the pinned production connector. Delete the instance by its exact ID and remove every object under that rehearsal UUID. Verify absence by instance lookup and a prefix listing.

On November 30, the deployed Workflow completed all 48 document steps. Forty-six succeeded on the first attempt. The missing manifest and closing document each took two attempts. The first document was unavailable during the closing retry. The final digest matched the pinned connector for 41 accepted vehicles, 43 observed VINs, one yard and every accounting field. Cloudflare recorded an 85 ms Worker startup for a 362.36 KB upload. Incremental fixed cost is $0/month on the existing Cloudflare and PlanetScale plans. These two archive rehearsals used metered requests and CPU. Live daily usage remains unmeasured.

## Live Bristol admission

A dated Bristol Workflow reads the same native destinations as the archive replay. Each ordinal first claims an immutable R2 intent containing the literal URL and an attempt UUID. The Cloudflare and Vercel transports use the same PlanetScale admission transaction. The candidate checks the grant lifetime immediately before one manual-redirect fetch. No budget, a lost grant or a completed attempt with a missing receipt stops the send.

The candidate stores the terminal HTTP observation in R2 before closing the ledger attempt. A replay verifies that receipt and repeats the identical completion. A failure after dispatch and before receipt storage leaves the existing attempt charged and requires reconciliation. Successful HTML stays private. Block status, challenge detection and Retry-After reach the shared cooldown. The live run reads the previous inventory count from the parallel database. Scheduling and acceptance depend on the old transport sharing the same scopes and on atomic database publication.

On November 30, the deployed BristolDaily Workflow loaded the 41-vehicle bootstrap baseline. The authority deferred the contact request on three attempts with one immutable intent. R2 contained zero response receipts and the ledger recorded zero charges. The test instance returned HTTP 404 after cleanup and the dated R2 prefix contained zero objects. The deployed Worker uploaded 512.00 KB and started in 88 ms.

An isolated Postgres and loopback HTTP rehearsal replayed the 48 Bristol documents. Losing the completion acknowledgment on document 25 and restarting the traversal reused 25 receipts. The server received 48 GETs in total and the ledger closed 48 charges. All vehicle, yard, VIN and accounting fields matched the pinned production connector. A separate 429 response deferred Vercel for the full 120-second Retry-After interval. The routine CI check exercises the same cross-stack cooldown in a temporary Postgres cluster.

Incremental fixed cost is $0/month for Cloudflare and PlanetScale. The deployed refusal used metered Worker, R2 and database operations. The daily workload and its variable charges remain unmeasured. Bristol has zero independent accepted daily runs.

## Publish a closed census

A live publication uses its source, physical yard, UTC day, start time and closed-census digest. A PostgreSQL transaction verifies the prior publication and reconciles VIN ownership, first sightings, rejected but observed VINs, missing listings and relists. It updates search cards and counts before recording the accepted day. A retry with the same identity and digest returns the existing receipt. A conflicting or older run cannot replace a newer census.

Production first sightings depend on the yard's published baseline. Relists use departures from the previous 30 days. Buyer-facing make, model and trim use the VIN-pattern cache and the production index schema marker. Capture these relations together and verify them in the parallel database before enabling publication.

On November 30, one read-only Turso statement captured 97,491 departures, 55,393 VIN-pattern cache rows, 447 yard baselines and the vehicle index marker at version 12. The parallel PlanetScale bootstrap imported all 153,332 records. A separate connection read them back after commit. The multiset of canonical JSON row hashes matched the private capture for each relation. Repeating the import returned the existing receipt.

Run `bun run seed:publication-history "$history" "$sha256"` in the cloud workspace with the parallel migration connection. The importer checks every inserted value before committing. `bun run check:publication-history` starts a disposable Postgres cluster, injects an unknown field into the last relation and checks that all earlier writes roll back. It also exercises an identical retry and a conflicting capture. Incremental fixed monthly cost is $0 on both services. Independent daily publication remains unverified.

For the Bristol identity oracle, run `bash scripts/rewrite/bristol-identity-golden.sh "$archive/expected.json" "$history" "$sha256" "$golden"`. The pinned production canonicalizer runs against the captured VIN cache in an in-memory SQLite database. Then run `bun run --cwd edge/packages/oracles judge:bristol-identity "$golden"`.

The November 15 census contained 41 distinct VIN patterns with 41 positive decodes in the November 30 cache. The production canonicalizer changed the source make, model or trim for 33 vehicles. The candidate matched all 41 patterns and all 287 published fields, including engine, location, trim and original yard labels. The November 30 Turso inventory retained all 41 VINs with the same 287 fields. The comparison uses the captured cache version. Independent daily publications have their own acceptance ledger.

Bristol's drift guard compares the connector's unique accepted VIN count across runs. A vehicle can remain owned by another provider. The initial baseline therefore comes from the latest successful and accepted Bristol source run whose parent run published inventory. Capture it with `capture:bristol-accepted` in the oracles workspace, then pass the private filename and SHA-256 to `seed:bristol-accepted` in the cloud workspace. A missing bootstrap stops origin admission. After Bristol publishes independently, the newest accepted day supplies the count.

On November 30, the query examined 13 Bristol source runs through the production source covering index and parent run primary key. The latest accepted inventory publication at 07:06:37.209 UTC recorded 41 unique VINs. The independent 17:24 UTC inventory capture also held 41 live Bristol VINs. In disposable Postgres, the same receipt established 41 with one owned vehicle. An identical retry preserved the receipt, a changed receipt failed, and a later independent publication supplied 27. The imported production receipt counts zero days toward the independent crawl gate. Incremental fixed cost is $0/month on the existing Cloudflare and PlanetScale plans.

BristolDaily reads the immutable dated census from R2 and verifies its digest, ownership, VIN membership and accounting. Inside the same Postgres transaction, it rechecks the latest accepted count and records the database commit-claim time for arrivals. Concurrent identical runs return the same receipt. A conflicting run, an older unaccepted day or a crawl predating the bootstrap fails before changing inventory. A later whole-inventory import now refuses to replace independently crawled data.

The inventory transaction maintains search cards and facet counts for affected yards. It records departure evidence on the first missing mark, up to one hourly backstop interval earlier than production, and retains a missing vehicle for the same three-day grace period. Global retired-provider maintenance, refreshed public catalog projections and alert checkpoint coordination still need their own gates.

On November 30 the parallel database verified the source baseline of 41, zero accepted days and zero configured origin scopes. The scoped Crawler Worker deployment uploaded 551.50 KB and started in 76 ms. In disposable Postgres, two simultaneous publications produced one day receipt. A deliberately failed receipt rolled back vehicle and search writes. Two test days left 13 inventory cards and a facet total of 13. Bristol has zero independent live accepted days. The measured old-stack window contained 48 host requests and zero yard labels. Extra origin traffic requires measured capacity under the shared limit. Incremental fixed monthly cost is $0 for both services.
