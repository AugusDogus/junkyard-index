# Buyer walkthrough

A phone (390x844, touch, iPhone user agent) and desktop (1440x900) walk
through the buyer flows, with a PASS/FAIL per check, a screenshot per step,
a JSON report and the console errors. It spends no Algolia searches.

```sh
bun scripts/walkthrough/run.ts --target all --out ~/.cache/junkyard-index/walkthrough/runs/today
```

- `--target live` runs the guest flows against https://junkyardindex.com.
- `--target local` builds `--ref` (default `origin/main`; fetch it first) in
  its own worktree and runs the signed-in flows against `next start`.
- `--target local-guest` runs the guest flows on that local build, so a
  branch can be checked before it ships (`--ref my-branch`). Combine
  targets with commas: `--target local,local-guest`.
- `--target all` (default) runs live and local. `--flows` and `--devices`
  narrow a run.

It exits 1 when any check fails. Read `summary.txt` first; `report.json`
holds every check's detail, data, screenshot paths and the console errors.
Install Chromium once with
`bun node_modules/playwright-core/cli.js install --only-shell chromium`.

## Why it costs nothing

- Every request to `*.algolia.net`, `*.algolianet.com` and `*.algolia.io` is
  answered by a context-level route from `fixture/vehicles.json`. Chromium
  also resolves no Algolia host, so a request that skipped the route could
  not leave the machine. The run counts requests the browser started against
  those it answered and fails if any escaped.
- Since #357, guest searches on /search run only in the browser, where the
  route catches them. `/api/search-key` mints keys locally and is free.
  Desktop and phone use browser user agents so the site treats them as
  people, not crawlers.
- The local build reads only the primary checkout's `.env.local` (the dev
  database), never its `.env` (production). Algolia, Polar, Resend, PostHog,
  Upstash, Blob, Hyperbrowser, Discord and the Better Stack heartbeat get
  values no service accepts. A Node DNS block refuses Algolia hosts (and
  logs any try; the run fails on one), and Sentry source map upload is off.
- Nothing signs up or signs in. Signed-in flows fake `/api/auth/get-session`
  and every tRPC call in the browser; any unfaked call fails a check.
- Product photos (`/api/inventory-photos/*`), PostHog, Sentry's tunnel,
  Vercel Analytics and Google Ads get empty answers, so runs neither run the
  image proxy nor show up in analytics.

## Signed-in pages

/search and the header read the session on the server, so they cannot be
faked against production. The local build applies `SCAFFOLD` in
`local-server.ts` to its own worktree only (`~/.cache/junkyard-index/walkthrough/local-build`
by default): with `WALKTHROUGH_FAKE_SIGNED_IN=1`, a request carrying the
`walkthrough_signed_in=1` cookie renders /search signed in and the header
shows a fake buyer (requests without it render as guests), while the plan lookup and server search
still follow the real (absent) session. The edits never touch `src/` in a
checkout and never ship, which is safer than a committed switch that a
stray production env var could turn on. When the code it replaces changes,
the run fails "local production build serves" naming the file; update the
replacement text.

The build is cached per commit and scaffold, so a repeat run on the same
`origin/main` starts in seconds. It uses the primary checkout's `.env.local`
(the dev database) for page data.

## Checks

Guest, live: homepage, `/map` (framing, held two-finger pinch in and out,
zoom taps, wheel and buttons with every marker canvas draw logged), /search
typing and submit, a vehicle card, sticky header and search bar after
scrolling, Sort and the Filters drawer or panel opened after scrolling, a
filter reaching the URL, chips (clipping and cover of their focus ring),
Clear all staying cleared, Back and Forward one press per search, and
directory pages from a state through a yard model page.

Signed in, local: Saved searches opened after scrolling (header stays),
opening a saved search (one URL, one history entry, results, one Back),
the account menu (Sign out last, avatar inside its ring, focus ring only
after keyboard use) and the Save search dialog.

Chromium stands in for iOS Safari: the map framing check catches a frame
that misses the yards, but not a CSS declaration only Safari drops
(`src/lib/yard-map-css.test.ts` covers that).

## The fixture

`fixture/vehicles.json` holds about 500 live vehicles, shaped as Algolia
stores them, with no personal data (vehicles and public yard details only).
Rebuild it with SELECT-only reads of the production database:

```sh
FIXTURE_TURSO_DATABASE_URL=... FIXTURE_TURSO_AUTH_TOKEN=... SKIP_ENV_VALIDATION=1 \
  bun --conditions=react-server scripts/walkthrough/build-fixture.ts
```

`bun test scripts/walkthrough` covers the mock search.
