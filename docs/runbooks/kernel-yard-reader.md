# Kernel yard reader

Reads the eight URG yards that sit behind a Cloudflare check (tenants with
`transport: "boat"` in `urgiis-configuration.ts`) through one hosted
[Kernel](https://www.kernel.sh) browser. Code:
`src/server/ingestion/kernel-yard-reader.ts`.

## How it runs

- The browser uses Kernel's own macOS identity (`fingerprint: {os: "macos"}`),
  its challenge handling and its managed proxy. Do not set a user agent:
  replacing it worked until December 2026 and is what fails now. Kernel's Linux
  identity is refused outright, and without the proxy two yards side by side
  never cleared.
- The crawler container keeps one browser across the chunks of a pass (about
  seven minutes), so a night opens several. Non-browser HTTP/proxy yards finish
  before the Kernel browser opens (unless every unfinished non-browser yard is
  waiting on a `Retry-After` cooldown), so it is never billed at partial
  utilization. Each yard has its own tab, so all eight challenged yards
  (`URGIIS_ACTIVE_BOAT_TENANTS` = 8 in Kernel mode, 3 in Boat fallback) share
  one billed browser. Eight is used instead of six because active yards advance
  in lockstep per 10-page chunk and daily Boat rotation places Stroud in slots
  7 or 8 on two of eight UTC days: at six tabs, steady-state climbs to ~36-43
  minutes ($0.31/night avg, $0.34/night max) and catch-up to ~53-63 minutes
  ($0.46/night avg, $0.50/night max), whereas eight keeps steady-state around
  ~30-34 minutes ($0.24-$0.27/night) and catch-up around ~45-48 minutes
  ($0.36-$0.39/night). In addition, `shared-provider-host.ts`'s six-lane cap is
  bypassed in the Cloudflare container, and Kernel tabs live until the browser
  closes so six active yards would still open tabs 7 and 8 inside a pass once
  earlier yards finish. Each yard is read one page at a time, with its
  `pacingMs` between pages enforced inside the reader (up to
  `URGIIS_CHUNK_PAGES` = 10 pages per chunk within the 90-second start window,
  with no duplicate trailing client sleep).
- A yard is opened by loading its makes page, which runs the check, usually in
  five to ten seconds (up to 35 seconds). Opening checks serialize per browser
  so tabs do not fight over the single display/solver and a bad browser retired
  by one yard does not spend another yard's daily replacement. Each yard's
  per-request `timeoutMs` starts once it acquires the open turn (not while
  waiting in line), and if the outer chunk deadline or abort fires while a yard
  is still queued in `openTurn`, it returns a non-terminal deferral
  (`YardReaderDeferred` -> `ProviderTurnDeferred`) instead of marking the yard
  blocked. Its pages are then fetched concurrently from inside each opened tab.
- Once no unfinished challenged yards remain, the container deletes the browser
  immediately so it does not sit idle during hand-over or staging. At the end of
  a pass the Worker also asks the container to delete its browser
  (`POST /browsers/release`) before it destroys the container. If that fails,
  Kernel deletes the browser after two idle minutes, which are not billed. Kernel
  has no maximum age, so the reader itself replaces a browser after 20 minutes.
- Kernel allows eight named tabs in one browser, and there are eight yards. A
  ninth yard needs a second browser first: Kernel refuses the tab (HTTP 409).
- Do not move these yards to the autonomous containers yet. Each yard would get
  its own browser there, and the containers would not see each other's spending.

## The backup browser

A yard whose check does not clear in Kernel is read through
[TinyFish](https://tinyfish.ai) for the rest of that UTC day
(`backup-yard-browser.ts`): its own browser, the service's own identity and its
own US proxy. The other yards stay in Kernel's browser.

- Only the check moves a yard: one that does not clear, or that its pages keep
  meeting. A site that is down stays with Kernel's rules below.
- TinyFish clears the check only when its box is clicked, so the open script
  clicks it 8, 16 and 26 seconds after the landing page loaded, for as long as the
  check stays, and waits up to 40 seconds in all. In tests on January 1, 2027 no
  open cleared without the click (0 of 3) and every open with it did: 13 of 13
  through TinyFish's own US proxy, which the crawler uses, and 1 of 1 through
  Evomi (14 of 14 in all, across all eight yards, 17 to 28 seconds each). Kernel's
  own open does not click.
- It gets one try. If the check does not clear there either, or its pages keep
  meeting it, the yard stops for the day and keeps its cars. It also stops at its
  fourth failed open or read there in a day (`kernel-yards:backup-failed:<host>:`).
- A pass opens one backup browser for the yard, at most eight a day. It opens
  while the other yards go on reading. Pacing and pages are the same as in Kernel.
- The key is `TINYFISH_API_KEY`. Without it, or when TinyFish does not give a
  browser, the yard follows Kernel's rules below, also after it had moved. After
  three such refusals in a day (`kernel-yards:backup-refused:all:`) TinyFish is
  not asked again. When it answers that the account has no credit (HTTP 402), one
  answer is enough (`kernel-yards:backup-unavailable:all:`). It costs nothing and
  counts against no yard. After a top-up, remove that row to use TinyFish again
  the same day. A browser that Kernel closed is replaced at Kernel.
- It costs $0.002 a minute, with no charge for traffic. It counts against URG's
  caps below: its ledger row (`kernel-yards:backup-browser:<host>:`) lasts as long
  as its cost would buy of a Kernel browser. When TinyFish may have made a browser
  but did not give it to us, it counts for the free tier's full 15 minutes, $0.03.
  When the reader drops a browser and TinyFish does not confirm the stop, its time
  so far counts plus the 5 minutes it stays up unused, $0.01 more.
- The account's balance: `GET https://agent.tinyfish.ai/v1/wallet` with the same
  key. Nothing in the crawler reads it, so check it by hand and warn the owner
  when it is below $3.
- A browser is stopped with `DELETE https://api.browser.tinyfish.ai/<session_id>`.
  The Worker's release at the end of a pass stops it too. If that is lost,
  TinyFish ends it after 300 seconds without use (`timeout_seconds`), and bills
  until then. So the reader replaces a browser left unused for 270 seconds. The
  free tier also ends any browser after 15 minutes, used or not, so one is
  replaced after 12. Neither replacement counts as a failure of the yard.
- Logs: `kernel_yard_backup` when a yard moves, `kernel_yard_backup_failed` when
  TinyFish gave no browser. To send a yard back to Kernel the same day, remove
  its `kernel-yards:backup:<host>:` row.

## When a yard does not open

Without a backup browser:

- A freshly booted browser that fails before opening any yard spends a bounded
  daily bad-boot allowance (`kernel-yards:bad-boot:<day>:`, up to three per UTC
  day) rather than spending the first yard's per-host replacement marker, unless
  the same read immediately fails on the replacement browser too. Once that
  daily bad-boot allowance is spent, or once a browser has opened at least one
  yard, a yard that stays on the check for 35 seconds, or whose browser Kernel
  closed, gets one per-host new browser (`kernel-yards:replaced:<host>:`). If it
  needs another on the same UTC day, it stops: the run blocks that tenant
  immediately (including during closing), keeps its cars, and later reads that
  day are refused without visiting the yard. Yards that were waiting on an
  already-retired browser move to the replacement without spending their own
  daily replacement, and retiring an expired browser sets `browser.retired`
  synchronously before any ledger read so concurrent expired tabs never spend
  two replacements on one browser.
- If two yards in a row do not open and none has, the run leaves the rest alone
  (`URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD`).
- When Kernel has no room for a browser (HTTP 429 or 529), these yards wait with
  their progress kept, asking at most once a minute, and the other URG yards go
  on. After ten minutes without room they give up for the day: URG publishes as
  one run, and the Worker drops a run's progress after five passes in a row that
  got nothing done.
- A failed page is read again like any other. A yard gets a new browser when its
  makes page fails four times in a row, or its pages meet the check more than
  three times in one browser.
- A chunk reports its spending and its stops only in its reply. So the Worker
  first saves a row for the whole chunk (`kernel-yards:chunk:<run>`), and empties
  it when the reply arrives. A row left with a length is a lost reply: it counts
  as spend, and three in a UTC day stop all eight yards until the next. Any lost
  URG chunk counts, also one that read other yards.
- That row is written before and after each URG chunk, and R2 takes about one
  write a second to one object. A refused write waits 1.1 seconds and is tried up
  to three more times, about seven minutes over a night. If the ledger still
  cannot be read or saved, the chunk runs without Kernel: these yards fail that
  read, and the other URG yards go on.
- Replacements, bad fresh boots, and stops are zero-length rows in the Kernel
  ledger (`kernel-usage/v1/urgiis/<month>.json` in R2, ids
  `kernel-yards:replaced:`, `kernel-yards:bad-boot:<day>:`, and
  `kernel-yards:stopped:`), so a restarted container cannot start over. To let
  a stopped yard run again the same day, remove its `stopped` row.

## Spending

- `kernel-usage.ts` caps URG at $0.90 a UTC day ($1.50 on January 2, 2027 only)
  and $12 a month. At either cap,
  or when the ledger cannot be read, no browser is used and the yards keep their
  cars. A chunk that already started can pass a cap by a few cents.
- The Kernel account has a card on file. After its $5 monthly credit it keeps
  charging, up to the cap set in its dashboard ($15 since December 30, 2026). At
  that cap every Kernel source stops, so a test keeps all our caps together within
  the $20.
- The account's own figure: `GET https://api.onkernel.com/org/usage`.

## Logs

One JSON line per yard and chunk, `event: "kernel_yard_chunk"`: `host`, `opened`
(null when it was already open), `opens`, `pages`, `seconds` and `usd`, that
yard's share of the browser. `kernel_yard_browser_replaced` names the yard and
why. Kernel's own error texts are left out, because they can name a session.

## Measured on December 30, 2026

Premier's full census through the production crawl code, publishing nothing: 350
pages in 28 minutes, one browser opened once, $0.23. It found 2,824 cars; the
site held 2,823 from December 29, and 2,821 were the same. A page takes about 4.8
seconds with its pause. At about 1,180 pages a day for all eight yards (Stroud's
pause is longer), three at a time, that is an estimated $0.30 to $0.40 a day.

The same figures, added up per yard for the whole run, are in the run's
diagnostics as `yardReads`: `GET /diagnostics/<day>/urgiis` on the ingestion
Worker, with the operator key.

## When yards are not read

After any source publishes, `unread-yards.ts` looks for yards that still show
cars but were not published that day, and sends one `ingestion.yards_unread`
event to Back Office with the yards, why, and how old their cars are.

- URG yards the run gave up on are reported the first time. Every other yard is
  reported once it missed two of its source's publications. That includes the
  sources on the unified engine, which mark a yard they could not read
  `preserved`, not `blocked`.
- It repeats once a day, weekly after seven missed publications, and says when a
  yard is back.
- It does not depend on the reader, so it also covers Boat, and yards that were
  never tried.
- Yards held by the drop guard are left out: they were read, and
  `ingestion.yard_drop_preserved` has already said so. A source that does not
  publish at all has its own alert too (`ingestion.source_exhausted`).

## Falling back to Boat

Set `URGIIS_CHALLENGE_READER` in `browser-providers.ts` to `"boat"` and deploy.
Only the chosen reader is built, so the two never run together. Checkpoints
always accept up to eight active yards (and mixed HTTP+Boat checkpoints) on
parse regardless of mode, so switching between Kernel and Boat mid-run preserves
saved progress while Boat schedules at most three challenged yards per chunk.
See [Boat reader](boat-reader.md).
