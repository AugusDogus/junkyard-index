# December observation receipt storage

The Boat collector submits only reviewed buyer and signed-in SSR projections. Vercel stores each compact UTF-8 JSON document in its existing private Blob store. Upstash reserves its SHA-256 before the write and marks it stored only after an uncached Blob read returns those exact bytes. A retry with the same digest can finish an interrupted upload.

## Collection

Use the production project's fixed origin and the path `/api/internal/rewrite/receipts/v1/1796083200000/`. Authenticate GET and PUT with a dedicated bearer containing 64 lowercase hexadecimal characters generated from 32 random bytes. Set only the lowercase SHA-256 of that ASCII bearer in `OBSERVATION_RECEIPT_TOKEN_SHA256` on Vercel. Keep the original capability in the collector's secret store. Use separate credentials for source exports.

| Key                                     | PUT eligibility (UTC)                                                  | Maximum bytes |
| --------------------------------------- | ---------------------------------------------------------------------- | ------------: |
| `buyer/00.json` through `buyer/47.json` | 12 minutes after each Dec 1–2 hour closes                              |     3,145,728 |
| `ssr/00.json` through `ssr/47.json`     | Dec 3 at 00:00                                                         |       540,672 |
| `buyer-final.json`, `ssr-final.json`    | Dec 3 at 00:00, after all 48 digests in that series have been verified |    4,096 each |
| `smoke.json`                            | Nov 30 at 00:00 through Dec 1 at 01:12, exclusive                      |           256 |

Send `Content-Type: application/json` and `If-None-Match: *` on every PUT. The service returns 201 when it creates a receipt. After 412 or an ambiguous network response, GET the same URL and compare the response's SHA-256 with the original payload. Preserve a mismatch for investigation. A 503 can indicate an interrupted write. Retry that PUT with the original bytes. A 409 means the write window or final manifest conditions were not satisfied. A missing object returns 404. GET returns the exact bytes with `Cache-Control: private, no-store`.

For activation, create the following compact literal as `smoke.json`. Send a second PUT changing only `first` to `conflict`. Require 201, then 412, then exact byte equality on an authenticated GET. Require 401 for an anonymous GET. This check consumes one synthetic slot.

```json
{
  "version": 1,
  "kind": "receipt-sink-smoke",
  "windowStart": 1796083200000,
  "probe": "first"
}
```

The collector’s authenticated HTTP reads and writes close Dec 6 at 00:00 UTC. Redis reservations remain available to the trusted project archive until Dec 10 at 00:00 UTC. The final manifest records the 48 ordered digests, `hours:48` and `gateDays:0`. Search comparison and gate decisions are separate.

## Archive and cleanup

Run these commands in the trusted project environment. The archive requires the project's Upstash and private Blob credentials. Cleanup requires only its Blob credential. Use a private absolute directory on the owner's durable, backed-up storage.

1. From Dec 6 at 00:00 through Dec 10 at 00:00 UTC, run `bun scripts/rewrite/archive-observation-receipts.ts archive /absolute/private/archive`. It checks all 99 fixed keys. Each present object must match its committed Redis digest. A missing, partially committed or inconsistent pair stops archival. The command verifies the private per-key files and preserves a manifest of present and absent slots.
2. On or after Dec 10 at 00:00 UTC, retain the confirmed durable backup and run `bun scripts/rewrite/archive-observation-receipts.ts remove-verified /absolute/private/archive`. It checks the complete roster and rehashes every local file before deleting any object. Each deletion requires the current object's matching ETag, followed by an uncached absence check. Rerun after an interrupted removal. Preserve the command's final checked and removed counts privately.

The HTTP route exports no deletion operation. The script touches only the sink's fixed names under `rewrite-observations/v1/1796083200000/`.

## Cost

The sink adds $0 in fixed monthly charges. Its 99 files total at most 176,955,648 bytes before archival. At $0.023 per GB-month that occupies less than $0.005 for a full month, before included usage. The fixed Redis records contain at most 99 small digest strings plus key overhead. A successful ordinary PUT uses one Blob upload and one uncached verification read. GET adds a private Blob read for a committed receipt. Function requests, Redis commands and transfer are billed at the project's existing rates. Verified cleanup removes the stored Blob bytes.
