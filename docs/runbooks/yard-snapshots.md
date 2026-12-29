# Yard snapshots

Yard pages (`/junkyards/<state>/<yard>` and its make, model and page URLs) render from the `DashboardAssets` bucket, under `yard-snapshots/v1/`. They read no inventory from Postgres.

- `index.json` names the current objects for every yard, which yards are hidden, and where former yard URLs lead. It is the only object that is ever replaced.
- `cars/`, `context/` and `taxonomy/` objects never change. `retired.json` lists the ones the index stopped naming, and they are deleted a day later.

The `Snapshots` Worker compares the index with the last committed publication every minute, and writes the yards that differ. It repairs a missed run, a deleted object's index, or an index it cannot read. Previews have no cron: their deploy fills the snapshots once.

## Read every yard again

Do this after changing `inventory.vin_decode_cache` or `inventory.vehicle` outside a publish. The Worker cannot see those changes.

```sh
cd edge/apps/hosted/cloud
YARD_SNAPSHOT_ACCOUNT=<account id> YARD_SNAPSHOT_BUCKET=<bucket> bun scripts/sync-yard-snapshots.ts --all
```

It needs the deploy's Cloudflare and `PG_ORIGIN_*` variables, reads every live car once, and takes a few minutes. Pages keep their current version until it finishes. Without `--all` it does what the Worker does each minute.

## Change what a snapshot holds

Change the version in `src/yard-snapshots/format.ts`. The deploy fills the new prefix before it uploads the Worker that reads it. Delete the old prefix once no deployment reads it.

## `/api/status` reports `yardPages`

- `syncStopped`: an accepted publication has waited an hour to reach the pages. The sync normally takes a minute, so several runs in a row have failed. `stale`, 503.
- `yardsStuck`: yards that could not be stored for an hour, and the first publication each one missed. `degraded`, 200. From 20% of yards it is an outage: `stale`, 503.
- `error`: the index could not be read, so yard pages are failing now. `stale`, 503.

Pages still answer from their last whole version in the first two cases. Check the `Snapshots` Worker's logs and its cron trigger. Sentry's `snapshots.sync` report names the stuck yards.

## A yard page is out of date

1. Look for `Yard snapshot sync` in the `Snapshots` Worker's logs. `stuck` lists yards that could not be stored, and an error before it says why. They keep their last whole version, do not hold up other yards, and are tried again every 10 minutes.
2. `busy` on every run means one run is still holding the lock.
3. Pages also have a five-minute edge copy.
