import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, webkit } from "playwright-core";
import { FixtureVehicle } from "./fixture";
import { GUEST_FLOWS } from "./guest-flows";
import {
  AlgoliaLedger,
  CHROMIUM_ARGS,
  type Check,
  type ConsoleEntry,
  type DeviceName,
  type FlowFn,
  type Run,
  runFlow,
} from "./harness";

const USAGE = `Usage: bun scripts/walkthrough/run.ts [options]
  --target live|all         guest flows on the live site (default); all means the same
  --out <dir>               report and screenshots (default ~/.cache/junkyard-index/walkthrough/runs/<timestamp>)
  --base-url <url>          live site (default https://junkyardindex.com)
  --flows <a,b>             only these flows
  --devices <phone,desktop> only these devices
  --browser chromium|webkit chromium (default); webkit adds the iPhone Safari checks on phone (see README)`;

const { values } = parseArgs({
  options: {
    target: { type: "string", default: "live" },
    out: { type: "string" },
    "base-url": { type: "string", default: "https://junkyardindex.com" },
    flows: { type: "string" },
    devices: { type: "string", default: "phone,desktop" },
    browser: { type: "string", default: "chromium" },
    help: { type: "boolean", default: false },
  },
});
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

if (values.target !== "live" && values.target !== "all") {
  console.error(
    `--target must be live or all, not ${values.target}.\n${USAGE}`,
  );
  process.exit(2);
}
if (values.browser !== "chromium" && values.browser !== "webkit") {
  console.error(
    `--browser must be chromium or webkit, not ${values.browser}.\n${USAGE}`,
  );
  process.exit(2);
}
const devices = values.devices
  .split(",")
  .filter(
    (device): device is DeviceName =>
      device === "phone" || device === "desktop",
  );
const onlyFlows = values.flows ? new Set(values.flows.split(",")) : null;
const cache = join(homedir(), ".cache", "junkyard-index", "walkthrough");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = resolve(values.out ?? join(cache, "runs", stamp));

await mkdir(outDir, { recursive: true });
const started = Date.now();
const vehicles = FixtureVehicle.load();
const ledger = new AlgoliaLedger();
const checks: Check[] = [];
const consoleEntries: ConsoleEntry[] = [];
const log = (line: string) =>
  console.log(
    `[walkthrough ${((Date.now() - started) / 1000).toFixed(0)}s] ${line}`,
  );
const browser =
  values.browser === "webkit"
    ? await webkit.launch({ headless: true })
    : await chromium.launch({ headless: true, args: CHROMIUM_ARGS });
log(`browser ${browser.browserType().name()} ${browser.version()}`);

async function runAll(run: Run, flows: Record<string, FlowFn>) {
  for (const [name, flow] of Object.entries(flows)) {
    if (onlyFlows && !onlyFlows.has(name)) continue;
    for (const device of devices) {
      log(`${run.target} ${name} on ${device}`);
      await runFlow(run, name, device, flow);
    }
  }
}

try {
  await runAll(
    {
      target: "live",
      baseUrl: values["base-url"],
      outDir,
      browser,
      vehicles,
      ledger,
      checks,
      consoleEntries,
    },
    GUEST_FLOWS,
  );
} finally {
  await browser.close();
}

const escaped = ledger.escaped();
checks.push({
  target: "live",
  flow: "harness",
  device: "all",
  name: "zero Algolia requests escaped",
  status: escaped.length === 0 ? "PASS" : "FAIL",
  detail: `${ledger.seen.size} Algolia requests started, ${ledger.intercepted.size} answered from the fixture, ${escaped.length} escaped`,
  screenshots: [],
  ...(escaped.length > 0 ? { data: escaped } : {}),
});

const failed = checks.filter((check) => check.status === "FAIL");
const report = {
  version: 1,
  startedAt: new Date(started).toISOString(),
  finishedAt: new Date().toISOString(),
  durationMs: Date.now() - started,
  browser: { name: browser.browserType().name(), version: browser.version() },
  targets: { live: { baseUrl: values["base-url"] } },
  fixture: { vehicles: vehicles.length },
  algolia: {
    requestsStarted: ledger.seen.size,
    answeredFromFixture: ledger.intercepted.size,
    escaped: escaped.length,
    escapedUrls: escaped,
    searches: ledger.queries.length,
  },
  summary: {
    checks: checks.length,
    pass: checks.length - failed.length,
    fail: failed.length,
  },
  checks,
  consoleErrors: consoleEntries,
};
await writeFile(
  join(outDir, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);

const rows = checks.map(
  (check) =>
    `${check.status === "PASS" ? "PASS" : "FAIL"}  ${check.target.padEnd(5)}  ${check.flow.padEnd(14)}  ${check.device.padEnd(7)}  ${check.name}${check.status === "FAIL" ? `\n        ${check.detail}${check.screenshots.length ? `\n        ${check.screenshots.join(", ")}` : ""}` : ""}`,
);
const summary = [
  `Walkthrough ${report.startedAt}, ${(report.durationMs / 1000).toFixed(0)} s, ${report.browser.name} ${report.browser.version}`,
  `Algolia: ${report.algolia.requestsStarted} requests, ${report.algolia.answeredFromFixture} answered from the fixture, ${report.algolia.escaped} escaped`,
  `Checks: ${report.summary.pass} pass, ${report.summary.fail} fail; ${consoleEntries.length} console errors`,
  "",
  ...rows,
  "",
  `Report: ${join(outDir, "report.json")}`,
].join("\n");
await writeFile(join(outDir, "summary.txt"), `${summary}\n`);
console.log(`\n${summary}`);
process.exit(failed.length > 0 ? 1 : 0);
