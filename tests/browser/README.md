# Crawler browser tests

These check the crawler's Chromium request counting and host guard against
local servers. Install Chromium once with
`bun node_modules/playwright-core/cli.js install --only-shell chromium`, then
run `bun test tests/browser`.
