# Yard snapshots

Yard pages (`/junkyards/<state>/<yard>` and its make, model and page URLs) render from the `DashboardAssets` bucket, under `yard-snapshots/v1/`. They read no inventory from Postgres.

- `index.json` names the current objects for every yard, which yards are hidden, and where former yard URLs lead. It is the only object that is ever replaced.
- `cars/`, `context/` and `taxonomy/` objects never change. The index lists the ones it stopped naming, and they are deleted a day later.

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

## `/api/status` says `yardPages` is not fresh

`/api/status` answers 503 when an accepted publication has waited an hour to reach the yard pages. The sync normally takes one minute, so several runs in a row have failed. Pages still answer, from the last whole version. Check the `Snapshots` Worker's logs and its cron trigger.

## A yard page is out of date

1. Look for `Yard snapshot sync` in the `Snapshots` Worker's logs. `skipped` lists yards whose cars disagree with their published count. They keep their last whole version until they publish again.
2. `busy` on every run means one run is still holding the lock.
3. Pages also have a five-minute edge copy.
