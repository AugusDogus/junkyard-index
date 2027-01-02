# Michigan Truck Parts ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

Source `michigantruck` covers one physical yard, code `westland`: Michigan Truck Parts, 38658 Ford Rd, Westland MI 48185, 734-722-3800. The native catalog, contact page and source-linked donor detail confirm ownership. Coordinates 42.3249, -83.4221 come from ITPA CompanyID 84 and its business-marker implementation. The native Google embed viewport is separate evidence.

The source is paused in `inventory.source_pause` and hidden in `inventory.search_visibility.owner_hidden` until an operator releases it. Resume it in `/admin`, or with `bun run source-pause:authority resume michigantruck` in `edge/apps/hosted/cloud`. Resuming does not show it: removing it from `owner_hidden` is a separate database step. The source minimum is 57 accepted donors. Existing source validation and reconciliation rules remain in force.

## Native scope

Enumerate the source-published unfiltered RESET route, `https://michigantruck.com/trucks/`, by following actual Next links. Native `Salvage` identifies donors. Native `Complete` identifies retail vehicles and is an explicit exclusion. Do not invent a Now Wrecking label or repair malformed sidebar filter links.

The parser checks complete documents, physical ownership, matching header/footer ranges and selected pages, exactly one forward link per pager until termination, stable condition facets, no active filters, expected card counts and unique native IDs. Each card must publish three identical detail URLs under the source's actual SEO detail path. Preserve the published slug rather than constructing a replacement.

Before completion, reread the entire retained traversal, rebuild all identities and counters, and compare every page payload hash. Fetch a source-linked valid donor detail to confirm Salvage and its native identity. Follow its independently published Salvage selector to verify the selected count and the first 25 Salvage donor payloads. The inspected HTTP selector has a recorded canonical HTTPS destination; no sidebar href is repaired.

## Required fields and optional values

Require native VIN or genuine pre-1981 serial, year, make and model. Use the existing `inventoryVin` and canonical make helper without checksum gates, VIN repair or decoding. Missing descriptions, including `Other`, are required metadata rejects. A valid VIN on a rejected donor supplies presence evidence only.

Preserve genuine native lot numbers as stock, account-6 Truck Parts Inventory photo URLs, and real native engine models. An invalid, absent, oversized or placeholder optional value becomes null. Photo URLs must retain the native host, account path and filename without credentials, query, fragment or invented variants. No photo HTTP or byte mirroring is required. Color, source arrival date and row/section/space are absent and stay null. Native stock never supplies a date or position.

Required rejects must remain at most 10% and duplicate vehicles at most 25% of native Salvage rows. Retail exclusions remain separate and never inflate those denominators. Conflicting VIN identities or repeated native donor IDs fail the crawl. Identical accepted VIN/YMM duplicates are counted and emitted once.

## Cursor and budgets

`maxPages` is a budget of one through 25 newly consumed catalog pages, and production chunks take all 25. Prefix validation and terminal controls do not increase `pagesProcessed`, which counts only new pages. A chunk is separately bounded to 53 gated HTTP requests (every page twice, plus contact, detail and selector), three minutes, and complete UTF-8 HTML responses of at most 4 MiB. The native catalog cap is 25 pages and 625 rows; the site listed 194 on eight pages on January 1, 2027. A larger census fails on its first page, before any write, and requires inspection and an explicit code change.

The strict cursor retains declared scope, actual continuation URL, page payload hashes, native IDs, normalized identities and cumulative accepted/rejected/excluded/duplicate counters. Every resume rereads and rebuilds the entire retained prefix before new callbacks. A forged counter, identity, hash, URL, photo or ordering fails validation. Callback or transport failure returns no advanced checkpoint. Earlier successful batches remain partial, and completion is never returned after a failure. A complete cursor makes no requests.

Requests use the shared gate and bounded response reader. Non-200, partial, redirected or foreign destination, wrong MIME, timeout, abort, decoding and body-length failures end the chunk without retries. The one exception is a dropped proxy tunnel, which is retried once from a new address. A Cloudflare 403 or challenge page is never evidence.

## Transport

Production chunks read every document through the residential HTTP proxy in `INGESTION_PROXY_URL` (Evomi), pinned to one address per chunk, and open no browser session. Cloudflare refuses the site's pages to datacenter addresses. Keep the `JunkyardIndex/1.0` user agent: on January 1, 2027 Cloudflare served it through the proxy and answered a Chrome user agent with HTTP 403. Requests stay at most one every 1.6 seconds. A normal run is one chunk of 19 requests (contact, eight pages, the same pages again, the active detail and the Salvage selector) and about $0.15 of proxy traffic a month.

The proxy needs the crawler container, so `michigantruck` stays in `CONTAINER_ONLY_SOURCES`. For local live reads set `ingestionProxyUrl` to the paid proxy. Never read the site directly from a workstation.

Without `INGESTION_PROXY_URL`, a chunk falls back to one browser session from its provider in [`BROWSER_PROVIDERS`](browser-providers.md), under that provider's session lease. It loads every document by top-level navigation, with the same checks.

## Saved verification

```sh
bun test src/server/ingestion/michigantruck-parser.test.ts src/server/ingestion/michigantruck-record.test.ts src/server/ingestion/michigantruck-connector.test.ts src/server/ingestion/document-transport.test.ts
```
