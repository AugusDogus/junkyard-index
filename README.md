<div align="center">
  <br />
  <a href="https://junkyardindex.com">
    <img src="media/junkyard-index-icon.png" alt="Junkyard Index" width="112" height="112" />
  </a>
  <h1>Junkyard Index</h1>
  <p>Search inventory from many salvage yards in one place.</p>
  <p>
    <a href="https://junkyardindex.com/search">Search inventory</a>
    ·
    <a href="https://junkyardindex.com/pricing">Compare plans</a>
  </p>
</div>

Junkyard Index combines inventory from self-service and full-service salvage yards into one searchable index. Searching is free. You can filter by vehicle and location, save searches, and get alerts when new matches arrive.

## Features

- One search across self-service and full-service salvage yards
- Filters for year, make, model, color, state, yard and source
- Pages for each yard, state, make and model
- Saved searches with email and Discord alerts

## How it works

```mermaid
flowchart LR
    Yards["Salvage yard sites"] --> Crawlers["Crawlers<br/>Cloudflare Workers and containers"]
    Crawlers --> R2["R2<br/>crawl progress and photos"]
    Crawlers --> Postgres["PlanetScale Postgres<br/>inventory, search and accounts"]
    Postgres --> Site["Site<br/>Astro pages and the search app"]
    Postgres --> Alerts["Saved-search alerts"]
```

A crawl is checked before it replaces a yard's published inventory. If the check fails, the last good inventory stays up.

## Repository

- [`edge/`](edge): the live site, its Workers, database migrations and newer crawlers.
- [`src/server/ingestion`](src/server/ingestion): the older per-source crawlers, which `edge/` still runs.
- [`scripts/ingestion-container`](scripts/ingestion-container) and [`scripts/ingestion-http-worker`](scripts/ingestion-http-worker): how those crawlers are packaged.

## Development

You need [Bun](https://bun.sh).

```bash
git clone https://github.com/AugusDogus/junkyard-index.git
cd junkyard-index
bun install
bun run check
bun test src

cd edge
bun install
bun run check
```

The checks need no accounts or secrets. See [AGENTS.md](AGENTS.md) for the layout and release rules.

## License

Junkyard Index is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).
