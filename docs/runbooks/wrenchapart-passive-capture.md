# Retain one ordinary Wrench-A-Part crawl

Set `WRENCHAPART_CENSUS_DAY` to the approved UTC date on the production legacy deployment. On that date, the ordinary crawler retains the decoded bytes of each successful directory and yard response. The normal HTTP request and retry path supplies the bytes. The directory request is host-level, and existing catalog dispatch telemetry labels its numeric yard.

The private Blob prefix is `wrenchapart-observations/<day>/<runId>/`. Each `chunks/<locationId>-<sha256>.json.gz` file contains one directory, one catalog, and their response receipts. The SHA-256 in the filename covers the stored gzip bytes. Each response's SHA-256 covers the decoded HTTP body before JSON parsing.

Only a winning durable checkpoint carries its chunk receipt into the accepted source snapshot. A second private object, `accepted-<sha256>.json`, names the ordered winning chain and the SHA-256 of its sorted VIN and yard pairs. Its digest covers the stored UTF-8 JSON. An upload failure or incomplete chain withholds replay evidence independently of ordinary ingestion. The accepted source receipt marks validation. The parent run's actual publication timestamp and accepted source row are required for release.

The capture adds $0 fixed monthly charges. An ordinary seven-yard pass attempts seven private Blob uploads and uncached verification reads, plus one pair for the accepted receipt. Request, stored byte and transfer charges use existing Blob rates. Retain the approved private copy and remove exact captured keys after the comparison closes.

Read the published parent and accepted source timestamps and counts through the trusted legacy database environment. The command writes only a compact control document.

```sh
bun scripts/rewrite/capture-wrenchapart-control.ts "$run_id" > "$control_json"
```
