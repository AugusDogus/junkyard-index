# Al's Auto Salvage

The Franklin, Wisconsin yard lists dismantled vehicles in its
[parts inventory](https://www.alsautosalvagewi.com/latest-inventory).
Search by the eight-digit Copart lot number and confirm availability with Al's.
Acquisition dates come from the cards. Copart photos show vehicles at acquisition.

## Catalog and identity

The unified engine runs `alsauto` in the proxy container. The HTTP Worker cannot
provide the required residential proxy. For local live reads use only the
fail-closed Evomi helper at `~/.cache/junkyard-index/paid-proxy-fetch.ts`.
Never use a direct request or local browser.

Read the listing in order with one second between requests. Each page must match
the Franklin address, phone, canonical catalog, requested URL and page number.
The advertised total must stay fixed. Require 18 cards per full page, the exact
remainder on the last page and the matching next link before it. Stop on missing
cards, malformed or duplicate lots, foreign detail links or more than 60 pages.

The stock number is the permanent lot ID, including leading zeroes. The source
supplies an empty VIN and uses `vin-or-yard-id`. The engine creates internal keys
such as `~nv1:alsauto:franklin:73195266:g1`. Buyers see the lot number. There
are no VIN lookups or bid.cars requests.

The January 1, 2027 paid-proxy dry run accepted 854 lots on 48 pages with zero
rejections and duplicates. The newest acquisition was December 21, 2026.
Keep the initial minimum of 231, the bootstrap census of 693 and the engine's
30% real-VIN loss guard unchanged.

## One-time operator cutover

This is a manual operation. Deploying the crawler does not retire inventory.
Keep the source paused, drain outstanding runs and confirm the new crawler is
deployed. Start a fresh run after retirement. Do not resume a VIN-era checkpoint.

1. Confirm a fresh full read succeeds. Use the authorized database connection
   in `PG_MIGRATION_URL` only during the approved maintenance window. From
   `edge/apps/hosted/cloud`, choose a private, persistent backup path outside Git.

   ```sh
   bun scripts/alsauto-vin-cutover.ts --retire /secure/alsauto-before.json
   ```

   The script takes the publisher's source lock. It requires exactly 776 active
   Franklin VINs and one arrival baseline. It saves every column of those rows
   and the baseline, then reads back and verifies the file before writing to
   Postgres. Existing files are protected unless you append `--force`.
   It freezes last-seen times, marks the cars missing and clears only Franklin's
   arrival baseline in one transaction. It leaves the census baseline intact.

2. Immediately publish a fresh Franklin census. The prior loader sees zero
   active vehicles. The publisher refreshes search and establishes the new
   arrival baseline. Check that each active lot appears once, all are
   `yard_backfill`, none are eligible for alerts and all 776 VINs are missing.
   Resume ordinary scheduling only after verification. Keep the backup.
   A later ordinary publish can purge rows missing for three days.

3. If the first publish fails, keep the source paused and check that no
   publication committed. Undo before retrying or reverting the deployment.

   ```sh
   bun scripts/alsauto-vin-cutover.ts --undo /secure/alsauto-before.json
   ```

   Undo restores all 776 rows and the original arrival baseline atomically.
   It refuses a damaged file, changed retirement rows, active cars or a new
   baseline. After a successful publish, leave the backup intact and reconcile
   the new census separately to avoid reactivating duplicate cars.
