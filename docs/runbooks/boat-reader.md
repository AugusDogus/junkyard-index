# Boat reader

Reads yard pages behind a Cloudflare challenge that plain requests cannot
pass. `src/server/ingestion/boat-reader.ts` calls `scripts/boat-reader/server.py`,
which holds one [camoucat](https://github.com/daijro/camoucat) browser on a Boat
machine and reaches the yard through the residential proxy. A URG IIS tenant
uses it with `transport: "boat"`; no tenant does yet.

## How it runs

- The machine (`jyi-boat-reader`) sleeps between crawls. `ready` resumes it,
  starts the service and moves its auto-stop to 20 minutes, so it stops by
  itself after the last chunk.
- A yard is opened once by loading its makes page, which runs the challenge.
  Its other pages are fetched from inside that page. The browser stays open
  across chunks.
- Up to three yards stay open, one browser page each, and are read side by side
  (`MAX_YARDS`, the same as `URGIIS_ACTIVE_TENANTS`). Requests to one yard run
  one at a time. A fourth yard closes the one read longest ago.
- A read ends five seconds after its client gives up, whatever it waits for, so
  a hung page holds the shared browser for that long at most. The yard's next
  read then still waits its `pacingMs`.
- The first load in a new browser often sticks, so an open is tried three
  times, 18 seconds each. A page challenged again reopens the yard, then tries
  a new browser and proxy address. That restart waits for the other yards'
  current reads; they reopen on their next read. A challenge that persists is returned as
  HTTP 403.
- The service token is passed as the start command's `env`, which Boat does not
  save, and the proxy is sent with each request. Neither is written to disk.

## Settings

`BOAT_API_KEY`, `BOAT_READER_SANDBOX_ID` and `BOAT_READER_TOKEN`, as GitHub
Actions secrets, plus `INGESTION_PROXY_URL`. While any is unset, reads of a
"boat" tenant fail and prior inventory stays. The key is limited to this machine
and to `sandbox.read`, `sandbox.update`, `sandbox.resume`, `exec` and `host`.
Boat's `full-sandbox` preset lacks `sandbox.resume`, so it cannot wake the
machine.

## Build the machine

```sh
boat new --type small --name jyi-boat-reader --no-env --no-monitoring \
  --inbound boat-only --allow-from me --ttl 7200
boat push <id> scripts/boat-reader --to /home/user/reader/files
boat exec <id> --timeout 600 -- bash /home/user/reader/files/setup.sh
```

To deploy a new `server.py`, push the directory again, copy the file to
`/home/user/reader/server.py`, then stop the machine so the next chunk starts
the new version. Boat may delete a machine that stays stopped for 14 days.

## Checked on December 23, 2026

- Eight of the ten challenged tenants opened from Boat: United, Ace Iowa,
  Lentini, Ding's, Premier, Junior Sinn, Revolution and A-Z. Central NH and
  Bishop's never cleared here; both opened in a headful Kernel browser.
- The client woke the stopped machine in 4 seconds and read A-Z's first page in
  24 seconds. Later pages took about 3 seconds. A first open took up to 54
  seconds on the 2 vCPU machine.
- No full crawl has been run, and three yards at once have not been tried on the
  machine. One open yard used about 1.5 GB of its 4 GB, browser included.

## Three yards at once, checked on December 24, 2026

`server.py` read Ace Iowa, Revolution and United together in a local container
limited to the Boat machine's 2 vCPU and about 4 GB, through the residential
proxy: 30 of 30 pages, about 1.1 seconds each once open, with memory at 1.2 to
1.9 GB. All three opened in about 27 seconds. Not yet run on the Boat machine.

- Cloudflare grants its cookie long before the challenge page moves on, and that
  late move ends a read. A yard is therefore loaded again as soon as the cookie
  arrives, and read only from a page that was not challenged.
- Ace Iowa reloads itself just after opening. A read ended that way is repeated
  on the same page, so it does not restart the browser the other yards share.
