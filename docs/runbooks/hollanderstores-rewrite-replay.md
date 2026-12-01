# Hollander Stores census replay

The active registry contains 63 physical yards across 55 operators. Each tenant publishes a complete native card roster. The source opens all 63 rosters, resolves missing makes for check-digit-valid VINs and reads 63 independent closing rosters. A successful source stages only the yards that passed. A preserved yard retains its previous vehicles and contributes no removals. The publishing yards together must also meet the previous live inventory guard.

The source requires a shared transport and run-scoped immutable storage. Use the same UUID and start time across workflow retries. Store the roster for each run, phase and yard, and every logical make lookup by ordered VIN membership. A repeated invocation reuses those receipts. Keep tentative vehicle writes private and idempotent by run and yard. Commit the staged inventory only after the source returns its successful terminal verdict. The transport must authorize and record each physical attempt, including blocked, interrupted and retried requests. Preserve the existing three-second response-to-next-send interval and shared cooldown. Bound the complete HTML receive to five minutes and each vPIC receive to two minutes.

The positive make catalog must include the verified legacy NHTSA seed and validated persistent positives. An ordinary decoder miss can reject an individual vehicle. A failed provider call or cache operation fails the census. No decoder credentials, VIN seed or native archive belongs in the offloaded synthetic workload.

## Archived qualification

The raw judge uses the pinned legacy connector and its serialized checkpoints, 63 opening and 63 closing body receipts, the pinned positive seed and the recorded negative decodes. The 126 HTTP receipts declare 597,793,840 uncompressed bytes. Thirty-three pairs have identical body hashes. Four pairs record an opening finish before the closing start. The Kramer closing file predates its named opening file. The other 58 pairs lack enough explicit start and finish evidence for this chronology check. Named phases reproduce the archived qualification. Its capture cohorts do not establish the chronology of a single production run.

Run the following in an authorized private environment with both checkouts and their frozen dependencies already installed. The two output directories must be new, owner-only paths outside both checkouts. The harness stores every VIN and vehicle privately. Only the count, receipt digest and difference summary are suitable for a PR.

```sh
bash scripts/rewrite/hollanderstores-golden.sh inventory "$private_root/inventory"
bash scripts/rewrite/hollanderstores-golden.sh generate "$private_root/golden"
bash scripts/rewrite/hollanderstores-golden.sh compare "$private_root/golden"
```

The judge verifies raw body digests, strict tenant ownership, yard metadata, all 25 fields for every emitted vehicle in order, protected rejected VINs, warnings, per-yard tallies, preserved reasons, accounting and logical request totals. The qualification uses a fixed 2026 clock and an empty prior publication baseline. The ongoing live crawl still requires the actual previous inventory of the publishing yards.

## Measured historical publication

An isolated Boat observer retrieved the public pinned repository at `564e6ffc2515cf14820ade8c9c727e0bf88ec004`. Its outbound policy denied all network during the replay. Ten original request ledgers contained the complete named archive. The available timestamps span November 15 through November 18, 2026. The expected publication SHA-256 was `a493ecbdda775f22d145383857a1a12d5b7bb4f2237e9fa94703b6669aca4cbd`.

| Check | Measured result |
| --- | --- |
| Pinned connector through serialized checkpoints | 69 chunks, 63 named openings, 63 named closings and 421 logical make batches. |
| Original publishing identity | Seven frozen qualification censuses agreed on all 63 publishing yards. Each emitted parts and details link belonged to its original host and numeric tenant. Zero ownership differences. |
| Inventory | 77,173 processed, 76,132 published, 1,041 rejected, 0 duplicates, 0 excluded and 858 protected VINs. Both the census and the normal source matched all 1,903,300 ordered vehicle fields and all per-yard tallies. |
| Decoder evidence | 488 archived government HTTP bodies contained 23,693 distinct VIN results and 85,714,128 bytes. 482 recorded original batch membership. Among 21,682 lookup values used by the legacy oracle, 20,806 matched raw response records and 876 matched only the frozen normalized audit. Zero missing or conflicting values. |
| Candidate source transport | The normal source consumed each of the 126 HTTP roster receipts once, then reused all 63 saved openings. The pinned positive seed satisfied 420 logical batches. One batch reused its original ordered result containing a decoder miss. |

From the same isolated, private environment, generate a fresh golden with this version of the harness. Then run the source and independent qualification checks.

```sh
bash scripts/rewrite/hollanderstores-golden.sh generate "$private_root/golden"
bash scripts/rewrite/hollanderstores-golden.sh source "$private_root/golden"
fixtures="$PWD/.reference/junkyard-index/src/server/ingestion/hollanderstores-test-fixtures"
bun scripts/rewrite/hollanderstores-qualification.mjs "$fixtures" "$private_root/golden"
node scripts/rewrite/hollanderstores-lookup-evidence.mjs "$fixtures" "$private_root/golden"
```

The November 30 00:00–15:00 UTC traffic export independently recorded two successful responses at each of the same 63 yard hosts. It lacks response digests and physical send times. Complete before-and-after daily rate comparisons and accepted Cloudflare days both remain at zero. This offline run made zero yard requests and added $0/month fixed cost.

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

## Stricker Basic Container replay

Build the private parser on the offloaded VM. Pass the immutable local image ID and a fresh legacy golden directory to the comparison. The image runs as the Bun user with one quarter of a CPU, 1 GiB of RAM, a read-only root filesystem and loopback networking.

```sh
bash edge/packages/crawlers/stricker-daily/build.sh
docker build -t hollander-stricker-local edge/packages/crawlers/dist/stricker-daily
image_id=$(docker image inspect --format '{{.Id}}' hollander-stricker-local)
unshare -Urn bash scripts/rewrite/hollanderstores-stricker-container-replay.sh "$private_root/golden" "$image_id"
```

A fresh replay of the pinned qualification routed the Stricker opening and closing HTML through the Container. Both directions checked the exact bytes and SHA-256. The source reused 63 immutable openings and processed 421 logical make batches. All 63 yards, 76,132 published vehicles, 1,041 rejected rows, 858 protected VINs and 1,903,300 ordered fields matched the legacy oracle. Altered request and response digests each failed. The run made zero live requests and counted toward 0 of 3 accepted live days.
