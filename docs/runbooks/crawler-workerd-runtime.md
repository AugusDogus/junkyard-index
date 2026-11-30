# URG IIS and Chesterfield Worker runtime

Compiled workerd served a synthetic census for each yard from a separate loopback origin. Lambert admitted 8,985 vehicles, Norb's 8,950 and Chesterfield 2,237. The previous implementation at `26d80ad5`, the current whole-census reader and the current checkpointed reader produced the same ordered publication digest for each workload.

| Bounded run | Lambert | Norb's | Chesterfield |
| --- | ---: | ---: | ---: |
| Completed progress steps | 78 | 98 | 143 |
| Worker requests, including two intentional retries | 80 | 100 | 145 |
| Worker process restarts during crawl | 1 | 1 | 1 |
| Native HTML bodies witnessed at the origin | 611 | 774 | 2,218 |
| Preserved photo bodies witnessed at the origin | 0 | 0 | 2,226 |
| Additional source reads caused by the two retries | 0 | 0 | 0 |
| Maximum source bodies per step | 8 | 8 | 32 |
| Maximum caller token, bytes | 96 | 94 | 135 |
| Maximum staged request body, bytes | 151,454 | 91,557 | 1,114,708 |
| Highest sampled used V8 + embedder + backing storage, bytes | 96,871,429 | 98,845,801 | 96,777,141 |
| Whole Workerd process high-water RSS, KiB | 176,908 | 183,700 | 203,800 |
| Maximum Workerd process CPU per request, ms | 1,230 | 1,080 | 150 |
| Maximum elapsed time per request, ms | 986 | 866 | 158 |

The fixture preserved URG's 104,708,347 and 119,743,102 HTML bytes, its largest model pages of 480 and 299 donors, and the inventory, exclusions, duplicates and rejected identities for both yards. Twenty-two contradictory VIN pairs per yard span separate batches. The final invocation reconciled the complete yard and read 612 or 775 staged receipt positions, including end of input. The receiver counted one synthetic end-of-input lookup per run. A late badge increase of 200 failed at both yards, and an oversized first document failed before publication.

Chesterfield consumed 70,323,440 bytes of catalog HTML and 126,756,132 bytes of complete synthetic PNGs in the whole run. The largest catalog page was 462,362 bytes and the largest photo was 326,734 bytes. The independent comparison matched all 25 fields of each accepted vehicle, seven rejections, 25 repeats and zero protected VINs. Both whole runs consumed 4,439 distinct bodies. The bounded reader reopened five result pages to verify the position of a mid-page checkpoint. A separately owned staging service verified tentative rows against their order and checksum before releasing the publication. Its largest serialized inventory checkpoint measured 933,622 bytes.

## Reproduce

Use a Linux checkout with Node 24 and Bun 1.4.4. All input HTML, identities and PNGs are generated locally. Run from the repository root.

```sh
cd edge
bun install --frozen-lockfile
bun run --cwd packages/crawlers runtime:build
export WORKERD_BIN="$PWD/node_modules/.bun/@cloudflare+workerd-linux-64@1.20260918.1/node_modules/@cloudflare/workerd-linux-64/bin/workerd"
for workload in lambert/bounded norbs/bounded chesterfield/bounded \
  lambert/closing-drift norbs/closing-drift lambert/oversized norbs/oversized; do
  node ../scripts/rewrite/crawler-runtime-profile.mjs \
    packages/crawlers/dist/crawl-runtime.mjs \
    packages/crawlers/scripts/runtime/origin.ts "$workload"
done
```

The 302,138-byte benchmark module ran in workerd 2026-09-18. Each bounded rehearsal retried the first acknowledged operation and another operation after the driver killed the Worker and started a fresh one. The fixture origin retained the run's separately stored objects. A second counter at the source handler measured every body read below its receipt cache. URG completed with 2,623 and 3,315 calls to the synthetic storage service. Chesterfield made 4,732 such calls, including its 4,444 scoped lookups for catalog and preserved photo inputs.

The inspector sampled V8 during requests with a 96 MiB old-generation cap and 4 MiB semi-space. The operating system supplied process high-water RSS and CPU, including the inspector and runtime. CPU may exceed elapsed time when several runtime threads work simultaneously. The table reports each observed maximum in a serial workload. Hosting several active censuses in one isolate still requires a concurrency measurement. Cloudflare's published memory limit is 128 MB per isolate, and its paid default subrequest allowance is 10,000 per invocation. [Cloudflare Worker limits](https://developers.cloudflare.com/workers/platform/limits/)

## Production placement

The measurements support testing these bounded slices on a private deployed Worker. They earn **0 of 3 accepted live days** for each yard. The existing raw-archive comparisons remain documented separately. This runtime rehearsal used generated input throughout. [URG production archive](urgiis-rewrite-replay.md) · [Chesterfield production archive](chesterfield-rewrite-replay.md)

- Give each URG yard its own physical-host budget and preserve the 3,500 ms response-to-next-send interval. Share the reservation and block cooldown across the two stacks. Charge a physical attempt before sending it, and reconcile any indeterminate send against its original receipt. The complete source retains its 30,000-attempt and 8 GiB budgets.
- Chesterfield shares one catalog host across three physical yards. The production client must preserve native session and form state, the 1,600 ms pace, and the chunk deadline. Charge a fresh session, each listing read and every YardSmart redirect and S3 photo hop to the correct host. The synthetic photo binding represents an already verified, preserved image. Measure fresh image decoding and the actual redirect chain at deployed egress.
- Bind checkpoints and tentative rows to a durable run and ordinal. The loopback storage service survives Worker restarts in this rehearsal. Production must supply the same atomic claim and publication behavior through durable storage, reconcile each accepted yard into its independent Postgres database and compare against the old stack.
- Measure Cloudflare CPU, isolate memory, startup and actual per-host egress at normal pace. Record challenges, 403s and 429s under the shared cooldown. The synthetic origin served immediately and exercised zero real-yard requests.

Incremental fixed cost is $0/month across Cloudflare, PlanetScale, Vercel, Turso and Algolia. Only the disposable Boat profiling VM used metered compute.
