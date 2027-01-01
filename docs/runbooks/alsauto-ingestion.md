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

   The script takes the publisher's source lock and locks the arrival baseline,
   vehicle and observation tables in that order. It requires exactly 776 active
   Franklin VINs and one arrival baseline. It saves those rows and their retained
   observations, then reads back and verifies the file before writing to Postgres.
   It freezes last-seen times, marks the cars missing and clears Franklin's
   arrival baseline in one transaction. The vehicle trigger removes the saved
   observations. The census baseline stays intact.

   If a database write fails after the backup was saved, keep the file and
   verify the transaction rolled back. Retry with a fresh backup path and use
   that path for undo. Existing backups are protected unless you append `--force`.

2. After retirement commits, resume `alsauto` and immediately trigger a fresh
   Franklin census. A paused source returns `paused_source` and cannot publish.
   Use the daily ingestion Worker's base URL and operator key.

   ```sh
   bun run source-pause:authority resume alsauto &&
     curl --fail-with-body --silent --show-error "${INGESTION_WORKER_URL%/}/run" \
       -H "Authorization: Bearer ${INGESTION_OPERATOR_KEY}" \
       --json '{"sources":["alsauto"],"republish":true}'
   ```

   HTTP 202 confirms submission. Follow the run through `GET /status` with the
   same authorization header until publication commits. The prior loader sees
   zero active vehicles. The publisher refreshes search and establishes the new
   arrival baseline. Check that each active lot appears once, all are
   `yard_backfill`, none are eligible for alerts and all 776 VINs are missing.
   Keep the backup. A later publish can purge rows missing for three days.

3. If submission or publication fails, pause `alsauto` again before undo.

   ```sh
   bun run source-pause:authority pause alsauto
   ```

   Wait for outstanding runs to finish and confirm no publication committed.
   Only then undo the retirement before retrying or reverting the deployment.

   ```sh
   bun scripts/alsauto-vin-cutover.ts --undo /secure/alsauto-before.json
   ```

   Undo restores all 776 vehicles, their retained observations and the original
   arrival baseline atomically. It refuses a damaged file, changed retirement
   rows, new observations on retired VINs, active cars or a new baseline.
   After a successful publish, leave the backup intact and reconcile the new
   census separately to avoid reactivating duplicate cars.
