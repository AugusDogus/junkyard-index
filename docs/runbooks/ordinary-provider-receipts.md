# Ordinary provider receipts

Central, Weber Brothers and Fenix retain the UTF-8 text their bounded
readers supply to their parsers. Undici diagnostics witness the original
send, response status and completion on the same socket request.
Archive capture adds no supplier traffic. Existing request gates, timeouts,
retry classifications, body limits and ingestion acceptance still apply.

Capture requires both code enrollment and the production Vercel
`ORDINARY_PROVIDER_RECEIPT_SOURCES` allowlist. The default is off. Keep this
setting empty until the ordinary evidence window is explicitly requested.
The enrolled sources are `central`, `pratt`, `northwest`, `partsgalore`,
`army`, `weberbrothers` and `fenix`. Northwest uses a Chrome DevTools
request witness for its existing browser transport. Pratt uses the same validated-body hooks on its
direct Node fetch. Calton uses its separate `CALTON_PASSIVE_CAPTURE=true`
flag and existing writer. All collectors run inside the ordinary Workflow
step. Existing crons and Vercel inventory ownership remain in place.

Weber Brothers and Fenix also retain byte length, SHA-256 and BOM presence
for the original UTF-8 response content after HTTP content decoding.
`ordinaryProviderUtf8` reconstructs those bytes from parser text.
Fenix records the physical yard code to distinguish responses at shared URLs.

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
Each captured winning chunk adds one write and one readback. A Weber
Brothers crawl can add hundreds of each and a Fenix crawl can add dozens.
Measure compressed size and readback traffic during an authorized capture.
Capture off adds no recurring spend.
