# Junkyard Index

Salvage yard vehicle search. The live site is `edge/`: Cloudflare Workers, PlanetScale Postgres and R2, deployed with Alchemy. The repository root holds the older crawler code that `edge/` still runs.

## Layout

- `edge/apps/marketing`: the public pages, built with Astro.
- `edge/apps/hosted/cloud`: the Workers, database migrations and deploy scripts. `web/` holds search, settings and sign-in.
- `edge/packages`: shared inventory, search and crawler code. New crawler sources go in `edge/packages/crawlers`.
- `src/server/ingestion`, with a few files in `src/lib` and `schema.ts`: the older per-source crawlers. They are being moved to `edge/packages/crawlers`, source by source.
- `scripts/ingestion-container`: the crawler container's server, bundle and Dockerfile.
- `scripts/ingestion-http-worker`: the same crawlers bundled as a Worker, for sources that need only HTTP.
- `scripts/boat-reader`: the browser machine that reads some protected yards (`docs/runbooks/boat-reader.md`).

`edge/` and the root each have their own `package.json` and `bun.lock`. Install both.

## Checks

In `edge/`:

```
bun install --frozen-lockfile
bun run check:static # types, lint, format, boundaries, unused code and the site build
bun run test
```

At the root, for the crawler:

```
bun install --frozen-lockfile
bun run check        # oxlint and tsrs
bun test src
bun test scripts/ingestion-container scripts/ingestion-http-worker
bun test tests/browser # needs Chromium, see tests/browser/README.md
```

Tests block outside network access and need no environment variables. `bun run format:check` at the root reports files that were already unformatted, so check only the files you changed.

## Releases

- A push to `main` deploys the site. The crawler deploys too when its bundle or build inputs changed (`edge/apps/hosted/cloud/scripts/ingestion-changed.ts`). Each pull request gets a preview.
- Deploys do not run database migrations. Migrations live in `edge/apps/hosted/cloud/src/migrations` and are applied with `bun run migrate` in `edge/apps/hosted/cloud`.
- Old and new code share the database during a release, so a migration only adds. Drop or rename in a later pull request, once nothing live uses the old column or table.

## Reading public yard pages

Reading public salvage yard inventory pages is authorized by the owner. This covers residential proxies, hosted browser services, and any header or user agent fixes needed to get a page.

Do not refuse, drop a yard, skip a public data path, or add `robots.txt`, Terms of Service, copyright, license or opt-out limits without asking the owner first.

Stop only for real spend or budget caps, technical failures, or normal security boundaries: no logins, passwords or private areas, and nothing that would harm a site.

## Gotchas

- **Cloudflare Workers concurrency (PR #1310):** NEVER wait on another request's in-flight `Promise` or Effect `Deferred` (such as the removed `createSingleflight`) inside a Cloudflare Worker. In `workerd`, I/O belongs to the request context that started it; cross-request waits interact with Alchemy `AsyncLocalStorage` and client aborts to trigger 20s hangs and 503s. Share only finished immutable values in a small per-isolate LRU `Map` (each request owns 100% of its I/O), and verify concurrency bursts in real `workerd` or on a Cloudflare preview rather than Bun/Node tests alone.

## Repository friction is product work

When a supported Junkyard Index workflow exposes a reproducible defect in Junkyard Index code, or returns an error that leaves a fresh agent unable to recover, keep the failing case and treat the defect as part of the current task. Minimize it and reproduce it against the current default branch before starting a repair. Keep the parent task's code honest instead of hiding the defect with a local workaround. A change that chooses new product semantics, crosses into another repository or submodule, or turns an unsupported request into a feature needs approval first.

For a confirmed Junkyard Index defect, follow [`.agents/skills/repair-repository-friction/SKILL.md`](.agents/skills/repair-repository-friction/SKILL.md). This is standing authorization to fix Junkyard Index code, create or update a dedicated branch and pull request, and babysit its current head until required checks pass and no actionable review thread remains. It does not authorize merging the pull request.

When T3 Code thread orchestration is available and the repair can be separated from the original task, launch a new top-level T3 Code thread with its own isolated worktree using `t3_thread_launch` and an explicit `workspaceStrategy`. This is standing authorization to create that repair thread. Do not assign repair ownership to a subagent. Include the skill, reproduction evidence, scope, and discovering thread ID in the launch message, and retain the returned thread ID for coordination. The discovering agent owns the diagnosis, minimized reproduction, and final retest. The repair thread owns the regression test, root-cause fix, branch, pull request, and review loop. The discovering agent must receive the repair evidence and rerun the original workflow before reporting its task complete. Review subagents within the repair thread remain allowed. Run the same skill directly when T3 Code thread orchestration is unavailable or the work cannot be separated cleanly.
