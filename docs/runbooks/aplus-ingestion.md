# A Plus Auto LLC

See the current [source flags and census floors](provider-coverage-go-live.md).

Local source `aplus`, yard `nicholasville`, supplier `QQ91`. Source implementation
and verification use saved public captures. Shared registration and admission are
owned by the parent workflow. No production writes or enablement are implied.

## Published scope

The finite known source is every literal make/model link published under
`https://aplusauto.parts/parts/makes/`, unioned with native
`/latest-arrivals/` cards. The homepage has a different arrival presentation and
is used only for official ownership verification. Native model copy includes
vehicles awaiting part-out. The graph and badges do not establish an unseen
backend census or an atomic inventory snapshot.

The November 12, 2026 capture has 35 makes, 232 model controls and 1,226 native
model donor observations. Opening arrivals contain 42 cards and closing arrivals
contain 43. Their temporal required-identity union contains 43 observations.
The complete union has 1,269 observations: 1,222 accepted unique donors,
37 benign duplicate observations and 10 rejected occurrences across five
conflicting VIN groups. Required rejection is 0.7880%; duplication is 2.9157%.
All occurrences of native Nissan/Datsun versus Nissan, Mercedes-Benz versus
Mercedes, and Mercedes GL versus GLC conflicts are quarantined before canonical
make normalization. Their five valid VINs remain independent presence evidence.
No alias or preferred winner repairs a conflict.

Toyota 86 publishes badge 1 but explicitly returns no results. Its native h1
`Used toyota 86 Parts` binds case-insensitively to the published control. GMC
make badge 10 differs from its model badge sum 11. Badges remain diagnostics and
never remove observations or supply quality denominators.

The arrival-only Lexus stock 2856 supplies native 2024 LEXUS RX350 and VIN
`2T2BBMCAXRC032032`. Its exact native donor destination independently confirms
that identity and supplier ownership. Its component pagination stays within the
same donor and was not followed. The runtime does not fetch donor details or
invent a browse route from an arrival-only destination.

## Yard provenance

Official native pages identify A Plus Auto LLC at 2125 Catnip Hill Rd,
Nicholasville, KY 40356. Canonical native header phone is 859-710-6294; native
footer/URG alternate is 859-421-3043. No genuine unprotected email is supplied.
Website is `https://aplusauto.parts/`.

The qualified named-business Google/ASYD point is 37.9340629, -84.559118,
with accuracy unstated. The separate native address-feature map point
37.9352107, -84.5586449 is retained as evidence. External Maps phone
859-222-7028 is a separate observation. No tracking bridge or phone equality
is inferred. Physical qualification found no overlap with 261 accepted yards.
The excluded Lexington listing receives neither this census nor a second yard.

## Runtime contract

The connector reads official homepage ownership, latest arrivals, the make
directory and every literal make on every run. Model pages follow the shared
[model census](model-census.md) with `reuse: "never"`: every model page is read
on every run and nothing is carried. A model page is the only complete
VIN-bearing listing, and a donor crushed and another placed under the same
model keeps its badge, so an unchanged badge proves nothing about the cards.
Badge-only reuse (sweep slices and six-day carried pages) was removed for that
reason. The census from the terminal cursor of the newest accepted publication,
whether or not search published it, still supplies read reasons, expected
cards, closing floors and coverage references. On a normal incremental day the
reason is `new`, `count` (badge changed), `trigger` (an opening arrival names
the model but its last accepted page lacks that donor), `short`, or `daily`
otherwise. When the last accepted census is more than one day old, the reason
is `gap`. A missing, incompatible or corrupt census starts a cold census
(`cold`). Only owned HTTPS browse
URLs are allowed. It never fetches donor details, images, parts searches or
inferred routes. All supplier declarations must agree on `QQ91`. Complete
HTML, native owner, physical address and a recognized native phone are checked.
Phone equality across surfaces is not required. HTTP must be complete,
unredirected 200 text/html. Failures receive no automatic retry.

Closing controls repeat ownership, the make directory and every model read
this run whose cards differ from its badge or fall below its expected cards.
Make menus and arrivals are not re-read at closing. Other model pages are not
re-read at closing; they are read again on the next run. Changed closing
fingerprints stop emission. A short page whose closing re-read matched in a
normal incremental run is stored as confirmed; cold, gap and outage full reads
confirm none. These controls do not claim
simultaneous stability of every unrefetched model page. Explicit empty
pages must bind their native h1 and lack donor continuation.

[Model census](model-census.md) holds the shared rules for gap reads, short
pages, the 97% replay floor and the outage path. A Plus specifics:

- The badge floor is 95% (`APLUS_MINIMUM_BADGE_COVERAGE`), because published
  model counts matched model cards exactly in every observed census (1,133 of
  1,133 on 210 models).
- Closing confirms short pages on normal incremental runs. A confirmed short
  page is still read on the next run (`daily`). Closing skips it while it
  repeats its confirmed evidence and re-reads it once it changes, so a change
  on it stops emission.
- With the November 12 graph (35 makes, 232 models), every run (cold, gap or
  incremental) costs 270 opening GETs (38 fixed opening GETs and 232 model
  pages) plus two closing GETs and one closing re-read per short page that is
  new, unconfirmed or changed.

Chunks perform at most eight serial GETs under a three-minute deadline.
Each request and complete body share a 20-second deadline. Transport waits
1.6 seconds after body consumption on success and failure, including across
chunks. Runs stop at 1,024 GETs. Bounds are 2 MiB HTML, 4 MiB cursor,
64 makes, 512 models, 128 models per make, 1,000 cards per page and
10,000 raw model rows. Exceeding a bound preserves prior inventory.

`AplusCursor.initial`, `.parse` and `.serialize` hold a strict source-tagged,
checksummed contiguous traversal prefix. The wire bound applies before JSON
decoding. Cursors contain native tuples, controls and fingerprints, without
HTML or canonical vehicle arrays. Checksums detect corruption, not tampering.

Native VIN or supported older serial, year, make/model, owned destination and
verified yard identity are required. Required fields never come from VIN
inference. Native menu make context delimits the supplied Make/Model label.
For arrival aliases absent from the menu, the pinned provider `formatPartURL`
substitutions delimit only an exact match to the entire supplied label.
Missing or contradictory native YMM cannot be repaired from route tokens.
Same-card inquiry contradictions stop the source before callbacks.

Stock, image, date, color and yard position are optional. Missing, unusable,
repeated or contradictory optional values become null without rejecting the
donor. A stock that contradicts the native destination becomes null. Dates must
be genuine calendar dates. Only the primary card image is metadata; hidden
galleries are separate photographs. Images must bind usable native stock under
the QQ91 CloudFront prefix. Conflicting supplied optional values across accepted
observations become null, including temporal arrival disagreements.

All required VIN/YMM conflicts and destination collisions are classified before
callbacks. Paused chunks emit no inventory, accounting or VIN presence.
Completion supplies disjoint accounting and valid rejected VIN presence.
Callback failure supplies no completed checkpoint. The source floor is 407
accepted donors. Existing 10% rejection, 25% duplicate and downstream 50% drift
guards apply.

## Verification

```sh
bun test src/server/ingestion/aplus-*.test.ts
```

Focused tests cover native parsing, numeric punctuation, explicit empty h1
binding, supplier/owner checks, optional repeated fields, native arrival alias
boundaries, all-occurrence conflict quarantine, quality guards, serialized
resumption, closing changes, HTTP envelopes, wire bounds and callback failures.
Census tests cover daily reads of every model page (including a donor replaced
under an unchanged badge), short page confirmation, the badge and replay floors,
and the gap and outage paths.
`scripts/soak-aplus.ts` counts and discards results while round-tripping cursors.
It owns neither transport nor source admission.
