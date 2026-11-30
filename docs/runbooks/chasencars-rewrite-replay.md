# Replay Chase N Cars on the parallel stack

From `edge/packages/oracles`, run the following against the private November 15 provider qualification archive.

```sh
bun run judge:chasencars-crawl "$archive"
```

The input directory contains `chasencars-root-verification.json` and the `research/ks_ok_nm_tx/` directory with the recorded canonical vehicles, rejected rows, dated HTTP receipts and original body files. The judge reads six files in connector order. Original capture timestamps are preserved. Each receipt must identify a complete HTTP 200 response at the requested URL. The digest and length of every body must match the independent verification.

The November 15 archive had 1,903,014 response bytes, one yard, 680 rows, 661 vehicles with 25 canonical fields each, 19 required-field rejects, zero duplicate vehicles and zero protected rejected VINs. The archive judge compares all vehicles in order, all rejection records, yard identity and accounting.

The ordinary November 30 crawl reported six sends through 15:00 UTC. The production inventory export later that day held 697 Tulsa vehicles. Daily yard attribution, a shared request budget and three consecutive accepted runs on Cloudflare still require live evidence. The adapter reads caller-supplied documents and has no origin transport or schedule.
