# Junkyard Index rewrite plan (full brief)

Goal: rewrite Junkyard Index as a complete new stack that copies executor.sh's architecture exactly, run it in parallel with the current Vercel + Turso + Algolia site with its own ingestion and its own database, then cut over by DNS when the gates below pass. Big-bang rewrite, proven before cutover. The owner does not want to manage the moving parts: you own double-crawl safety, user data, alerts, webhooks, cutover and rollback.

Repo: AugusDogus/junkyard-index (primary checkout /home/augie/dev/junkyard-index, never edit it directly). Build the new stack in a new worktree branched from origin/main (or a new repo if that is cleaner; say why).

## 0. Foundation
- Architecture: copy github.com/UsefulSoftwareCo/executor exactly, especially apps/hosted/cloud and the packages it uses. Read its code, not summaries of it:
  - One Alchemy stack (alchemy.run.ts plus split alchemy.*.ts files) of Cloudflare Workers written as Effect Layers.
  - Public, SEO-facing pages (home, yards, chains, states, makes and models, pricing) on Astro with React islands, like executor's marketing app.
  - The interactive app (/search, account, saved searches, billing) on TanStack Start and TanStack Router on Vite, with @effect/atom-react, like executor's dashboard.
  - PlanetScale Postgres through Hyperdrive with @effect/sql-pg, plus Better Auth through @alchemy.run/better-auth, @sentry/cloudflare and PostHog, the way executor wires them.
  - Its monorepo layout (apps/ and packages/), scripts, test setup and CI.
  - Where executor patches a dependency (see its patches/ folder and patches/alchemy.md), check whether we need the same patch.
  - Where we need something executor doesn't have (crawlers, durable ingestion, search, Polar billing), say so and design it in the same style before coding.
- References like ~/work/amli.com-rewrite (references.lock.json with name/role/url/pinned revision, skills-lock.json, AGENTS.md rules for when to read which reference):
  - executor (architecture): pinned revision.
  - effect (current-source): Effect v4 / effect-smol source and tests.
  - rat-stack (pattern): github.com/joelhooks/rat-stack (Alchemy 2.0.0-beta.87, @alchemy.run/cloudflare, named Alchemy profiles, guardrail fence).
  - junkyard-index@origin/main (behavior): the current app is the oracle.
- Guardrails before code: Dillon Mulroy's latest anti-slop skill and oxlint rules (find how the AMLI.com rewrite installed them with the chat-history skill, then take the latest upstream), oxlint and oxfmt, knip, an import-boundary check. All fail CI.
- Personal Cloudflare account 2eb48085dd191ee2016d4a0d28498a68 (Workers Paid is on). Never touch its existing workers (opalic, opalic-media, alchemy-state-store, opentab, superflight), the opalic-control D1 or existing tokens.
- Earlier studies are leads to re-verify, not facts:
  - ~/.cache/junkyard-index/cf-eval and the Nov 27 cloudflare-feasibility workflow (cost and compatibility; 29 of 98 sources behind Cloudflare; app bundle 108 MiB vs 64 MiB limit; 1.36 s startup vs 1 s limit).
  - ~/.cache/junkyard-index/ps10-bench (PS-10 Postgres port of the search core; 0 mismatches on 711 specs / 767 pages; about 30 req/s ceiling on 1/8 vCPU; VACUUM after big ingests; keep connections low).
  - ~/.cache/junkyard-index/cf-search (D1 and Durable Object benchmarks; D1 overloads after about 5 s of SQL per 10 s window).

## 1. Oracles from raw production material
- Prod Turso (SELECT only, `bun --env-file=/home/augie/dev/junkyard-index/.env`): schema, row counts, per-table checksums.
- Algolia query logs (GET /1/logs; never run searches): real request bodies and hit counts as a replayable corpus.
- Golden masters from the current app: /search API, every public page type (rendered HTML, status codes, canonicals, structured data, sitemap entries), alert matching, search projector output, on fixed real inputs.
- Vercel usage by route and request logs (cost by route, bot share).
- Crawler egress, first and early: for each source behind Cloudflare, fetch the pages our crawler reads, from a Worker, at our normal pace, over 3 days; record normal / 403 / challenge. Sources that block Worker egress, the browser sources and memory-heavy crawls get a measured home (Cloudflare Containers or another egress) before cutover. Never fetch from the owner's home connection.

## 2. The new stack (full rewrite)
- Identical public URLs, sitemap, canonicals, redirects and structured data; same visible UI (keep the landing map and carousel, infinite scroll on /search, nothing removed without asking).
- PlanetScale Postgres (start PS-10 ARM single node; size up only on measured need). Real constraints (foreign keys, CHECK, NOT NULL). Search on Postgres per the bench design (lane indexes, count tables, alias-exact make counts, VIN position tokens, tsvector text). Algolia is gone. Drop the legacy vehicle_change archive (export it first).
- All ingestion on Cloudflare: Workflows or Durable Objects for durable crawls, Cron Triggers, R2 instead of Vercel Blob, Containers where the egress test requires it. Every provider ingests daily.
- Effect v4 throughout: Layers, typed errors, Schema at every boundary, TestClock for retry and cooldown logic.
- One owner of the /search URL state, as nuqs is today (nuqs has a TanStack Router adapter; use it or the TanStack Router search-param equivalent, not both).

## 3. Parallel run (both stacks live, each with its own crawlers and database)
- Double-crawl safety is your job: add one shared per-yard request budget and shared 429/block cooldown used by both the Vercel crawlers and the new crawlers (a small, tested change to the current crawlers), so each yard never sees more than today's request rate. Prove it with per-host request logs.
- Only the old stack talks to users until cutover: the new stack's alerts go to a test inbox only; sign-ups, saved searches and Polar webhooks stay on Vercel.
- Compare continuously: search answers on the replayed corpus and on shadowed real queries; per-yard inventory between the two databases, with every difference over 1% explained; public pages against the golden masters.
- DNS: move the domain's nameservers to Cloudflare early, still pointing at Vercel, so cutover is one record change.

## 4. Gates (numbers only; if one fails, stop and report, never loosen it)
- Every active provider has 3 consecutive accepted daily runs on the new stack, and per-yard inventory matches the old stack within 1% or is explained.
- Search: 0 unexplained differences vs golden masters, the Algolia-log corpus and brute-force SQL for 2 consecutive days; property tests (fast-check + Effect Schema arbitraries) pass; Stryker mutation score reported for the search core.
- Public pages: 0 unexplained differences in status, canonical, structured data and sitemap vs the golden masters.
- Speed: search p95 measured from Cloudflare at or below today's Algolia p95; replay of the real query mix at 1x, 10x and 50x holds; EXPLAIN (ANALYZE, BUFFERS) on every query shape; Lighthouse on the main page types no worse than today.
- Platform: bundle sizes and startup times inside Cloudflare limits on a real deploy.
- No yard shows more requests per day than before the parallel run.
- Monthly cost stated per service (Cloudflare, PlanetScale), compared with the current Vercel + Turso + Algolia bills.

## 5. Cutover and rollback (you run it when every gate passes)
- Final copy of user data (users, accounts, sessions, saved searches, alert state, subscriptions) from Turso to Postgres, verified by counts and checksums; repoint Polar webhooks; switch on alerts; switch DNS.
- Watch Sentry, Better Stack, Search Console and alert delivery for 24 hours.
- Vercel stays up and idle for 7 days. Rollback is one DNS change; say exactly what would be lost (anything written after cutover) and how you would carry it back if we roll back.
- After 7 clean days: shut down Vercel crawlers, cancel Algolia, retire Turso (export a final backup first).

## Ways of working
- Commits: each PR is a series of logical commits, not one squashed commit. Each commit is one coherent step that builds and passes its tests on its own (for example: schema, then the service that uses it, then its tests, then the wiring). Terse subjects that describe the code change; no AI attribution.
- PRs: stacked PRs (gh stack), rebase-merged, one production release per stack.
- Every PR states its monthly cost impact.
- Clean up every test resource you create and verify it is gone.

## Standing authority (act, then report; do not ask first)
You have the same authority the owner gave during the Nov 28-29 benchmarks. Use it without asking:
- Accounts and access:
  - Cloudflare: use Executor only for initial provisioning of the project API tokens on personal account 2eb48085dd191ee2016d4a0d28498a68. Deploy Cloudflare resources with the repository’s native Alchemy stack and providers. Alchemy owns the deployment state, as in executor.sh.
  - PlanetScale: org augie-luebbers through the pscale CLI. Always run it as `DBUS_SESSION_BUS_ADDRESS=unix:path=/nonexistent BROWSER=/bin/true ~/.local/bin/pscale ...`, or pscale pops GNOME keyring dialogs on the owner's screen.
  - Vercel: the vercel CLI for project augies-projects.
  - Prod Turso: read freely. Write only for migration and cutover steps in this plan.
- DNS: move the nameservers, add and change records, and do the cutover switch yourself once every gate passes. Post the exact time beforehand, and keep the rollback ready.
- Spend: create, resize and delete Cloudflare, PlanetScale and Vercel resources.
  - Total new recurring spend stays at or under $75/mo above today's bills, with one-off charges under $25.
  - After cutover, the steady-state bill must be lower than today's Vercel + Turso + Algolia total.
  - State every spend change in the PR or report that causes it.
- Product decisions: make the ones that serve buyers and match the owner rules, then report them. Owner rules:
  - every provider ingests daily;
  - keep the landing map, carousel and infinite scroll;
  - nothing visible is removed;
  - never block or noindex pages for cost, and never block search engines;
  - keep GPTBot allowed;
  - never upgrade to Algolia Grow;
  - alerts stay paid.
- Deviations from this plan or from executor's architecture: decide, write down why in the PR, and report it. Don't wait for approval.

Ask the owner (question tool, with a recommendation) only for:
- spend beyond the caps above;
- deleting production data without a verified backup;
- touching anything outside this project (the owner's other Cloudflare workers, D1 and tokens; the amli org; other Vercel projects);
- anything irreversible that this plan doesn't cover.
- Report at the end: what was proven, by which judge, with numbers, and what is still unproven.

## Why this shape (context for judgment calls)
- The old system is the oracle: prove behavior against recorded production answers, not against a test suite someone remembered to write.
- Judges other than the agent or the owner decide "done": production shadow diffs, the yards' own responses, Postgres query plans, tsc/oxlint/mutation score, CrUX and Search Console, and the bills.
- Start from raw material (prod data, logs, reference source code), not from earlier summaries.
