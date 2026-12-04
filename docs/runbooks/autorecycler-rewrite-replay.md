# AutoRecycler daily census

The source compares eligible additions from the public legacy catalog and 34 registered Ario feeds at one fixed time. Registrations include the physical yard and organization UUIDs. Ario reads grouped 100-rank windows through each original total, then checks an independently received closing window. A changed yard preserves its previous publication. The legacy traversal requires records strictly below the last unique ID and a separate empty response. A failed traversal, ownership check or publication guard leaves all staged vehicles private.

The private Alchemy Crawler checks the current and preceding ingestion day hourly. The day starts at 07:00 UTC. A closed run pointer under `live/autorecycler/<day>/ready.json` identifies the source-run UUID and immutable manifest SHA-256. The Workflow verifies the native requests, digests and timing metadata and stages chunks of up to 1,000 vehicles with a final closure digest. A repeated invocation reuses immutable objects. Shared admission and the candidate database publisher must both be qualified before crediting a live accepted day.

## Historical replay

Use Bun 1.4.4 from the repository root. The AutoRecycler production checkout pinned at the merged #604 revision and the edge workspace require their own frozen dependencies. The optional third argument is a file containing one physical yard code per active AutoRecycler vehicle from the independent inventory export. Keep native bodies, VINs and private production exports outside Git.

```sh
bun scripts/rewrite/autorecycler-replay.mjs .reference/autorecycler-production
```

The November 15 to 17 qualification material yielded 417 retained Ario rank or closing windows across 34 configured yards. The pinned source selected 33 Ario yards and published 32,453 vehicles, rejected 552, counted zero duplicates and excluded 3,432 rows. Santa Maria was stale. The independent two-yard legacy capture published 723 vehicles, rejected 26 and excluded three. The candidate matched all 829,400 values across the 25 fields of the 33,176 ordered vehicles. Sixteen usable VIN observations were protected in the regrouped replay.

Regrouping the retained Ario windows and replaying the scoped legacy fixture exercises the normal daily selection. It uses 41 logical data reads. Repeating the same run reuses all the receipts. A changed physical UUID and a missing final empty legacy page each prevent closure. The legacy fixture covers two known active yards. A complete, unfiltered legacy HTTP capture for the same run was unavailable.

The independent November 30 17:24 UTC active inventory export contained 33,318 vehicles at the same 35 physical yards. Seventeen yards differed by more than 1%. The largest historical-to-November-30 changes were Samson, 283 to 341, Shelby, 1,315 to 1,264, Foss Winston-Salem, 1,343 to 1,295, and Birmingham, 725 to 756. The differently dated captures do not identify which individual arrivals or departures explain these differences.

The November 30 00:00 to 15:00 UTC Vercel traffic report recorded 316 requests at app.autorecycler.io, two at ario.autorecycler.io and 35 at its Supabase host. All 353 lacked a physical yard identifier. It recorded zero unanswered, forbidden, rate-limited or challenged requests. Ario's pinned limit is 48 requests per rolling 3,601 seconds across both hosts, with 2.2 seconds between a response and the next send. The partial traffic report cannot establish per-yard capacity or shared cooldown behavior. Accepted Cloudflare days and measured full before/after host-days are both zero.

## Ordinary Ario pilot

CFC Dallas and Cash-N-Carry Savannah are the two Ario-only pilot yards. The
existing Vercel run remains the single sender for every grouped rank request.
It still reads the full roster and applies the 48-attempt rolling cap,
2,200 ms response pacing, Retry-After and the persisted 24-consecutive-429
stop. The native publisher reads the same committed rank windows from private
archive storage. It has no supplier transport, public route or schedule.

With authorized production capture enabled by `AUTORECYCLER_PASSIVE_CAPTURE`,
the durable Workflow writes a small receipt after each winning `ario-read`
checkpoint and one membership receipt after each pilot yard is staged. The
closing receipt contains each pilot's original parsed opening, continuation and
closing windows plus its directory record. Bootstrap and bundle attempts
contribute wire and cooldown evidence. Capture excludes their bodies, headers
and the Ario session key. Geography fallback metadata from #679 is held
separately and carries no publication authority.

After the ordinary parent publishes an accepted source run, download the
private `ario-ordinary/v1/<ordinary-run-id>/` objects into an access-restricted
directory including its `yard/` subdirectories. Run
`bun scripts/rewrite/close-ario-ordinary.ts <ordinary-run-id> <local-proof-dir> <private-output-dir> --publication-clock`
from the clock-aware ordinary producer with a read-only Turso connection. The
closer seals the original commit claim from the accepted parent ledger. A
legacy manifest can still replay its windows or return its committed receipt.
Reseal it from the original ledger and use a fresh candidate UUID before
starting a new publication. The closer
uses the winning cursor hashes to order all rank checkpoint receipts. It
requires an accepted one-run ledger, both yard hashes, and the original closing
checkpoint. The resulting manifest and checkpoints belong under the same
paths in the parallel crawl receipts bucket. Seed the independently verified
prior AutoRecycler yard counts and existing inventory before the first replay.
Invoke `ArioOrdinaryDaily` with `day`, `runId`, `legacyRunId` and `manifest`.
The instance ID is `ario-<day>-<candidate UUID>`.

The private publisher verifies each request's scope, grouped POST digest and
actual order. A recorded 429 retains its ordinary deadline and cannot advance
the rank cursor. The publication compares both pilot VIN lists with the sealed
ordinary membership. Both accepted pilot yards publish atomically. All other
known AutoRecycler yards remain preserved. Their extension requires a verified
feed and matching window evidence. Dual-feed yards also require the same-run
legacy freshness verdict, and legacy-only yards require the original complete
legacy traversal and its terminal empty page. An independently scheduled
sender requires exclusive ownership of the physical admission ledger and the
existing shared quota and cooldown across both hosts before any handoff.

Build the private Worker with
`bun run --cwd edge/apps/hosted/cloud build:ario-ordinary-publisher <new-directory>`.
Set `JUNKYARD_ARIO_ORDINARY_PUBLISHER_ARTIFACT_DIR` to the
`ArioOrdinaryPublisher` subdirectory for the parallel Alchemy stack.

On December 1 the accepted ordinary ledger recorded 33,280 vehicles across the
35 active yards. CFC and Savannah contributed 418 and 690 published rows. The
winning December 1 Ario state was no longer present in ordinary storage. On
December 2 the ordinary run remained at rank zero after 18 HTTP 429 responses
with challenge=false through the first retry past midnight UTC. No warehouse
publication was available when checked. The offline tests use the original
November pilot rank windows and synthetic physical receipt times. Disposable
Postgres published and projected 395 CFC and 669 Savannah rows, preserved an
unqualified yard, and returned the same receipt on retry. These results
qualify zero native live days. The change adds $0 in fixed monthly
cost. Capture volume is one private put and readback per winning Ario rank
checkpoint plus two yard membership objects, with one closing object containing
the bounded pilot windows.
