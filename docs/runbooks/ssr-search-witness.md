# Observe signed-in server search responses

The server witness is dormant until a production deployment explicitly sets `BUYER_SSR_WITNESS_START_UTC` to an hourly UTC timestamp such as `2026-12-01T00:00:00Z`. The window lasts 48 hours. Enabling it is independent of the browser receiver and the hourly Algolia log timer.

The existing signed-in server render uses its own unrestricted search credential. Each reviewed request must carry the issuer's hidden-source filter. The issuer signs the rendered tier, exact secured key and hidden list. The physical observer validates that signature, the secured-key restrictions and the actual outbound server credential before retaining the complete provider answer's ordered public VINs and permitted request fields. The render-only signature uses a fresh salt and expires with the secured key. It is excluded from evidence. Failed attempts, cache hits, unrelated traffic and browser requests cannot supply server receipts.

After the final hour and within 72 hours, export from an owner-only directory with the project's existing Upstash environment

```sh
bun scripts/rewrite/export-ssr-search.ts "$utc_start" "$new_private_output"
```

The read-only export takes 48 Redis commands. Each recorded batch costs one Redis script invocation in a separate namespace capped at 64 records and 8 KiB per record per hour. The ceiling is 3,072 stored records. Excess submissions can still incur a Redis write attempt. The witness adds zero Algolia searches, zero Vercel route invocations and $0/month in fixed cost. At the historical 48-hour high of 1,475 physical searches, assigning the existing conservative $0.15 estimate to this subset also covers Redis operations and background CPU under those assumptions. Actual SSR traffic, body size, in-process timing and any additional Vercel duration require an enabled window to measure.

The receipt proves the successful server answer and issued tier for that physical attempt. A buyer's mounted browser results, the equivalent inventory version on Postgres and a complete response on direct browser traffic each need separate evidence. The window export alone awards zero gate days.
