# Buyer walkthrough

A phone (390x844, touch, iPhone user agent) and desktop (1440x900) walk
through the buyer flows, with a PASS/FAIL per check, a screenshot per step,
a JSON report and the console errors. It spends no Algolia searches.

```sh
bun scripts/walkthrough/run.ts --out ~/.cache/junkyard-index/walkthrough/runs/today
```

It runs the guest flows against https://junkyardindex.com. `--flows` and
`--devices` narrow a run.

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
- Product photos (`/api/inventory-photos/*`), PostHog, Sentry's tunnel,
  Vercel Analytics and Google Ads get empty answers, so runs neither run the
  image proxy nor show up in analytics.

## Checks

Homepage, `/map` (framing, held two-finger pinch in and out, zoom taps,
wheel and buttons with every marker canvas draw logged), /search
typing and submit, a vehicle card, sticky header and search bar after
scrolling, Sort and the Filters drawer or panel opened after scrolling, a
filter reaching the URL, chips (clipping and cover of their focus ring),
Clear all staying cleared, Back and Forward one press per search, and
directory pages from a state through a yard model page.

Chromium stands in for iOS Safari: the map framing check catches a frame
that misses the yards, but not a CSS declaration only Safari drops
(`src/lib/yard-map-css.test.ts` covers that).

## iPhone Safari checks (WebKit, opt-in)

`--browser webkit` runs the same flows in Playwright's WebKit, which applies
iOS's rule that a tap only becomes a click on an element with a click
handler. On the phone it adds:

- Form fields at least 16px on the homepage, /search and the Filters drawer.
  iOS zooms the page when a smaller field takes focus; headless WebKit does
  not zoom, so the check reads computed sizes.
- Tapping outside closes Sort, with touch taps on the header's empty middle.
  Each detail logs the element that took the tap and whether a click
  followed.
- The map flow stops after framing: WebKit has no CDP for a held pinch, and
  the Linux WPE build draws the marker canvas at 3x on a DPR 3 phone, so
  zoom and marker checks stay on Chromium.

```sh
bun scripts/walkthrough/run.ts --browser webkit --devices phone
```

WebKit has no host resolver rules, so the Algolia route and the escaped
count are the guard there.
The default run stays Chromium; the daily health run does not pass
`--browser`.

Install WebKit once with `bun node_modules/playwright-core/cli.js install webkit`.
Playwright ships an Ubuntu 24.04 build, which on Arch or CachyOS fails to
launch for want of `libicu74` and `libflite1`. Copy them from the Ubuntu
debs into the build's private lib folders, with no system packages changed:

```sh
dir=~/.cache/junkyard-index/webkit-libs && mkdir -p "$dir/x" && cd "$dir"
curl -fLO https://archive.ubuntu.com/ubuntu/pool/main/i/icu/libicu74_74.2-1ubuntu3.1_amd64.deb
curl -fLO https://archive.ubuntu.com/ubuntu/pool/universe/f/flite/libflite1_2.2-6build3_amd64.deb
for deb in *.deb; do bsdtar -xOf "$deb" data.tar.zst | bsdtar -xf - -C x; done
for build in minibrowser-wpe minibrowser-gtk; do
  cp -a x/usr/lib/x86_64-linux-gnu/lib{icu,flite}* ~/.cache/ms-playwright/webkit-*/$build/sys/lib/
done
```

Re-copy after Playwright moves to a new WebKit revision.

## The fixture

`fixture/vehicles.json` holds about 500 live vehicles, shaped as Algolia
stores them, with no personal data (vehicles and public yard details only).
Rebuild it with SELECT-only reads of the production database:

```sh
FIXTURE_TURSO_DATABASE_URL=... FIXTURE_TURSO_AUTH_TOKEN=... SKIP_ENV_VALIDATION=1 \
  bun --conditions=react-server scripts/walkthrough/build-fixture.ts
```

`bun test scripts/walkthrough` covers the mock search.
