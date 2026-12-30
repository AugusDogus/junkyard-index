# Yard snapshots

Yard pages (`/junkyards/<state>/<yard>` and its make, model and page URLs) render from the `DashboardAssets` bucket, under `yard-snapshots/v1/`. They read no inventory from Postgres.

- `index.json` names the current objects for every yard, which yards are hidden, and where former yard URLs lead.
- `sitemaps.json` holds the directory sitemaps and where old inventory links lead. `filters.json` holds the makes, colors, states, yards and sources that the paid search filters offer. They, `matches.json` and `index.json` are the only objects that are replaced in place.
- `taxonomy/` holds the make and model names and URL slugs of the whole site. `counts/` holds how many cars of each make and model every yard has, which is what names them and fills the sitemaps. The sync counts only yards that changed. If `counts/` cannot be read, it counts every yard in the database again.
- `filters/` holds the makes, colors and states of each yard's cars, from which the sync makes `filters.json`, without the hidden sources and yards. It follows a publish or a change of what is hidden within a minute, and reads only yards that changed. If `filters.json` is missing or cannot be read, the next sync makes it again.
- `matches.json` holds the number of cars that fit each part request and the newest three. `matches/` holds the newest cars at every yard for each request, which gives the ones nearest to a visitor. The bounty board, nearby bounties and alert emails read them. The sync matches a new request within a minute, and all of them again at most every 15 minutes while yards publish. A request that is not stored yet, or a file that cannot be read, asks the database instead.
- `cars/`, `context/`, `taxonomy/`, `counts/`, `filters/` and `matches/` objects never change. `retired.json` lists the ones the index stopped naming, and they are deleted a day later.

The `Snapshots` Worker compares the index with the last committed publication every minute, and writes the yards that differ. It repairs a missed run, a deleted object's index, or an index it cannot read. Previews have no cron: their deploy fills the snapshots once.

## Read every yard again

Do this after changing `inventory.vin_decode_cache` or `inventory.vehicle` outside a publish, or when a stored object cannot be read. The Worker cannot see either.

```sh
cd edge/apps/hosted/cloud
YARD_SNAPSHOT_ACCOUNT=<account id> YARD_SNAPSHOT_BUCKET=<bucket> bun scripts/sync-yard-snapshots.ts --all
```

It needs the deploy's Cloudflare and `PG_ORIGIN_*` variables, reads every live car once, and takes a few minutes. Pages keep their current version until it finishes. Without `--all` it does what the Worker does each minute.

## Change what a snapshot holds

Change the version in `src/yard-snapshots/objects.ts`. The deploy fills the new prefix before it uploads the Worker that reads it. Delete the old prefix once no deployment reads it.

## `/api/status` reports `yardPages`

- `syncStopped`: an accepted publication has waited an hour to reach the pages. The sync normally takes a minute, so several runs in a row have failed. `stale`, 503.
- `yardsStuck`: yards that could not be stored for an hour (`directory`, `names`, `filters` and `matches` stand for the site-wide data stored beside them), and the first publication each one missed. `degraded`, 200. From 20% of yards it is an outage: `stale`, 503.
- `filterListsReadable`: whether `filters.json` can be read. While it is `false` the paid filters answer 503. The next sync makes the file again, or within 10 minutes when a yard is stuck. `degraded`, 200.
- `requestMatchesReadable`: whether `matches.json` can be read. While it is `false` the bounty board, nearby bounties and alert emails ask the database, which is slower. The next sync makes the file again. `degraded`, 200. Sentry's `bounties.storedMatches` reports the same from the Workers that read it, at most every 10 minutes from each running copy, and also when a file in `matches/` is missing. The next re-match writes that one again; to have it at once, store everything again with `--all`.
- `error`: the index could not be read, so yard pages are failing now. `stale`, 503.

`sitePages` covers the home, map, pricing, state, city, chain, make and model pages. `degraded` means they have not picked up the live release an hour after its deploy began: check the `SitePages` Worker and its `site.refresh` reports in Sentry. `stale` means their index could not be read.

Pages still answer from their last whole version in the first two cases. Check the `Snapshots` Worker's logs and its cron trigger. Sentry's `snapshots.sync` report names the stuck yards.

## A yard page is out of date

1. Look for `Yard snapshot sync` in the `Snapshots` Worker's logs. `stuck` lists yards that could not be stored, and an error before it says why. They keep their last whole version, do not hold up other yards, and are tried again every 10 minutes.
2. `busy` on every run means one run is still holding the lock.
3. Pages also have a five-minute edge copy.

## Home, map, pricing, state, city, chain, make and model pages

The `SitePages` Worker builds their data from the stored yards, under `site-snapshots/v2/`. It reads no database. The Marketing Worker renders the pages from it with the Astro templates in `apps/marketing`: a page with `prerender = false` is rendered on request through `src/server.ts`, and every other page is still built once.

The yard, chain and yard-make sitemaps come from the one-minute yard sync, so they keep following every publish.

`SITE_REFRESH` decides when they change, and is the only place that does:

- A number of minutes (the default is `60`): after each deployment, and at most that often when a yard has published or the UTC day has changed.
- `release`: only once after each deployment. Deploying the same commit again counts.

Make and model pages share 256 objects, so a run writes at most about 260. A run that fails is tried again every minute. It lists what it had written in `unpublished.json`, so the next one writes only what changed since. The first that succeeds has the leftovers deleted a day later.

A run holds `claim.json` while it works. One that died is replaced after 16 minutes.

One bad yard does not hold up the others:

- A yard the sync could not store is shown at its last version, which the index still names. `/api/status` lists it under `yardsStuck`.
- A yard that was never stored is left out of every list and total, and its own page answers 503. The log lists it under `leftOut`.
- A yard whose object cannot be read, after three more tries, is shown at the newest earlier version still in storage (they are kept for a day). The log lists it under `fellBack`.

Sentry's `site.refresh` report names the yards in the last two cases. The pages change again at the next refresh. `/api/status` shows `sitePages` as degraded when they miss a deployment by an hour, or have not been rebuilt for 25 hours. With `SITE_REFRESH` at `release`, or far above 1,440 minutes, they are rebuilt less often than that, so `degraded` after 25 hours is expected.

All of these pages keep their last version when 20% of yards are failing, or when a stored yard has no version that can be read. Sentry gets `SitePagesHeld` with the yards, and the next minute tries again. A deploy whose format has no stored version yet stops instead. To repair a lost or damaged object, store everything again with `--all`, as under "Read every yard again": it writes new objects even when nothing changed.
