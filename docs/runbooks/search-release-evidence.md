# Offline search release evidence

Use the search release judge for the two UTC days beginning December 1, 2026. It reads a private directory and prints a JSON verdict. Keep production evidence on its approved private archival host. Boat fixtures exercise the same loader with synthetic records.

## Run the judge

Recover the approved SHA-256 of `search-release-custody.json` from the independent capture or custody record. The digest identifies the exact original file, including its final newline. The directory and its regular files must be owner-only. The judge opens each named file read-only and checks its SHA-256 before decoding it.

```sh
cd edge/packages/oracles
bun run judge:search-release "$EVIDENCE_DIRECTORY" "$CUSTODY_MANIFEST_SHA256"
```

Exit 0 means the search release verdict passed. Exit 1 means it failed. Exit 2 means evidence is missing or inconclusive. Exit 3 means the command could not evaluate its input. Restore a missing or changed pinned file from its original capture and rerun the same command. `gatedDays` counts UTC days with zero unexplained search differences. Release also requires passing search property tests and a reported Stryker mutation score for the search core. DNS cutover requires every gate in the rewrite plan. Running the offline judge adds $0/month in fixed charges.

## Custody manifest

The manifest is UTF-8 JSON. Every named artifact resides directly in the evidence directory. Preserve its original bytes when staging a copy. Supply original custody digests for all artifacts, including the manifest. A digest computed from a disputed local copy cannot resolve its provenance.

| Field              | Input                                                                       |
| ------------------ | --------------------------------------------------------------------------- |
| `version`          | `1`                                                                         |
| `windowStart`      | `1796083200000`, December 1, 2026 at 00:00 UTC                              |
| `approvedVersions` | Distinct Worker version UUIDs from the project deployment record            |
| `hours`            | Exactly 48 entries, in UTC hour order                                       |
| `scopes`           | Optional array of file pins for contemporaneous roster and ranking evidence |
| `days`             | Two objects in order, December 1 followed by December 2                     |

A file pin contains `file`, a basename, and `sha256`, its 64 lowercase hexadecimal digits. Each hourly entry is either `null` for a missing buyer capture or an object with the following fields.

| Field        | Bytes covered by its SHA-256                                                            |
| ------------ | --------------------------------------------------------------------------------------- |
| `buyer`      | Fixed `buyer-NN.json` returned by the private project relay                             |
| `supplement` | Fixed `candidate-NN.json`, or `null` when unavailable                                   |
| `slots`      | Fixed `slots-NN.json` returned by the independent relay GET, or `null` when unavailable |

`NN` runs from `00` to `47`. The candidate sync already writes these filenames. Preserve the actual 16-entry slot digest response, including its nulls. A digest reconstructed from the candidate supplement cannot corroborate that measurement. The production bounds are 3 MiB per buyer receipt and 3.5 MiB per supplement.

Each day may omit any unavailable input. An empty day is `{}`. The optional `corpus` object requires `corpus` and `replay` file pins. It also accepts `leads`, `ranks`, `history` and `pairs` pins plus an array of `rosters` entries, each with separate `roster` and `receipt` pins. `corpusRun` is the optional file pin for a dated corpus replay containing raw Worker and independent SQL measurements. The optional `goldens` object requires the fixed `legacy` capture pin and accepts its `candidate` replay pin. Store exactly the bytes produced by each capture. The judge verifies whether a dated replay or a measured buyer page supports the corresponding request.

## Retain the first free-search page

Algolia can return `offset: 0` and `length: 24` for the secured free request.
The browser and archive projectors record the equivalent effective page zero
with 24 hits per page. They require a complete answer with the ordered VINs and
an unambiguous paging format. The text-free first 24 results from the newest
replica replay with the primary arrival order after separately corroborating
the original replica request. A clipped answer retains its available lead and
leaves the full page uncorroborated.

## Explain a difference in a buyer page

Pin one `published-search-rosters` artifact for each physical response ordinal needing an independent membership or ranking explanation. Its top-level fields are `version: 1`, `kind: "published-search-rosters"`, `buyerSha256`, `physicalSha256`, `requestSha256`, `receiptSha256`, `ordinal`, `observed` and `replay`. The four digests identify the sealed buyer receipt, the complete sanitized physical Algolia row, the normalized search with its effective hidden sources, and the canonical Worker slot response. Use the original zero-based subquery ordinal.

Both `observed` and `replay` contain `{at, vins, rank}`. Timestamps are UTC epoch milliseconds. Set `observed.at` to the timestamp of the uniquely matched physical backend row. Set `replay.at` to the candidate observer's snapshot start, the supplement's top-level `startedAt`. The browser send, receiver, later hourly capture and individual Worker dispatch each have their own timestamps. Obtain both VIN sets from published source evidence at their respective instants using the effective query, visibility, filters and pagination context. Each `vins` array covers the full eligible set across all pages and contains each VIN once.

The independent SQL fingerprint sorts the VINs in PostgreSQL `COLLATE "C"` order and hashes the UTF-8 bytes of `json_agg(vin ORDER BY vin COLLATE "C")::text` with SHA-256. Encode an empty set as `[]`. In a nonempty array, JSON-quote each VIN and separate adjacent values with a comma and one space. The result page keeps display order separately.

Provide a `rank` list in **each** snapshot. Each row has `vin`, `make` and `model` strings, nullable `sourceModel` and `color` strings, `aliases` as an array of strings, nullable integer `year`, Boolean `known` and integer `arrival`. Preserve the raw search and arrival-ranking inputs. When a displayed VIN changes position, record both the previous and replacement VIN in both rank lists. For each pair, the judge checks eligibility and the `known` and `arrival` inputs at both instants. A text query also compares make, model, source model, aliases, color and year. Missing rank evidence leaves that order difference unexplained. An exact, complete first page can establish the original membership on its own.

## Capture a dedicated corpus replay

The artifact referenced by `days[i].corpusRun` contains `version: 1`, `kind: "dedicated-search-corpus-run"`, `corpusSha256` and `observations`. Each observation contains an effective `request` with `spec` and sorted, unique `hidden` source names, a `worker` object and a `sql` receipt. Inside this artifact, a pinned payload is `{bytes, sha256}`. Its `bytes` string preserves the original UTF-8 document, and its digest comes from the independently retained capture.

For a dedicated HTTP request, use `worker: {kind: "http", transcript, invocation}`. Pin the HTTP transcript and the Cloudflare invocation separately. The transcript contains `url`, `method: "POST"`, the original `requestBody` and `responseBody` strings, `status: 200`, `cfRay`, `startedAt` and `finishedAt`. Use the project parallel API's `/internal/search` or `/internal/buyer-search` route. Retain the CF-Ray value in its original sixteen-hex-digit and three-letter data-center form. Authorization headers and credentials stay outside the capture.

The invocation contains `timestamp` and `$workers`. Preserve its `requestId`, `scriptName`, `scriptVersion.id`, `outcome: "ok"`, `eventType: "fetch"`, `event.request.url`, `event.request.method` and `event.response.status`. The hexadecimal portion of CF-Ray must match the invocation request ID. The URL and method must match the transcript, the invocation must fall inside its request interval, and the deployed version must be approved. Each physical observation has one identity. The corpus format also accepts `worker: {kind: "slot", reply}` when an existing pinned canonical candidate slot supplies the Worker response.

The pinned `sql` document contains `request`, `requestSha256`, `startedAt`, `finishedAt`, `before`, `after`, `indexed` and `independent`. Capture the same effective request. The SQL measurement interval must enclose the HTTP or slot interval and both must fit the evaluated UTC day. The before and after checkpoints each contain `revision`, `acceptedDays` and nullable `latestCommitMs`. Equal checkpoints establish a stable measurement interval. `indexed` holds the ordered SQL VIN page. `independent` contains the whole eligible count `n`, counts `missing` and `unexpected` from the raw-card versus indexed comparison, and the canonical eligible-roster `sha256` described above. A missing independent SQL observation is recorded as `sql: null` and leaves the measurement unknown.

Private HTTP corpus captures can also retain a Cloudflare live Tail fetch event. Keep the script name and version, event timestamp, outcome, truncation flag, request method, URL, native `cf-ray` request header and response status. Omit all authorization headers. The Tail event must be complete and must match the HTTP transcript.

A returned listing can carry a manufacturer serial or provider identifier in its `objectID` and `vin` fields. For each such key outside the public VIN format, read the exact key, source, location code and year from the published inventory in the bracketed SQL measurement. Set `sql.inventoryIdentities` to the SHA-256 fingerprints of those rows. Hash the UTF-8 bytes of compact JSON arrays in field order `[vin, source, locationCode, year]`, retaining the original case and numeric year. Every nonstandard key in the returned page requires exactly one matching inventory fingerprint. Keep the actual ordered keys in `sql.indexed` and the original response bytes in the private transcript.

## Capture fixed search goldens

The pinned legacy envelope contains `kind: "legacy-app-search-api"`, the project `origin`, its Vercel `deployment` and the fixed `cases`. Preserve the original capture time, route, access context, HTTP status, Algolia pathname and raw request and response bodies for each case. The pinned candidate envelope contains `kind: "parallel-search-api"`, `legacySha256` and `cases`. Each candidate case carries the legacy case `ordinal`, its `route`, `access` and the same `{kind: "http", transcript, invocation}` proof described above. The transcript and matching Cloudflare invocation identify the actual response, measurement time and deployed Worker version. The comparison uses the complete eligible VIN set for that particular request and checks its backend page. Unrelated inventory can change between captures.

For a fixed API page that covers part of the eligible inventory, attach an independently pinned `roster` to each case. Its original bytes contain `side` (`legacy` or `candidate`), the normalized `requestSha256`, raw `responseSha256`, effective `tier`, `capturedAt` and the complete `vins` array. Use the legacy capture time or the matching Cloudflare invocation time for that side. Each displayed VIN must occur in its own captured roster, and the count must match the exact API total.

## Find the source evidence

The private archive at `~/.cache/junkyard-index/rewrite-oracles/` includes the November Algolia log corpora, `reconciled-search-parity.json`, `search-leads-GVTWZTzo/final.json`, `historical-search-roster-114504.json` and `roster-precision-observed-20261130T164651Z.json`. Match request locators, corpus digests and historical checkpoints before pairing these artifacts. Earlier one-VIN observations, estimated counts and a later inventory snapshot leave some questions open. A dedicated fixed legacy API response and its identified candidate replay supply the golden comparison.

The December operator receipt at `~/.cache/junkyard-index/goal/candidate-window-dec01-operator.json` identifies the project production deployment, pinned Worker and observer schedule. `~/.cache/junkyard-index/rewrite-oracles/candidate-observer-s6tb9aas-setup.json` records the live pre-window reader and relay controls. The first buyer hour closed at 01:00 UTC on December 1 and was eligible for capture from 01:12 UTC. Verify actual delivery against the timer and immutable receipt. Production qualification comes from the hourly artifacts and their independent measurements. The private November captures and pre-window controls supply provenance and historical context. Keep all raw evidence, custody manifests and deployment credentials out of Git.
