# Candidate observation retention

The project Vercel deployment accepts fixed hourly observations through December 6, 2026 at 00:00 UTC. The scan admission grants one SQL observation per hour. Only a 201 permits the observer to start SQL. A timeout, lost response or 409 consumes the opportunity. The per-hour ledger permits two distinct predicates and sixteen pinned Worker requests.

The dedicated observer capability uses a 64-character lowercase hexadecimal bearer. Configure its SHA-256 as `CANDIDATE_RELAY_TOKEN_SHA256` on the project. The deployment also requires the stage's `CANDIDATE_RELAY_API_ORIGIN`, preview UUID in `CANDIDATE_RELAY_API_VERSION` and scoped `CANDIDATE_RELAY_API_BEARER`. The source and SSR collectors retain their existing capabilities.

The Worker UUID in each receipt determines how to interpret a text-free, 24-hit first page on `vehicles_newest`. The original December observer pins (`d4ca41e0-0adf-48ff-978b-e01bee7105b6` and `8ffd47db-5177-4349-8ffa-547381e6416f`) use the primary-order request and digest. A receipt on either pin measures that historical projection.

For a future pin, verify the immutable Worker implements newest ordering before setting `CANDIDATE_RELAY_NEWEST_API_VERSION` to its exact UUID alongside `CANDIDATE_RELAY_API_VERSION`. The relay inserts `"sort":"newest"` immediately after `terms` in the spec hashed for the request and the scan predicate. Primary specs omit `sort`. An unverified pin or the older general-serving Worker (`7bad01e2-7251-42cd-b133-385ee9fb6daf`) refuses newest replay before consuming a slot. Keep each verified pin with its archived evidence.

Archive between December 6 at 00:00 UTC and December 10 at 00:00 UTC. Run both commands on the private archival host using the project Blob and Upstash credentials. Choose distinct private directories on persistent storage. Each command retains the forty-eight Redis hash states, scan admissions and supplemental receipt acknowledgements. It reads and verifies every fixed Blob path, including absent paths, and stores the immutable bytes of completed and unacknowledged uploads.

```sh
bun scripts/rewrite/archive-candidate-results.ts archive slots /private/backup/candidate-slots
bun scripts/rewrite/archive-candidate-results.ts archive witness /private/backup/candidate-witness
bun scripts/rewrite/archive-candidate-results.ts verify slots /private/backup/candidate-slots
bun scripts/rewrite/archive-candidate-results.ts verify witness /private/backup/candidate-witness
```

The slot archive covers `candidate-slots/00/00.json` through `candidate-slots/47/15.json` (768 paths). The witness archive covers `candidate/00.json` through `candidate/47.json` (48 paths). Both use the private `rewrite-observations/v1/1796083200000/` prefix. Manifest entries contain file size, SHA-256 and source ETag. Directories must be mode 0700 and files mode 0600. A pending slot may have no Blob if dispatch or publication was interrupted. Its ledger entry preserves that distinction.

After December 10 at 00:00 UTC, conditional removal accepts `remove-verified` in place of `verify`. Each collection verifies every disk and origin entry before its first deletion and confirms each deleted object is absent. Preserve both private backups and their manifests. Redis entries expire automatically on December 10. The commands print aggregate counts. Incremental fixed cost is $0/month.
