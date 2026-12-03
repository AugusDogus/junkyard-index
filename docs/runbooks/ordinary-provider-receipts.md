# Ordinary provider receipts

Central uses the shared Node HTTP client to retain the UTF-8 text its
bounded reader supplied to the parser. Undici diagnostics record the
original send, response status and completion on that same socket request.
Archive capture adds no supplier traffic. Existing request gates, timeouts,
retry classifications, body limits and ingestion acceptance still apply.

Capture requires both code enrollment and the production Vercel
`ORDINARY_PROVIDER_RECEIPT_SOURCES` allowlist. The default is off. Keep this
setting empty until the ordinary evidence window is explicitly requested.
The enrolled sources are `central`, `pratt`, `northwest`, `partsgalore`
and `army`. Northwest uses a Chrome DevTools request witness for its
existing browser transport. Pratt uses the same validated-body hooks on its
direct Node fetch. Calton uses its separate `CALTON_PASSIVE_CAPTURE=true`
flag and existing writer. All collectors run inside the ordinary Workflow
step. Existing crons and Vercel inventory ownership remain in place.

After the ordinary cursor checkpoint wins its guarded update, the collector
addresses one gzip segment under
`ordinary-provider/v1/<source>/<runId>/<pagesBefore>-<pagesAfter>/<sha256>-<uuid>.json.gz`.
Each segment contains the Workflow step attempt, before/after cursor digests,
page counts, checkpoint VIN/yard and observed VIN digest, witnessed requests
and original parser text. It never stores request headers or POST bodies.
The private Blob is written immutably and verified by readback. A missing
archive leaves the ordinary crawl untouched and holds that day's replay.

Use `compileOrdinaryProviderArchive` with the accepted source row's original
`start_cursor`, winning `next_cursor`, and `pages_processed`. The parent run
must independently carry the ordinary inventory publication stamp. Load every
private segment under that source and run prefix. Compilation refuses gaps,
forks, digest mismatches and ambiguous or incomplete body evidence. Its
ordered checkpoint list retains the witnessed retries and checkpoint
membership digests. It does not cover sends outside winning checkpoints.
Use the ordinary crawl reports for complete physical request accounting.

The December 2 winning Central cursor reconstructed 535 model pages, 6,542
donor rows, 560 rejects, 20 valid rejected VINs and 5,982 published vehicles.
All independently read active VIN, year, stock, destination and yard values
matched. That historical crawl had no retained physical body archive.
Its 588 dispatches cannot be retrospectively certified from compact cursor
tuples. A Node loopback TLS test exercised the capture, winning cursor chain,
unchanged inventory and traffic across enabled and disabled runs, a retried
503, and archive rejection on a gap or fork.

Each enrolled Central crawl adds about 74 private Blob writes and 74 readbacks
at eight pages per successful chunk, plus storage for the compressed text.
Actual storage and readback traffic will be measured when a capture is
authorized. This change adds no recurring spend with capture off.

## Public VinPlus API providers

The `joliet`, `pickers`, `pipes`, and `uwrench` sources use the private
ordinary capture allowlist. Keep these entries absent until a readback window
is authorized. The capture adds no supplier traffic. It stores only bounded
200 parser text and request hashes from the winning step, with no headers or
request body. Each source has an exact request-method and endpoint roster.

Pipes counts every completed control as a page. Joliet and Tri-State count
their POST selectors, with additional native owner, configuration and
analytics guard documents retained in order. Pickers counts its native
make POSTs and exact VinPlus selectors. Its directory, app, owner and
configuration GETs are guard documents.

Download the private segments under their original Blob path. Run
`bun scripts/rewrite/close-vinplus-public.ts <source> <ordinary-run-id>
<download-root> <new-output-directory>` using the existing read-only Turso
credential. The closer requires a scheduled, accepted source row with an
ordinary publication timestamp and the actual terminal cursor. Keep the
output private. The candidate consumes an independently approved manifest
digest and its content-addressed bodies after importing the verified source
baseline.

The Dec 1 day had 2,482 sends across these sources. It had no accepted Joliet
publication. The still-running guard and source retries add no new requests
from capture. There is one private Blob write and readback per retained
checkpoint. Actual storage and capture completeness need an ordinary window.
