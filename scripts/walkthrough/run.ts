import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { startLocalServer, type LocalServer } from "./local-server";
import { fakeSignedIn, SIGNED_IN_FLOWS } from "./signed-in-flows";

const USAGE = `Usage: bun scripts/walkthrough/run.ts [options]
  --target live|local|local-guest|all
                            live: guest flows on the live site; local: signed-in flows on a local production build;
                            local-guest: the guest flows on that build, to check a branch before it ships (--ref);
                            all: live and local (default). Combine with commas.
  --out <dir>               report and screenshots (default ~/.cache/junkyard-index/walkthrough/runs/<timestamp>)
  --base-url <url>          live site (default https://junkyardindex.com)
  --ref <git ref>           commit the local build runs (default origin/main)
  --build-dir <dir>         local build worktree (default ~/.cache/junkyard-index/walkthrough/local-build)
  --env-from <dir>          checkout whose .env.local (dev database) the build links (default the primary checkout)
  --flows <a,b>             only these flows
  --devices <phone,desktop> only these devices
  --browser chromium|webkit chromium (default); webkit adds the iPhone Safari checks on phone (see README)`;

const { values } = parseArgs({
  options: {
    target: { type: "string", default: "all" },
    out: { type: "string" },
    "base-url": { type: "string", default: "https://junkyardindex.com" },
    ref: { type: "string", default: "origin/main" },
    "build-dir": { type: "string" },
    "env-from": { type: "string" },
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

const targets =
  values.target === "all" ? ["live", "local"] : values.target.split(",");
if (
  targets.some(
    (target) =>
      target !== "live" && target !== "local" && target !== "local-guest",
  )
) {
  console.error(
    `--target must be live, local, local-guest or all, not ${values.target}.\n${USAGE}`,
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
const repoRoot = resolve(import.meta.dir, "..", "..");
const commonDir = spawnSync(
  "git",
  ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  { cwd: repoRoot, encoding: "utf8" },
).stdout.trim();
const envFrom = resolve(
  values["env-from"] ?? (commonDir ? dirname(commonDir) : repoRoot),
);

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
let local: LocalServer | null = null;
const stopLocal = async () => {
  if (local) await local.stop();
  local = null;
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    void stopLocal().finally(() => process.exit(130));
  });

async function runAll(run: Run, flows: Record<string, FlowFn>) {
  for (const [name, flow] of Object.entries(flows)) {
    if (onlyFlows && !onlyFlows.has(name)) continue;
    for (const device of devices) {
      log(`${run.target} ${name} on ${device}`);
      await runFlow(run, name, device, flow);
    }
  }
}

const targetInfo: Record<string, unknown> = {};
try {
  if (targets.includes("live")) {
    targetInfo.live = { baseUrl: values["base-url"] };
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
  }
  const localSignedIn = targets.includes("local");
  const localGuest = targets.includes("local-guest");
  if (localSignedIn || localGuest) {
    log(`Preparing the local build of ${values.ref}`);
    const started = await startLocalServer({
      repoRoot,
      ref: values.ref,
      buildDir: values["build-dir"] ?? join(cache, "local-build"),
      envFrom,
      log,
    });
    if (!started.ok) {
      checks.push({
        target: "local",
        flow: "local-build",
        device: "all",
        name: "local production build serves",
        status: "FAIL",
        detail: `${started.failure.step}: ${started.failure.message}`,
        screenshots: [],
      });
    } else {
      local = started.server;
      targetInfo.local = {
        baseUrl: local.baseUrl,
        ref: values.ref,
        sha: local.sha,
        buildDir: local.buildDir,
        rebuilt: local.built,
      };
      const localRun: Run = {
        target: "local",
        baseUrl: local.baseUrl,
        outDir,
        browser,
        vehicles,
        ledger,
        checks,
        consoleEntries,
      };
      // Guests carry no walkthrough cookie, so the build renders them as guests.
      if (localGuest) await runAll(localRun, GUEST_FLOWS);
      if (localSignedIn)
        await runAll(
          {
            ...localRun,
            prepare: (context, walk) => fakeSignedIn(context, walk, vehicles),
          },
          SIGNED_IN_FLOWS,
        );
      const blocked = local.blockedAlgoliaLookups();
      checks.push({
        target: "local",
        flow: "local-build",
        device: "all",
        name: "local server made no Algolia calls",
        status: blocked.length === 0 ? "PASS" : "FAIL",
        detail:
          blocked.length === 0
            ? "The server's DNS block saw no Algolia lookups."
            : `The server tried ${blocked.length} Algolia lookups (all refused, nothing sent): ${blocked.slice(0, 5).join(", ")}`,
        screenshots: [],
      });
    }
  }
} finally {
  await stopLocal();
  await browser.close();
}

const escaped = ledger.escaped();
checks.push({
  target: targets.includes("live") ? "live" : "local",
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
  targets: targetInfo,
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
