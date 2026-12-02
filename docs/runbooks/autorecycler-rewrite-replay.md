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
