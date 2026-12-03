# Hollander Stores runtime placement

Use a private 1 GiB Container canary for Stricker. Its generated 47,899,239-byte roster exhausted workerd's managed test heap. A fresh Bun process constrained to 1 CPU and 1 GiB RAM, with swap disabled, completed the same card dimensions. Keep card mode for Stricker. The legacy list fallback needs 1,246 requests per census and omits native makes.

| Synthetic input | Runtime | Accepted | Protected | CPU | Elapsed | Memory |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Stricker, 12,456 rows | workerd 2026-09-18 | no terminal result | no terminal result | unavailable | unavailable | V8 heap exhausted |
| Stricker, 12,456 rows | Bun 1.4.4 | 12,330 | 126 | 3.60 s | 3.60 s | 621,272 KiB process peak RSS |
| Stricker, 24,920 rows | Bun 1.4.4 | 24,668 | 252 | 4.04 s | 4.06 s | 610,936 KiB process peak RSS |
| Two smaller yards, 550 and 100 rows | workerd 2026-09-18 | 643 | 7 | 0.30 s | 0.273 s | 39,501,202 sampled V8, embedder and backing bytes |

Every Stricker opening and closing was generated independently at the same 47,899,239-byte size. The 12,456-row case matches the archived qualification dimensions. The 24,920-row run stresses row count within the same byte bound. The Bun runs traversed all 63 yards with 62 one-row controls and checked every emitted and protected Stricker identity. Each made 126 in-process roster requests. GNU time measured only the fresh crawl process. The cgroup included fixture generation.

The small-tenant Worker read independent openings and closings for LeBlanc's and Monster Junkyard in one isolate. The synthetic documents were 2,100,000 and 380,000 bytes. The loopback origin recorded all four body reads. The Worker returned 544 and 99 admitted vehicles and protected six and one VINs. The 250,318-byte module served its first ready check after 150 ms. Six inspector samples and OS counters recorded a 108,732 KiB process peak. These two workloads establish a starting point for per-yard sizing.

Both Worker tests used the same Linux workerd, a separate loopback origin, a 96 MiB V8 old-generation cap and 4 MiB semi-space. Stricker terminated with `Reached heap limit; JavaScript heap out of memory`. The inspector then timed out after the process had failed. The process CPU and memory measurements for the successful small case include the inspector. Cloudflare deployment, egress, shared host budgets and daily acceptance require separate evidence. Live days earned by these profiles are 0 of 3. Added recurring Cloudflare and PlanetScale spend is $0 per month.

## Reproduce on an isolated Linux host

Use Bun 1.4.4, Node 24, the frozen dependencies and systemd user cgroups. From the repository root run the following commands. The final Workerd command reproduces the recorded Stricker failure.

```sh
cd edge
bun install --frozen-lockfile
bun run --cwd packages/crawlers runtime:hollander-build
export WORKERD_BIN="$PWD/node_modules/.bun/@cloudflare+workerd-linux-64@1.20260918.1/node_modules/@cloudflare/workerd-linux-64/bin/workerd"
node ../scripts/rewrite/crawler-runtime-profile.mjs packages/crawlers/dist/hollander-runtime.mjs packages/crawlers/scripts/hollander-workerd-origin.ts hollander-small/complete
ulimit -c 0
node ../scripts/rewrite/crawler-runtime-profile.mjs packages/crawlers/dist/hollander-runtime.mjs packages/crawlers/scripts/hollander-workerd-origin.ts stricker/complete
```

Run the constrained processes separately to measure the full Bun source.

```sh
systemd-run --user --scope --quiet -p MemoryMax=1G -p MemorySwapMax=0 -p CPUQuota=100% -- bun packages/crawlers/scripts/hollander-container-profile.ts 12456
systemd-run --user --scope --quiet -p MemoryMax=1G -p MemorySwapMax=0 -p CPUQuota=100% -- bun packages/crawlers/scripts/hollander-container-profile.ts 24920
```

## Ordinary roster placement, December 2

The archived workerd judge parsed both phases for 58 yards. Four other yards exhausted its heap on both phases. Those four and Stricker use the Basic parser. The December 1 private Cloudflare Stricker canary used a synthetic roster and made zero yard requests.

On December 2 a Bun 1.4.4 Docker process with networking disabled, 0.25 vCPU and 1 GiB memory parsed the ten archived card responses below. Each response matched every ordered native field from the pinned legacy parser. The opening and closing files had separate HTTP receipts, including when their bytes matched.

| Yard | Rows per phase | Opening ms | Closing ms |
| --- | ---: | ---: | ---: |
| AABCO | 5,333 | 5,154 | 4,578 |
| FLAP | 5,737 | 3,905 | 3,883 |
| Northwest | 7,576 | 4,888 | 5,164 |
| Pasco | 6,179 | 4,286 | 4,871 |
| Stricker | 12,456 | 9,846 | 11,172 |

The ten responses contained 521,934 ordered native fields. The Container and its loopback upload client consumed 14.296 CPU seconds over 57.747 seconds of measured calls and peaked at 834,486,272 bytes. At the documented Basic rates for 1 GiB memory, 4 GB disk and active CPU, those intervals model $0.000447 per daily batch, about $0.0134 over 30 days before allowances. Cold start, idle time, Durable Objects, R2, Workflows and database traffic are additional. The run created no recurring resources.

## Streaming Worker, December 3

The private daily Workflow now streams each winning raw roster from R2 through an incremental card parser. It verifies the decoded byte count and SHA-256 against the accepted archive and retains the same per-yard publication disposition. The current stack requires a private Worker and Workflow, with no Container, public route, or schedule.

Workerd read and checked all 126 original historical responses against the independent legacy parser. The largest was 47,899,239 bytes and 12,456 rows. Its longest cold parse and normalized readback used 2.454 CPU seconds under a 96 MiB V8 old-generation limit. A separate inspector run on the largest opening sampled 14,783,971 bytes of used heap, backing storage and embedder heap. That sample does not measure Cloudflare production memory.

The historical rehearsal then verified 76,132 rows in inventory and search, 858 protected VINs, 63 yard dispositions, and 120 parts in an isolated Postgres database. It kept the supplied publication clock and returned the same transaction receipt on retry. The private production Worker reported 78 ms startup. Cloudflare acknowledged the protected historical invocation as queued, and no instance detail or CPU record became available. The rehearsal earns zero ordinary-day credit.
