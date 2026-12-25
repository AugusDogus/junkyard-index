# RTP Pick-A-Part ingestion

See the current [source flags and census floors](provider-coverage-go-live.md).

Source: `rtp`. The connector admits Lexington KY (native YardSmart ID `595`),
Maiden NC (`1189`), Hebron KY (`232`), Louisville KY (`265`) and Savannah TN
(`298`). It runs unless `ingestion-source-rtp` serves false.

## Public inventory contract

Official inventory pages publish the location directory and public AJAX/CSRF
configuration. Fetch a fresh context for each checkpoint. Use the native
`integrations.yardsmart.yard_id`, which must match the inventory form's hidden
yard field. The site's separate location identifiers are not inventory IDs.
Require active locations, verified native IDs, state and official URLs, complete
address/phone/postal metadata, and valid published coordinates. Email is nullable.

POST `https://upullandsave.com/wp-admin/admin-ajax.php` with URL-encoded
`action=inventory`, `api_call=getInventoryDatatablesArray`, the public nonce,
and native DataTables fields. Request 100 records, ascending `stock_number`,
with the year/make/model/search filters unset and `params[log]=false`.
Use the truthful `User-Agent: JunkyardIndex/1.0`.

Require stable `recordsTotal`, equal `recordsFiltered`, echoed `draw`, exact
page sizes, correct yard identity, distinct page record IDs, and strictly
increasing padded stocks across resumed checkpoints. Reject oversized,
partial, redirected, malformed or contradictory responses. The boundary schema
discards staff identifiers, internal events and notes. Public CSRF state stays
in memory and never enters product data, cursors or logs.

Two native pages form a normal checkpoint. Requests are gated at 1.5 seconds,
time out after 20 seconds, and have at most two bounded retries for retryable
statuses/timeouts. HTTP 403 fails immediately. A checkpoint has a four-minute
outer timeout. Failed checkpoints return no advanced cursor.

## Field quality and reconciliation

Emit only active, set vehicles with valid VINs or genuine pre-1981 serials,
year/make/model and verified physical yard ownership. Color, stock, photo,
source set-date and row are optional. Preserve valid native values and use null
for absent or invalid optional metadata. Photo URLs must match the trusted origin and
`/yardsmart/<yard>/<record>/<image>.jpg`. No URL construction or logo fallback.
Preserve the source calendar date at UTC midnight; its naive set-time does not
establish an acquisition timestamp. Optional engine/trim/transmission and
parts/pricing fields stay null.

Records missing required fields are rejected. Independently valid VINs provide presence
observations only. Explicitly inactive records are excluded without presence
protection. An unrecognized active status cannot emit a listing. Each yard must
finish with complete vehicles and at most 10% rejected available records.
Rejection/exclusion/emission counts survive checkpoint resumes. Existing global
duplicate, rejection and prior-run drift safeguards also apply, with a minimum
of 1,000 unique complete vehicles for this source.

The source stock is also the verified pagination ordering key. A missing or
invalid ordering key fails the checkpoint because complete enumeration cannot
be established. Optional canonical stock does not relax this source-level guard.

The public site provides year/make/model filtered inventory destinations, not
individual donor pages. `detailsUrl` uses the native filter route and the site's
`helpers.encodePath` replacements, followed by URL encoding. A live Lexington
2010 Chevrolet Tahoe filter returned HTTP 200 on November 11. Do not describe
these links as unique donor detail pages.

## Qualification

A required-field quality decline must still reject the source rather than
silently omit a yard.

```sh
bun run soak:sources -- --sources=rtp --cycles=1
bun test src/server/ingestion/rtp-connector.test.ts src/server/ingestion/rtp-transform.test.ts
```
