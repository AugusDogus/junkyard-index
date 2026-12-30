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
- The crawler container keeps one browser across chunks. Each yard has its own
  tab, so up to three yards (`URGIIS_ACTIVE_TENANTS`) share one billed browser.
  Each yard is read one page at a time, with its `pacingMs` between pages.
- A yard is opened by loading its makes page, which runs the check, usually in
  five to ten seconds. Its pages are then fetched from inside that page.
- Kernel deletes the browser after five idle minutes. Idle time is not billed.

## When a yard does not open

- A yard that stays on the check for 25 seconds, or whose browser Kernel closed,
  gets one new browser. If it needs another on the same UTC day, it stops: the
  run blocks that tenant, keeps its cars, and later reads that day are refused
  without visiting the yard.
- If two yards in a row do not open and none has, the run leaves the rest alone
  (`URGIIS_BOAT_CIRCUIT_BREAKER_THRESHOLD`).
- Replacements and stops are zero-length rows in the Kernel ledger
  (`kernel-usage/v1/urgiis/<month>.json` in R2, ids `kernel-yards:replaced:` and
  `kernel-yards:stopped:`), so a restarted container cannot start over. To let a
  stopped yard run again the same day, remove its `stopped` row.

## Spending

- `kernel-usage.ts` caps URG at $0.90 a UTC day and $12 a month. At either cap,
  or when the ledger cannot be read, no browser is used and the yards keep their
  cars. A chunk that already started can pass a cap by a few cents.
- The Kernel account has a card on file. After its $5 monthly credit it keeps
  charging, up to the cap set in its dashboard ($10, seen December 30, 2026). At
  that cap every Kernel source stops, so URG's cap leaves the others $3 of the $15.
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

## Falling back to Boat

Set `URGIIS_CHALLENGE_READER` in `browser-providers.ts` to `"boat"` and deploy.
Only the chosen reader is built, so the two never run together. See
[Boat reader](boat-reader.md).

## robots.txt

Read on December 30, 2026 for all eight yards: general crawlers may read the
makes, model and arrivals pages, with no crawl delay. Several name AI crawlers
(such as GPTBot, CCBot and ClaudeBot) with a delay or a ban; this crawler is none
of them. Check the file again before adding a yard.
