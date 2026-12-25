# Browser fixtures

Run `bun node_modules/playwright-core/cli.js install --with-deps --only-shell chromium`
once, then `bun test tests/browser`. These tests bundle their own fixture apps,
mock external services, and require no Next.js server, database, or secrets.
Saved-search fixtures define their own dummy public Algolia values.

CI runs three file shards alongside unit tests, each with three workers, so keep one
file under about 45 seconds. Use `launchBrowser`, `createPage`, and `closePage`
from `browser-page.ts` for new tests so CI can collect diagnostics before pages
close. Set `BROWSER_TEST_ARTIFACTS=test-results/browser` locally to record them.
Each page produces a matching PNG screenshot and Playwright trace ZIP. The trace
includes source locations, actions, DOM snapshots, and screenshots. Since Bun
reports failures after test cleanup, diagnostics are recorded for all pages but
uploaded only when a shard fails, alongside its JUnit report. Raw trace files
and frame screenshots are also preserved if Bun kills Chromium on a timeout
before cleanup can export the ZIP.

Download the failed shard's `browser-shard-*` artifact and open a ZIP with
`bun node_modules/playwright-core/cli.js show-trace <trace.zip>`.
