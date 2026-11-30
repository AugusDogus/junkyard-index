# Chesterfield offline inventory replay

Chesterfield accounted for 17,025 of 85,274 charged dispatches in the November 30 UTC capture. Pull-A-Part followed at 14,109, Pontiac at 7,751, BYOT at 6,695 and Weber Brothers at 6,169. Chesterfield's 543 reports cover uploads from 07:01:20 to 11:05:30. Its source published once. The production releases at 06:24 and 09:26 UTC and the pinned behavior reference contain identical Chesterfield connector, photo and parser files.

| Destination | Sends | Recorded responses | Attribution |
| --- | ---: | --- | --- |
| chesterfieldauto.com | 3,183 | 3,183 HTTP 200 | One operator's directory and catalog queries return donors from Richmond, Fort Lee and Southside together. |
| api.yardsmartapp.com | 2,307 | 2,307 HTTP 302 | Signed donor photo references lead to storage. |
| cap-uploads-production.s3.amazonaws.com | 2,307 | 2,307 HTTP 200 | Photo content. Bind each accepted photo to the donor's native yard and stock. |
| Private Vercel Blob host | 4,614 | 2,307 HTTP 404, 2,307 HTTP 200 | Project storage. Five sources used this host in the capture. |
| vercel.com | 4,614 | 4,614 HTTP 200 | Project storage operations. Two sources used this host. |

All 17,025 sends used HTTP. The collector recorded zero 429s, challenges, unanswered dispatches and yard labels for Chesterfield. It recorded host and status. Those fields do not identify which native URL ran or which yard owned a particular photo. Shared catalog requests need one operator host budget. Photo attribution requires the native donor relationship. Project storage traffic should be reconciled separately from yard budgets.

## Archive and product result

The November 12 qualification archive retained 226 original chunks and 2,534 independently hashed HTML responses. Each chunk reopened its session. The 2,308 POSTs covered 2,138 distinct make/model searches. A row-boundary resume can repeat a POST and must verify the ordered page description before using its cursor. The candidate reads the original session form, verifies its three published yard addresses and map pins, and enumerates all 73 separately recorded model-directory forms. The resulting query sequence and 120 controls from the original newest-cars page are checked against the saved checkpoint. Each inventory POST must echo its requested native make/model selection and full year range.

| Yard | Accepted | Rejected | Accepted without a photo |
| --- | ---: | ---: | ---: |
| Richmond | 1,026 | 1 | 8 |
| Fort Lee | 591 | 1 | 2 |
| Southside | 620 | 5 | 1 |

The original query bodies contain 2,269 observations, including 25 repeats. The candidate rejects a changed repeat, conflicting VIN owner, conflicting photo owner, truncated document, missing result page or changed preserved photo. The private oracle compares all 25 canonical fields of the 2,237 admitted vehicles and checks the seven rejected observations, duplicate count and protected VINs. Archive replay earns zero live gate days.

Run in an isolated worktree with the pinned references populated and dependencies installed. Use an empty private directory for the prepared archive. The qualification input is the original `.scratchpad/coverage` directory. The second command executes the pinned legacy connector against only recorded HTTP bodies and fully decodes each retained image.

```sh
python scripts/rewrite/chesterfield-archive.py "$private_coverage" "$prepared"
bash scripts/rewrite/chesterfield-golden.sh "$prepared"
cd edge
CHESTERFIELD_REPLAY="$prepared" bun test packages/crawlers/src/chesterfield/replay.test.ts
```

## Runtime and live prerequisites

The ordinary connector submits a same-session HTML form. The cookie jar and form verification state stay in memory. Each client request has a 20-second limit. The connector's rate limiter allows one request per 1,600 milliseconds within a chunk. The durable caller sets the chunk request budget, with at most 32 sends supported, and the connector enforces a three-minute chunk deadline. An unresolved page or photo error leaves the last validated checkpoint. Operators need actual request timestamps and cooldown evidence across runs and stacks before deriving the shared daily ceiling.

Replay read 70,323,440 bytes across unique query pages and 126,756,132 bytes across 2,226 preserved photos. The largest native query was 462,362 bytes and the largest retained photo was 326,734 bytes. The observed legacy policy replay's largest serialized checkpoint was 891,745 bytes. One local Bun candidate replay took 20.978 seconds and peaked at 187,204 KiB RSS. Cloudflare isolate memory, CPU, native egress, pacing and accepted days still need deployment measurements.

The snapshot reader consumes prepared receipts. A live integration must establish the complete current directory, checkpoint sessions and catalog progress, admit and meter every native request and photo redirect, and decode new photos fully under the legacy 4,000,000-byte and 16-million-pixel ceilings. The production image verifier uses Sharp. The archive proves delivery identity only for previously decoded and verified content. Browser dispatch count was zero. Worker or Container placement for the image verifier remains unmeasured.

The offline port creates no live infrastructure. Incremental fixed cost is $0/month.
