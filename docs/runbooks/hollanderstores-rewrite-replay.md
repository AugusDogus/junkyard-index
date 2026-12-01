# Hollander Stores census replay

The active registry contains 63 physical yards across 55 operators. Each tenant publishes a complete native card roster. The source opens all 63 rosters, resolves missing makes for check-digit-valid VINs and reads 63 independent closing rosters. A successful source stages only the yards that passed. A preserved yard retains its previous vehicles and contributes no removals. The publishing yards together must also meet the previous live inventory guard.

The source requires a shared transport and run-scoped immutable storage. Use the same UUID and start time across workflow retries. Store the roster for each run, phase and yard, and every logical make lookup by ordered VIN membership. A repeated invocation reuses those receipts. Keep tentative vehicle writes private and idempotent by run and yard. Commit the staged inventory only after the source returns its successful terminal verdict. The transport must authorize and record each physical attempt, including blocked, interrupted and retried requests. Preserve the existing three-second response-to-next-send interval and shared cooldown. Bound the complete HTML receive to five minutes and each vPIC receive to two minutes.

The positive make catalog must include the verified legacy NHTSA seed and validated persistent positives. An ordinary decoder miss can reject an individual vehicle. A failed provider call or cache operation fails the census. No decoder credentials, VIN seed or native archive belongs in the offloaded synthetic workload.

## Archived qualification

The raw judge uses the pinned legacy connector and its serialized checkpoints, 63 opening and 63 closing body receipts, the pinned positive seed and the recorded negative decodes. The 126 HTTP receipts declare 597,793,840 uncompressed bytes. Thirty-three pairs have identical body hashes. The Kramer closing file predates the named opening file, and eight pairs lack comparable start times. Named phases reproduce the archived qualification. Its capture cohorts do not establish the chronology of a single production run.

Run the following in an authorized private environment with both checkouts and their frozen dependencies already installed. The two output directories must be new, owner-only paths outside both checkouts. The harness stores every VIN and vehicle privately. Only the count, receipt digest and difference summary are suitable for a PR.

```sh
bash scripts/rewrite/hollanderstores-golden.sh inventory "$private_root/inventory"
bash scripts/rewrite/hollanderstores-golden.sh generate "$private_root/golden"
bash scripts/rewrite/hollanderstores-golden.sh compare "$private_root/golden"
```

The judge verifies raw body digests, strict tenant ownership, yard metadata, all 25 fields for every emitted vehicle in order, protected rejected VINs, warnings, per-yard tallies, preserved reasons, accounting and logical request totals. The qualification uses a fixed 2026 clock and an empty prior publication baseline. The ongoing live crawl still requires the actual previous inventory of the publishing yards.

## Synthetic comparison

From the repository root, point the offloaded harness at an existing Boat VM with this candidate's frozen edge workspace. It transfers a fixed list of legacy source modules and generates its own roster bytes, VINs and make responses.

```sh
bash scripts/rewrite/hollanderstores-synthetic-boat.sh "$boat_id" /home/user/hollander/edge
```

| Synthetic case | Publishing yards | Published vehicles | Compared vehicle fields | Differences |
| --- | ---: | ---: | ---: | ---: |
| All yards pass | 63 | 27,658 | 691,450 | 0 |
| Closing drift and quality rejection | 61 | 27,501 | 687,525 | 0 |

Changing a single candidate prices URL failed comparison on the first affected vehicle. Basic archive tests also rejected a corrupt body, wrong HTTP ownership, and a reused receipt. A separate synthetic comparison detected a changed model in the first staged vehicle.

The generated and historical qualification workloads count toward **0 of 3 accepted live days**. Enable scheduled production reads only after shared per-host capacity, source placement and immutable attempt recording have been verified for the deployed transport. New recurring cost for these source and replay modules is $0 per month.

The generated archive smoke also runs the full pinned connector through both private replay programs. Its synthetic HTTP receipt ledger and empty lookup seed yield one published yard, Branson with 21 vehicles, 62 preserved yards, 127 logical requests, and 16 serialized checkpoint round trips.

```sh
bash scripts/rewrite/hollanderstores-synthetic-golden-boat.sh "$boat_id" /home/user/hollander/edge
```
