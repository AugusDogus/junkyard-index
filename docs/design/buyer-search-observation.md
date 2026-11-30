# Buyer search observation

The old stack sends most searches directly from the browser to Algolia. Its browser requester sees the actual multi-query body and complete response together. The response can include facet counts, hidden full-service counts and several hit pages. The signed-in server renderer also receives complete pages, using its own unrestricted search key. Crawlers and ordinary guest server renders skip search. Vercel request logs alone cannot reconstruct the browser answers.

## Evidence supplied by each layer

| Layer | Evidence |
| --- | --- |
| Browser network | Successful attempt, batch size, ordinal, exact reviewed template ID, requested page, returned page and page size, ordered public VINs, total and explicit hit-count precision. The browser credential issued for this particular attempt determines the embedded filters and free result cap. |
| Display | Current visible cap, visible ordered VINs on the committed page, and whether the UI restored hits or hydrated SSR results. The server-rendered unrestricted result can have a different cap when shown. Accumulated infinite-scroll hits and individual Algolia response pages have different meanings. |
| Backend | Projector progress, index generation, in-flight updates, and the release time verified after the Algolia task completed. A response between checkpoints or during a partial update has an unknown exact inventory version. |
| Comparison | Candidate and independent SQL on a matched inventory version, both using the grant's hidden sources and effective paging. Count missing IDs, extra IDs, exact model matches pushed behind broader matches, and proven equal-rank reorderings. |

Capture the actual grant when the browser dispatches the successful attempt. A key renewal can change the hidden list or tier while a request is in flight. The account's displayed tier alone cannot establish whether a plain fallback key or a secured key reached Algolia. SSR has a distinct credential kind. Record both the source of the answer and the visible page separately. The two sides can be correlated inside the client before sending evidence. Never infer a key restriction from a repeated first result.

## Project one already answered batch offline

Run `bun test scripts/rewrite/search-shadow-observation.test.ts` in the legacy worktree. For a private packet, run `bun scripts/rewrite/search-shadow-observation.ts "$packet"`. The command performs no network requests and prints totals only.

The packet has four fields. `templates` is the finite panel of approved, public vehicle-search shapes and their numeric IDs. `grant` supplies the exact credential kind, tier, hidden sources and UI limit. `request` and `response` contain the paired transport batches. Matching occurs locally against the complete decoded request, including any hidden-source clause. A receipt carries only the matching numeric ID, ordinal, projected grant, observed paging, count precision and ordered VINs. Unmatched requests and malformed pages increment separate counters. Missing or contradictory precision has a distinct outcome. The current panel permits only reviewed catalog words, service facets, simple make and year filters, card projection and the primary index. Supply additional individually reviewed templates when expanding coverage.

A receipt contains the returned page, which can differ from the accumulated displayed list. This offline projection does not attest that a browser really issued a request, that the account displayed the page, or that the index matched the candidate at that instant.

## Collection during the parallel run

Attach the observational callback to the browser's final physical requester inside `SearchRequestMemo`. Keep SDK response caching, partial-batch coalescing, direct routing, key rejection retry and normal search timing. Project only a successful response. Run projection outside the UI's critical path and discard late or malformed observations. Track counters for failures, memo hits, omitted requests and unavailable visibility evidence. For render evidence, observe the committed visible slice in `SearchPageContent`; correlate it with the network page locally and explicitly label restored and SSR-hydrated pages.

Send a bounded allowlisted receipt to the project's same-origin collector using a credentialless POST with `referrerPolicy: "no-referrer"`. Validate the same closed schema server-side, bound batch size and retention, and never forward request headers or bodies to analytics. Raw URLs, text outside the public panel, user identifiers, coordinates, ZIPs, visitor tokens, cookies, IPs and search keys stay outside the receipt. Refuse redirect forwarding. Enforce a fixed server-side sampling window and storage ceiling before enabling any collector. Use the project's private storage with an explicit expiration and verify cleanup. Browser evidence is client-supplied. Corroborate real traffic, count, timing and retained IDs with the Algolia log collector. Missing backend or provenance evidence remains unknown.

Measure uncovered classes alongside the supported panel. A difference in a private geo-dependent query cannot be classified from location-free receipts. Gate reporting must preserve the uncovered classes and the reason for omission. Independent live two-day and load evidence remain outstanding. This offline rehearsal adds $0/month.

On November 30, the panel grammar could express 20 of 48 complete historical request bodies. Seventeen included the self-service filter. Zero of those 20 supplied a complete archived hit page or a verified request-time grant. The historical check used a surrogate grant to measure request-shape coverage only. The synthetic browser SDK test issued the same search twice through the production memo. It sent one physical request, observed one complete two-VIN page, and returned the original answer to both callers. The tests also exercise facets, injected personal fields, conflicting precision and duplicate VINs. Old manufacturer serials currently fall outside the projection's modern VIN format and require separate coverage.
