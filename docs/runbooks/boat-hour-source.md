# December search evidence source

The production Vercel app exports a fixed 48-hour window starting December 1, 2026 at 00:00 UTC. The two internal routes accept a JSON POST with exactly one integer field, `{"index":0}` through `{"index":47}`. Responses set `no-store`. Neither route schedules collection.

| Route                              | Production verifier              | First eligible time               | Maximum successful response |
| ---------------------------------- | -------------------------------- | --------------------------------- | --------------------------- |
| `/api/internal/rewrite/buyer-hour` | `BUYER_HOUR_EXPORT_TOKEN_SHA256` | Each hour's close plus 12 minutes | 3 MiB                       |
| `/api/internal/rewrite/ssr-hour`   | `SSR_HOUR_EXPORT_TOKEN_SHA256`   | December 3 at 00:00 UTC           | 540,672 bytes               |

Each authorization bearer is 32 random bytes encoded as 64 lowercase hex digits. Set its lowercase SHA-256 digest over those 64 ASCII bytes, without a newline, on production Vercel. The release owner controls both separate capabilities and their transfer to the protected Boat collector. Disable access by removing the appropriate verifier and redeploying. Rotate only if willing to invalidate previously authenticated stage data for that route.

Redis admits eight valid requests per route and hour over the entire retention period, including concurrent requests. It claims the source operation before any external read. A failed, oversized or interrupted read remains charged. Redis retains only the claim time, byte count and HMAC of each sanitized stage. The source writes the stage once to private Vercel Blob, then verifies an uncached read before returning evidence. Retries check the original bytes and capture timestamps. An upload with a lost acknowledgement can be recovered from its fixed Blob path. A missing or altered object cannot authorize another provider read. Each stage is capped at 768 KiB. Redis claims and admissions expire on December 6 at 00:00 UTC.

| Status    | Meaning                                                                                  |
| --------- | ---------------------------------------------------------------------------------------- |
| 400 / 404 | Invalid request / unavailable capability                                                 |
| 409       | Capture in progress. Retry after 15 seconds within the remaining budget.                 |
| 410 / 425 | Window expired / hour still open                                                         |
| 413       | Request body, source read or projection exceeded its limit                               |
| 429       | All eight admissions spent                                                               |
| 503       | Upstream failure, invalid source data, interrupted capture or incompatible capture times |

A 200 is a source export. Inspect its counters, archive brackets and pagination limit, source visibility and checkpoint before grading. Empty SSR records with zero capacity cannot establish independent observation. Boat owns candidate matching and verdicts. Retain protected manifests and byte hashes there.

## Backup and removal

The owner archives all 288 fixed names under `rewrite/2026-12-01/source-stages/v1/`, including partial hours, from Dec 6 at 00:00 UTC. Use a private absolute path on the owner’s backed-up durable storage. Run `bun scripts/rewrite/archive-search-hour-stages.ts archive /absolute/private/source-stages` in the trusted project environment. On or after Dec 10 at 00:00 UTC, run `bun scripts/rewrite/archive-search-hour-stages.ts remove-verified /absolute/private/source-stages` to verify both copies, conditionally delete the matched ETags and confirm absence. The source HTTP service has no cleanup operation. Keep the resulting archive separate from the 99 sink records.

## Cost

Incremental fixed cost is $0/month. The entire window permits at most 144 Algolia log GETs, 48 indexed Turso SELECTs and 96 Redis source-bucket reads. Authenticated admission, stage claims and seals add Redis commands. At most 288 immutable stage objects consume 216 MiB in private Blob. At $0.023 per GB-month that is less than $0.006 for a full month before included usage. A successful first capture incurs one Blob write and one uncached read per stage. An admission can read up to five Blob objects for a buyer hour or one for SSR. Archive checks, conditional deletion and transfer incur usage. Size limits are UTF-8 byte limits. Vercel invocation, transfer and provider usage remain metered. Invalid requests still invoke Vercel. No Algolia searches run through these routes.
